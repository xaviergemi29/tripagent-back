import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { Agency } from "../src/modules/agencies/agency.service.js";
import { AgencySubscriptionService } from "../src/modules/agencies/agency-subscription.service.js";
import {
  buildSpeiReference,
  computeDaysUntilExpiration,
  computeTrialProgress,
  resolveSubscriptionBillingConfig,
  resolveTrialEndsAt,
} from "../src/shared/utils/subscription.util.js";
import { AGENCY_A, USER_A, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

describe("Reglas de la suscripción (subscription.util)", () => {
  it("consumo de la prueba en días calendario de CDMX", () => {
    // 2026-11-22 12:00 CDMX; vence el 28 a las 17:59 CDMX → quedan 6 días, se consumieron 24.
    const progress = computeTrialProgress(
      "2026-11-28T23:59:59.000Z",
      new Date("2026-11-22T18:00:00Z"),
    );
    assert.deepEqual(progress, {
      trialDaysTotal: 30,
      trialDaysRemaining: 6,
      trialDaysConsumed: 24,
      trialExpired: false,
    });
  });

  it("una prueba vencida queda en 0 días restantes y expired", () => {
    const progress = computeTrialProgress("2026-11-01T00:00:00Z", new Date("2026-11-15T12:00:00Z"));
    assert.equal(progress.trialDaysRemaining, 0);
    assert.equal(progress.trialDaysConsumed, 30);
    assert.equal(progress.trialExpired, true);
  });

  it("sin trialEndsAt, la prueba termina 30 días después del alta", () => {
    assert.equal(resolveTrialEndsAt(null, "2026-11-01 10:00:00+00"), "2026-12-01T10:00:00.000Z");
    assert.equal(
      resolveTrialEndsAt("2026-11-28 23:59:59+00", "2026-11-01 10:00:00+00"),
      "2026-11-28T23:59:59.000Z",
    );
  });

  it("la referencia SPEI usa la primera palabra sin acentos y el final del id", () => {
    assert.equal(
      buildSpeiReference("Bruji Tours", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa7492"),
      "BRUJI-7492",
    );
    assert.equal(buildSpeiReference("Ñandú Expediciones", "x-00ab"), "NANDU-00AB");
    assert.equal(buildSpeiReference("123", "x-0001"), "AGENCIA-0001");
  });

  it("los canales de pago sin configurar o inválidos quedan en null", () => {
    assert.deepEqual(resolveSubscriptionBillingConfig({}), {
      spei: null,
      stripePaymentLink: null,
      whatsappSupportNumber: null,
    });
    assert.deepEqual(
      resolveSubscriptionBillingConfig({
        SUBSCRIPTION_SPEI_BANK: "BBVA",
        SUBSCRIPTION_SPEI_BENEFICIARY: "TripAgent",
        SUBSCRIPTION_SPEI_CLABE: "012 180 0155 4920 1823",
        SUBSCRIPTION_STRIPE_PAYMENT_LINK: "http://buy.stripe.com/x",
        SUBSCRIPTION_WHATSAPP_NUMBER: "+52 228 123 4567",
      }),
      {
        spei: { bank: "BBVA", beneficiary: "TripAgent", clabe: "012180015549201823" },
        stripePaymentLink: null, // solo https
        whatsappSupportNumber: "522281234567",
      },
    );
  });
});

describe("GET /api/agencies/subscription", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("sin sesión responde 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agencies/subscription" });
    assert.equal(res.statusCode, 401);
  });

  it("devuelve el resumen de la agencia de la sesión", async () => {
    const summary = {
      status: "trialing",
      trialDaysTotal: 30,
      trialDaysRemaining: 6,
      trialDaysConsumed: 24,
      trialExpired: false,
      trialEndsAt: "2026-11-28T23:59:59.000Z",
      priceMxn: 999,
      metrics: { activeToursCount: 12, registeredTravelersCount: 184 },
      speiDetails: null,
      stripePaymentLink: null,
      whatsappSupportNumber: null,
    };
    const get = mock.method(AgencySubscriptionService, "getSubscription", async () => summary);

    const res = await app.inject({
      method: "GET",
      url: "/api/agencies/subscription",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { data: summary });
    assert.equal(get.mock.calls[0]?.arguments[0], AGENCY_A);
  });

  it("getSubscription arma la referencia y los datos de cobro con la agencia de la base", async () => {
    mock.method(db.query.agencies, "findFirst", async () => ({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa7492",
      name: "Bruji Tours",
      subscriptionStatus: "trialing",
      trialEndsAt: null,
      createdAt: "2026-11-01 10:00:00+00",
    }));
    mock.method(AgencySubscriptionService, "countActiveTours", async () => 3);
    mock.method(AgencySubscriptionService, "countTravelers", async () => 40);

    const result = await AgencySubscriptionService.getSubscription(
      AGENCY_A,
      new Date("2026-11-15T18:00:00Z"),
      {
        spei: { bank: "BBVA", beneficiary: "TripAgent", clabe: "012180015549201823" },
        stripePaymentLink: "https://buy.stripe.com/test",
        whatsappSupportNumber: "522281234567",
      },
    );

    assert.ok(result);
    assert.equal(result.trialEndsAt, "2026-12-01T10:00:00.000Z");
    assert.equal(result.trialDaysRemaining, 16);
    assert.deepEqual(result.metrics, { activeToursCount: 3, registeredTravelersCount: 40 });
    assert.equal(result.speiDetails?.reference, "BRUJI-7492");
    assert.equal(result.priceMxn, 999);
  });

  it("agencia inexistente → 404", async () => {
    mock.method(AgencySubscriptionService, "getSubscription", async () => null);
    const res = await app.inject({
      method: "GET",
      url: "/api/agencies/subscription",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });
    assert.equal(res.statusCode, 404);
  });
});

describe("PATCH /api/agencies no toca la suscripción", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("descarta subscriptionStatus, trialEndsAt e isActive del cuerpo", async () => {
    const update = mock.method(Agency, "updateAgency", async () => ({}));

    const res = await app.inject({
      method: "PATCH",
      url: "/api/agencies",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload: {
        name: "Bruji Tours",
        phone: "+522281234567",
        email: "hola@bruji.mx",
        clabeNumber: "012180015549201823",
        subscriptionStatus: "active",
        trialEndsAt: "2099-01-01T00:00:00Z",
        isActive: false,
      },
    });

    assert.equal(res.statusCode, 200);
    const body = update.mock.calls[0]?.arguments[1] as Record<string, unknown>;
    assert.equal(body.name, "Bruji Tours");
    for (const key of ["subscriptionStatus", "trialEndsAt", "isActive"]) {
      assert.ok(!(key in body), `${key} no debe llegar al servicio`);
    }
  });
});

// Aviso preventivo del panel (2026-11-30): `daysUntilExpiration` en días calendario de CDMX.
describe("Días para el vencimiento (computeDaysUntilExpiration)", () => {
  // 2026-11-22 12:00 CDMX (UTC−6 fijo).
  const NOW = new Date("2026-11-22T18:00:00Z");
  // Los cortes se registran al final del día en CDMX (23:59:59.999 −06:00 = 05:59:59.999Z del día siguiente).
  const endOfDay = (day: string) => `${day}T05:59:59.999Z`;
  const input = (overrides: Partial<Parameters<typeof computeDaysUntilExpiration>[0]>) => ({
    status: "active",
    trialExpired: false,
    trialDaysRemaining: 30,
    periodEndsAt: null,
    ...overrides,
  });

  it("trialing: es el mismo valor que trialDaysRemaining; vencida → null", () => {
    for (const trialDaysRemaining of [5, 1, 0]) {
      assert.equal(
        computeDaysUntilExpiration(input({ status: "trialing", trialDaysRemaining }), NOW),
        trialDaysRemaining,
      );
    }
    assert.equal(
      computeDaysUntilExpiration(
        input({ status: "trialing", trialExpired: true, trialDaysRemaining: 0 }),
        NOW,
      ),
      null,
    );
  });

  it("active: días calendario hasta el corte registrado (5, 1 y 0 = hoy)", () => {
    // Corte el día 27 (hoy es 22) → 5; el 23 → 1; el 22 → 0.
    assert.equal(
      computeDaysUntilExpiration(input({ periodEndsAt: endOfDay("2026-11-28") }), NOW),
      5,
    );
    assert.equal(
      computeDaysUntilExpiration(input({ periodEndsAt: endOfDay("2026-11-24") }), NOW),
      1,
    );
    assert.equal(
      computeDaysUntilExpiration(input({ periodEndsAt: endOfDay("2026-11-23") }), NOW),
      0,
    );
  });

  it("cuenta días del calendario de CDMX, no de UTC", () => {
    // 14:00 CDMX del 22 y corte a las 23:59 CDMX del 22: en UTC son los días 22 y 23 (daría 1).
    assert.equal(
      computeDaysUntilExpiration(
        input({ periodEndsAt: "2026-11-23T05:59:59.999Z" }),
        new Date("2026-11-22T20:00:00Z"),
      ),
      0,
    );
  });

  it("plan activo sin fecha registrada o con la fecha vencida → null", () => {
    assert.equal(computeDaysUntilExpiration(input({ periodEndsAt: null }), NOW), null);
    assert.equal(
      computeDaysUntilExpiration(input({ periodEndsAt: endOfDay("2026-11-21") }), NOW),
      null,
    );
  });

  it("cancel_scheduled: dentro de la ventana cuenta días; vencido → null", () => {
    assert.equal(
      computeDaysUntilExpiration(
        input({ status: "cancel_scheduled", periodEndsAt: endOfDay("2026-11-26") }),
        NOW,
      ),
      3,
    );
    assert.equal(
      computeDaysUntilExpiration(
        input({ status: "cancel_scheduled", periodEndsAt: endOfDay("2026-11-21") }),
        NOW,
      ),
      null,
    );
  });

  it("past_due y canceled → null aunque haya fecha de corte", () => {
    for (const status of ["past_due", "canceled"]) {
      assert.equal(
        computeDaysUntilExpiration(input({ status, periodEndsAt: endOfDay("2026-11-24") }), NOW),
        null,
      );
    }
  });
});

describe("getSubscription → daysUntilExpiration", () => {
  afterEach(() => mock.restoreAll());
  const NOW = new Date("2026-11-22T18:00:00Z");
  const NO_BILLING = { spei: null, stripePaymentLink: null, whatsappSupportNumber: null };

  const load = async (agency: Record<string, unknown>) => {
    mock.method(db.query.agencies, "findFirst", async () => ({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa7492",
      name: "Bruji Tours",
      subscriptionStatus: "trialing",
      trialEndsAt: null,
      createdAt: "2026-11-01 10:00:00+00",
      subscriptionPeriodEndsAt: null,
      subscriptionCanceledAt: null,
      subscriptionCancellationReason: null,
      subscriptionCancellationComment: null,
      ...agency,
    }));
    mock.method(AgencySubscriptionService, "countActiveTours", async () => 0);
    mock.method(AgencySubscriptionService, "countTravelers", async () => 0);
    const result = await AgencySubscriptionService.getSubscription(AGENCY_A, NOW, NO_BILLING);
    assert.ok(result);
    return result;
  };

  it("trialing: igual a trialDaysRemaining (5, 1, 0) y null con la prueba vencida", async () => {
    for (const [trialEndsAt, expected] of [
      ["2026-11-27T23:59:59.000Z", 5],
      ["2026-11-23T23:59:59.000Z", 1],
      ["2026-11-22T23:00:00.000Z", 0],
    ] as const) {
      const result = await load({ trialEndsAt });
      assert.equal(result.isReadOnly, false);
      assert.equal(result.daysUntilExpiration, expected);
      assert.equal(result.daysUntilExpiration, result.trialDaysRemaining);
      mock.restoreAll();
    }

    const expired = await load({ trialEndsAt: "2026-11-20T00:00:00.000Z" });
    assert.equal(expired.isReadOnly, true);
    assert.equal(expired.daysUntilExpiration, null);
  });

  it("active: días hasta la fecha registrada; sin fecha → null aunque currentPeriodEndsAt sea fin de mes", async () => {
    const five = await load({
      subscriptionStatus: "active",
      subscriptionPeriodEndsAt: "2026-11-28T05:59:59.999Z",
    });
    assert.equal(five.daysUntilExpiration, 5);
    mock.restoreAll();

    const today = await load({
      subscriptionStatus: "active",
      subscriptionPeriodEndsAt: "2026-11-23T05:59:59.999Z",
    });
    assert.equal(today.daysUntilExpiration, 0);
    mock.restoreAll();

    const expired = await load({
      subscriptionStatus: "active",
      subscriptionPeriodEndsAt: "2026-11-20T05:59:59.999Z",
    });
    assert.equal(expired.isReadOnly, false);
    assert.equal(expired.daysUntilExpiration, null);
    mock.restoreAll();

    const noDate = await load({ subscriptionStatus: "active", subscriptionPeriodEndsAt: null });
    assert.equal(noDate.isReadOnly, false);
    assert.equal(noDate.currentPeriodEndsAt, "2026-12-01T05:59:59.999Z"); // fin de mes: solo respaldo
    assert.equal(noDate.daysUntilExpiration, null);
  });

  it("cancel_scheduled: dentro de la ventana cuenta días; vencido (solo lectura) → null", async () => {
    const within = await load({
      subscriptionStatus: "cancel_scheduled",
      subscriptionPeriodEndsAt: "2026-11-25T05:59:59.999Z",
    });
    assert.equal(within.isReadOnly, false);
    assert.equal(within.daysUntilExpiration, 2);
    mock.restoreAll();

    const expired = await load({
      subscriptionStatus: "cancel_scheduled",
      subscriptionPeriodEndsAt: "2026-11-20T05:59:59.999Z",
    });
    assert.equal(expired.isReadOnly, true);
    assert.equal(expired.daysUntilExpiration, null);
  });

  it("past_due y canceled (solo lectura) → null", async () => {
    for (const subscriptionStatus of ["past_due", "canceled"]) {
      const result = await load({
        subscriptionStatus,
        subscriptionPeriodEndsAt: "2026-11-25T05:59:59.999Z",
      });
      assert.equal(result.isReadOnly, true);
      assert.equal(result.daysUntilExpiration, null);
      mock.restoreAll();
    }
  });
});
