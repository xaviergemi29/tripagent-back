import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { BookingService } from "../src/modules/bookings/booking.service.js";
import { MagicTokenService } from "../src/modules/magic-tokens/magic-token.service.js";
import { TravelerService } from "../src/modules/travelers/travelers.service.js";
import {
  HOLDER_TOKEN_HEADER,
  HOLDER_TOKEN_TTL_MS,
  createHolderAccessToken,
  verifyHolderAccessToken,
} from "../src/shared/security/holder-access-token.js";
import { redactSensitiveUrl } from "../src/shared/security/client-ip.js";
import { maskPersonName } from "../src/shared/utils/name-mask.util.js";
import { AGENCY_A, AGENCY_B, createTestApp, holderHeaders, type TestApp } from "./helpers.js";

// Verificación del titular del Magic Link (2026-11-29): validate solo envía el nombre enmascarado;
// `verify-holder` compara el WhatsApp del titular y emite `X-Holder-Token` (24 h), que exigen
// `lookup-traveler` y el registro del grupo (OBS-029).

const BOOKING_ID = "b0b0b0b0-0000-4000-8000-000000000001";

const titularTraveler = {
  agencyId: AGENCY_A,
  deletedAt: null as string | null,
  fullName: "Carlos Ruiz",
  whatsappPhone: "+522281112233",
  whatsappCountry: "MX" as string | null,
  email: "carlos@correo.mx",
  emergencyContactName: "Rosa Ruiz",
  emergencyContactPhone: "+522289998877",
  emergencyContactCountry: "MX",
  birthDate: "1980-05-01",
};

function tokenRow(
  status = "AWAITING_REGISTRATION",
  traveler: Partial<typeof titularTraveler> = {},
) {
  return {
    agencyId: AGENCY_A,
    booking: {
      id: BOOKING_ID,
      status,
      deletedAt: null,
      passengers: [
        // Titular dado de baja (transferido): nunca es el que se verifica.
        {
          isTitular: true,
          status: "CANCELLED",
          boardingPoint: "Oxxo",
          traveler: { ...titularTraveler, whatsappPhone: "+522285550000" },
        },
        {
          isTitular: true,
          status: "ACTIVE",
          boardingPoint: "Plaza (06:00)",
          traveler: { ...titularTraveler, ...traveler },
        },
      ],
    },
  };
}

const verify = (app: TestApp, body: Record<string, unknown>, token = "tok", ip = "10.0.0.1") =>
  app.inject({
    method: "POST",
    url: `/api/magic-tokens/${token}/verify-holder`,
    payload: body,
    remoteAddress: ip,
  });

describe("maskPersonName", () => {
  it("2 primeras letras por palabra y el resto en *; palabras cortas: 1 letra + *", () => {
    assert.equal(maskPersonName("María Rodríguez"), "Ma*** Ro*******");
    assert.equal(maskPersonName("  Ana de la O "), "An* d* l* O*");
    assert.equal(maskPersonName(""), "");
  });
});

describe("POST /api/magic-tokens/:token/verify-holder", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("WhatsApp E.164 del titular vigente → 200 con token (24 h) y prefill sin notas médicas", async () => {
    const find = mock.method(db.query.magicTokens, "findFirst", (async () => tokenRow()) as never);
    const before = Date.now();

    const res = await verify(app, { whatsappPhone: "+522281112233", whatsappCountry: "MX" });

    assert.equal(res.statusCode, 200);
    const { holderAccessToken, expiresAt, prefillData } = res.json().data;
    assert.equal(verifyHolderAccessToken(holderAccessToken, "tok"), BOOKING_ID);
    const ttl = Date.parse(expiresAt) - before;
    assert.ok(ttl >= HOLDER_TOKEN_TTL_MS && ttl < HOLDER_TOKEN_TTL_MS + 60_000);
    assert.deepEqual(prefillData, {
      fullName: "Carlos Ruiz",
      whatsappPhone: "+522281112233",
      whatsappCountry: "MX",
      email: "carlos@correo.mx",
      emergencyContactName: "Rosa Ruiz",
      emergencyContactPhone: "+522289998877",
      emergencyContactCountry: "MX",
      birthDate: "1980-05-01",
      boardingPoint: "Plaza (06:00)",
    });
    // La consulta pide columnas con lista blanca (sin notas ni datos internos del viajero).
    const query = find.mock.calls[0]!.arguments[0] as unknown as {
      with: { booking: { with: { passengers: { with: { traveler: { columns: object } } } } } };
    };
    assert.equal("medicalNotes" in query.with.booking.with.passengers.with.traveler.columns, false);
  });

  it("número guardado en 10 dígitos (legado) coincide con el E.164 y con los 10 dígitos", async () => {
    mock.method(db.query.magicTokens, "findFirst", (async () =>
      tokenRow("AWAITING_REGISTRATION", {
        whatsappPhone: "+522281112233",
        whatsappCountry: null,
      })) as never);

    for (const body of [
      { whatsappPhone: "+522281112233", whatsappCountry: "MX" },
      { whatsappPhone: "+522281112233" },
    ]) {
      const res = await verify(app, body, "tok-legado", "10.0.0.2");
      assert.equal(res.statusCode, 200, JSON.stringify(body));
      assert.equal(res.json().data.prefillData.whatsappPhone, "+522281112233");
    }
  });

  it("número incorrecto → 401 HOLDER_MISMATCH sin revelar el número ni el nombre", async () => {
    mock.method(db.query.magicTokens, "findFirst", (async () => tokenRow()) as never);

    // El número del titular cancelado (transferido) tampoco sirve.
    for (const whatsappPhone of ["+522289990000", "+522285550000"]) {
      const res = await verify(app, { whatsappPhone, whatsappCountry: "MX" }, "tok-x", "10.0.0.3");
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), {
        error:
          "El número no coincide con el titular de esta reserva. Verifica los dígitos o pide ayuda a la agencia.",
        code: "HOLDER_MISMATCH",
      });
      assert.ok(!res.body.includes("+522281112233"));
      assert.ok(!res.body.includes("Carlos"));
    }
  });

  it("titular de otra agencia o borrado → 401 (aislado a la agencia del token)", async () => {
    for (const traveler of [{ agencyId: AGENCY_B }, { deletedAt: "2026-11-01T00:00:00Z" }]) {
      mock.method(db.query.magicTokens, "findFirst", (async () =>
        tokenRow("AWAITING_REGISTRATION", traveler)) as never);
      const res = await verify(app, { whatsappPhone: "+522281112233" }, "tok-y", "10.0.0.4");
      assert.equal(res.statusCode, 401);
      mock.restoreAll();
    }
  });

  for (const status of ["PENDING", "CONFIRMED", "CANCELLED"]) {
    it(`reserva ya registrada o cerrada (${status}) → 409 REGISTRATION_CLOSED`, async () => {
      mock.method(db.query.magicTokens, "findFirst", (async () => tokenRow(status)) as never);
      const res = await verify(app, { whatsappPhone: "+522281112233" }, "tok-z", "10.0.0.5");
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "REGISTRATION_CLOSED");
      assert.equal("data" in res.json(), false);
    });
  }

  it("token inexistente → 404 con el formato de validate", async () => {
    mock.method(db.query.magicTokens, "findFirst", (async () => undefined) as never);
    const res = await verify(app, { whatsappPhone: "+522281112233" }, "no-existe", "10.0.0.6");
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { isValid: false, error: { code: "NOT_FOUND" } });
  });

  it("teléfono inválido o país que no coincide con la lada → 400 sin consultar", async () => {
    const find = mock.method(db.query.magicTokens, "findFirst", (async () => tokenRow()) as never);
    for (const body of [
      { whatsappPhone: "123" },
      { whatsappPhone: "+522281112233", whatsappCountry: "US" },
    ]) {
      const res = await verify(app, body, "tok-v", "10.0.0.7");
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    assert.equal(find.mock.callCount(), 0);
  });

  it("límite de 8 intentos cada 10 min por IP + token → 429; otro token sigue disponible", async () => {
    const limited = await createTestApp();
    try {
      mock.method(db.query.magicTokens, "findFirst", (async () => tokenRow()) as never);
      const wrong = { whatsappPhone: "+522289990000" };
      for (let attempt = 1; attempt <= 8; attempt++) {
        const res = await verify(limited, wrong, "tok-limite", "10.9.9.9");
        assert.equal(res.statusCode, 401, `intento ${attempt}`);
      }
      const blocked = await verify(limited, wrong, "tok-limite", "10.9.9.9");
      assert.equal(blocked.statusCode, 429);
      assert.match(blocked.json().error, /Demasiados intentos/);

      const otherToken = await verify(limited, wrong, "tok-otro", "10.9.9.9");
      assert.equal(otherToken.statusCode, 401);
    } finally {
      await limited.close();
    }
  });

  it("el log oculta el token de la URL", () => {
    assert.equal(
      redactSensitiveUrl("/api/magic-tokens/abc123/verify-holder"),
      "/api/magic-tokens/***/verify-holder",
    );
  });
});

describe("X-Holder-Token en lookup-traveler y en el registro del grupo (OBS-029)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const DAY_PLUS = HOLDER_TOKEN_TTL_MS + 60_000;
  const invalidHeaders: Array<[string, Record<string, string>]> = [
    ["sin header", {}],
    [
      "token vencido",
      {
        [HOLDER_TOKEN_HEADER]: createHolderAccessToken(BOOKING_ID, "tok", Date.now() - DAY_PLUS)
          .holderAccessToken,
      },
    ],
    ["token de otra reserva", holderHeaders("otro-magic-token")],
    ["token alterado", { [HOLDER_TOKEN_HEADER]: `${holderHeaders("tok")[HOLDER_TOKEN_HEADER]}x` }],
  ];
  const INVALID_BODY = {
    error: "Tu sesión de verificación expiró. Vuelve a confirmar tu número de WhatsApp.",
    code: "HOLDER_TOKEN_INVALID",
  };

  const registerBody = {
    token: "tok",
    mainClient: {
      fullName: "Carlos Ruiz",
      whatsappPhone: "+522281112233",
      whatsappCountry: "MX",
      emergencyContactName: "Rosa Ruiz",
      emergencyContactPhone: "+522289998877",
      emergencyContactCountry: "MX",
      birthDate: "1980-05-01",
      boardingPoint: "Plaza (06:00)",
    },
    hasCompanions: false,
    companions: [],
    privacyNoticeAccepted: true,
  };

  for (const [label, headers] of invalidHeaders) {
    it(`lookup-traveler ${label} → 401 HOLDER_TOKEN_INVALID sin consultar`, async () => {
      const context = mock.method(MagicTokenService, "findRegistrationContext", (async () => ({
        agencyId: AGENCY_A,
      })) as never);
      const find = mock.method(
        TravelerService,
        "findSingleTravelerByPhone",
        (async () => ({})) as never,
      );

      const res = await app.inject({
        method: "GET",
        url: "/api/magic-tokens/tok/lookup-traveler?phone=%2B522281112233",
        headers,
      });

      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), INVALID_BODY);
      assert.equal(context.mock.callCount(), 0);
      assert.equal(find.mock.callCount(), 0);
    });

    it(`registro del grupo ${label} → 401 HOLDER_TOKEN_INVALID sin escribir`, async () => {
      const process = mock.method(
        BookingService,
        "processGroupBooking",
        (async () => ({})) as never,
      );
      const transaction = mock.method(db, "transaction", (async () => ({})) as never);

      const res = await app.inject({
        method: "POST",
        url: "/api/bookings/public/register",
        headers,
        payload: registerBody,
      });

      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), INVALID_BODY);
      assert.equal(process.mock.callCount(), 0);
      assert.equal(transaction.mock.callCount(), 0);
    });
  }

  it("lookup-traveler con token válido → 200", async () => {
    mock.method(MagicTokenService, "findRegistrationContext", (async () => ({
      agencyId: AGENCY_A,
    })) as never);
    mock.method(
      TravelerService,
      "findSingleTravelerByPhone",
      (async () => titularTraveler) as never,
    );

    const res = await app.inject({
      method: "GET",
      url: "/api/magic-tokens/tok/lookup-traveler?phone=%2B522281112233",
      headers: holderHeaders("tok", BOOKING_ID),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().fullName, "Carlos Ruiz");
  });

  it("registro del grupo con token válido → 201", async () => {
    const process = mock.method(BookingService, "processGroupBooking", (async () => ({
      bookingId: BOOKING_ID,
    })) as never);

    const res = await app.inject({
      method: "POST",
      url: "/api/bookings/public/register",
      headers: holderHeaders("tok", BOOKING_ID),
      payload: registerBody,
    });

    assert.equal(res.statusCode, 201);
    assert.equal(process.mock.callCount(), 1);
  });

  it("el token del titular no sirve como sesión del panel (cookie ni Bearer)", async () => {
    const { holderAccessToken } = createHolderAccessToken(BOOKING_ID, "tok");

    const withCookie = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { token: holderAccessToken },
    });
    const withBearer = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${holderAccessToken}` },
    });

    assert.equal(withCookie.statusCode, 401);
    assert.equal(withBearer.statusCode, 401);
  });

  it("CORS permite el header X-Holder-Token", async () => {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/bookings/public/register",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-holder-token",
      },
    });

    assert.match(String(res.headers["access-control-allow-headers"]), /X-Holder-Token/);
  });
});
