import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import {
  activateSubscription,
  formatActivationReport,
  parseActivateArgs,
} from "../src/db/activate-subscription.js";
import {
  computeActivatedPeriodEnd,
  computeDaysUntilExpiration,
  firstExpiringWarningDate,
} from "../src/shared/utils/subscription.util.js";
import { chain } from "./helpers.js";

const NOW = new Date("2026-11-30T18:00:00Z"); // 30 de noviembre, 12:00 CDMX
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("computeActivatedPeriodEnd", () => {
  it("sin corte previo: hoy + 30 días al final del día CDMX", () => {
    assert.equal(computeActivatedPeriodEnd(null, 1, NOW), "2026-12-31T05:59:59.999Z");
  });

  it("corte futuro: se extiende desde él", () => {
    assert.equal(
      computeActivatedPeriodEnd("2026-12-10T05:59:59.999Z", 1, NOW),
      // 9 dic (CDMX) + 30 días = 8 ene
      "2027-01-09T05:59:59.999Z",
    );
  });

  it("corte vencido: se cuenta desde hoy", () => {
    assert.equal(
      computeActivatedPeriodEnd("2026-11-01T05:59:59.999Z", 1, NOW),
      "2026-12-31T05:59:59.999Z",
    );
  });

  it("months=2 suma 60 días", () => {
    assert.equal(computeActivatedPeriodEnd(null, 2, NOW), "2027-01-30T05:59:59.999Z");
  });

  it("alimenta computeDaysUntilExpiration con ~30 días", () => {
    const end = computeActivatedPeriodEnd(null, 1, NOW);
    const days = computeDaysUntilExpiration(
      {
        status: "active",
        trialExpired: false,
        trialDaysRemaining: 0,
        periodEndsAt: end,
      },
      NOW,
    );
    assert.equal(days, 30);
  });

  it("borde de medianoche: 23:30 CDMX (ya día siguiente en UTC) cuenta como el día CDMX", () => {
    const lateNight = new Date("2026-12-01T05:30:00Z"); // 30 nov 23:30 CDMX
    assert.equal(computeActivatedPeriodEnd(null, 1, lateNight), "2026-12-31T05:59:59.999Z");
  });

  it("el aviso preventivo empieza 5 días antes del corte", () => {
    assert.equal(firstExpiringWarningDate("2026-12-31T05:59:59.999Z"), "2026-12-25");
    const end = "2026-12-31T05:59:59.999Z";
    const input = {
      status: "active",
      trialExpired: false,
      trialDaysRemaining: 0,
      periodEndsAt: end,
    };
    assert.equal(computeDaysUntilExpiration(input, new Date("2026-12-25T18:00:00Z")), 5);
  });
});

describe("parseActivateArgs", () => {
  it("aplica defaults", () => {
    assert.deepEqual(parseActivateArgs([`--agencyId=${ID}`]), {
      agencyId: ID,
      months: 1,
      dryRun: false,
    });
    assert.deepEqual(parseActivateArgs([`--agencyId=${ID}`, "--months=3", "--dryRun"]), {
      agencyId: ID,
      months: 3,
      dryRun: true,
    });
  });

  it("rechaza uuid inválido, months inválido y flags desconocidos", () => {
    assert.throws(() => parseActivateArgs([]), /agencyId/);
    assert.throws(() => parseActivateArgs(["--agencyId=abc"]), /UUID/);
    for (const months of ["0", "1.5", "abc", "25", "-1"]) {
      assert.throws(() => parseActivateArgs([`--agencyId=${ID}`, `--months=${months}`]), /months/);
    }
    assert.throws(() => parseActivateArgs([`--agencyId=${ID}`, "--foo=1"]));
  });
});

function fakeTransaction(row: Record<string, unknown> | undefined) {
  const updates: Record<string, unknown>[] = [];
  const tx = {
    select: () => chain(row ? [row] : []),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return chain(undefined);
      },
    }),
  };
  mock.method(db, "transaction", async (fn: (t: unknown) => unknown) => fn(tx));
  return updates;
}

describe("activateSubscription", () => {
  afterEach(() => mock.restoreAll());
  const base = { months: 1, agencyId: ID };

  it("agencia inexistente o borrada: error y no escribe", async () => {
    const updates = fakeTransaction(undefined);
    await assert.rejects(activateSubscription({ ...base, dryRun: false }, NOW), /no existe/);
    assert.equal(updates.length, 0);
  });

  it("limpia los restos de una baja programada y deja active", async () => {
    const updates = fakeTransaction({
      name: "Bruji Tours",
      isActive: true,
      subscriptionStatus: "cancel_scheduled",
      subscriptionPeriodEndsAt: "2026-12-10T05:59:59.999Z",
    });
    const result = await activateSubscription({ ...base, dryRun: false }, NOW);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], {
      subscriptionStatus: "active",
      subscriptionPeriodEndsAt: "2027-01-09T05:59:59.999Z",
      subscriptionCanceledAt: null,
      subscriptionCancellationReason: null,
      subscriptionCancellationComment: null,
      updatedAt: NOW.toISOString(),
    });
    assert.equal(result.previousStatus, "cancel_scheduled");
  });

  it("en trialing la base es hoy aunque exista un corte futuro", async () => {
    fakeTransaction({
      name: "X",
      isActive: true,
      subscriptionStatus: "trialing",
      subscriptionPeriodEndsAt: "2027-06-01T05:59:59.999Z",
    });
    const result = await activateSubscription({ ...base, dryRun: false }, NOW);
    assert.equal(result.newPeriodEndsAt, "2026-12-31T05:59:59.999Z");
  });

  it("--dryRun calcula sin escribir", async () => {
    const updates = fakeTransaction({
      name: "X",
      isActive: true,
      subscriptionStatus: "past_due",
      subscriptionPeriodEndsAt: null,
    });
    const result = await activateSubscription({ ...base, dryRun: true }, NOW);
    assert.equal(updates.length, 0);
    assert.equal(result.dryRun, true);
    assert.match(formatActivationReport(result)[0] ?? "", /SIMULACIÓN/);
  });

  it("isActive=false emite la advertencia", async () => {
    fakeTransaction({
      name: "X",
      isActive: false,
      subscriptionStatus: "past_due",
      subscriptionPeriodEndsAt: null,
    });
    const result = await activateSubscription({ ...base, dryRun: false }, NOW);
    assert.ok(formatActivationReport(result).some((l) => l.startsWith("ADVERTENCIA")));
  });
});
