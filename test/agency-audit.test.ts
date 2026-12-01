import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { getTableName, type Table } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { Agency } from "../src/modules/agencies/agency.service.js";
import { AgencyBrandingService } from "../src/modules/agencies/agency-branding.service.js";
import { AGENCY_A, USER_A, chain, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

// Auditoría por operador: toda escritura sobre la agencia (perfil, políticas, identidad visual y
// logotipo) deja `updatedByUserId` junto con `updatedAt`.

type Written = { table: string; set: Record<string, unknown> };

/** Registra cada `update(tabla).set(valores)` hecho con la transacción o con `db`. */
function recordUpdates() {
  const written: Written[] = [];
  const update = (table: Table) => ({
    set: (set: Record<string, unknown>) => {
      written.push({ table: getTableName(table), set });
      return chain([{ id: AGENCY_A, policies: null }]);
    },
  });
  return { written, update };
}

describe("Agencia: updatedByUserId en cada escritura", () => {
  afterEach(() => mock.restoreAll());

  const expectAudit = (written: Written[]) => {
    const agencyUpdate = written.find((w) => w.table === "agencies");
    assert.ok(agencyUpdate, "debe actualizar agencies");
    assert.equal(agencyUpdate.set.updatedByUserId, USER_A);
    assert.equal(typeof agencyUpdate.set.updatedAt, "string");
  };

  it("perfil (PATCH /agencies)", async () => {
    const { written, update } = recordUpdates();
    mock.method(db, "update", update as never);
    await Agency.updateAgency(
      AGENCY_A,
      { name: "Agencia", phone: "+522281234567", phoneCountry: "MX", email: "a@a.mx" },
      USER_A,
    );
    expectAudit(written);
  });

  it("políticas", async () => {
    const { written, update } = recordUpdates();
    mock.method(db, "update", update as never);
    await Agency.updatePolicies(AGENCY_A, "Sin reembolsos", USER_A);
    expectAudit(written);
  });

  it("identidad visual (colores) en la misma transacción del upsert", async () => {
    const { written, update } = recordUpdates();
    const tx = { insert: () => ({ values: () => chain(undefined) }), update };
    mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
    mock.method(db.query.agencies, "findFirst", (async () => ({
      logoPath: null,
      branding: null,
    })) as never);

    await AgencyBrandingService.updateColors(AGENCY_A, USER_A, { primaryColor: "#0f172a" });
    expectAudit(written);
  });

  it("logotipo: subir (ruta nueva) y quitar (null)", async () => {
    for (const logoPath of ["/uploads/logos/agency-x-1.png", null]) {
      const { written, update } = recordUpdates();
      const tx = { select: () => chain([{ logoPath: null }]), update };
      mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);

      await AgencyBrandingService.setLogoPath(AGENCY_A, logoPath, USER_A);
      expectAudit(written);
      assert.equal(written.find((w) => w.table === "agencies")!.set.logoPath, logoPath);
      mock.restoreAll();
    }
  });
});

describe("Agencia: las rutas pasan el operador de la sesión", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("PATCH /agencies y PATCH /agencies/policies", async () => {
    const updateAgency = mock.method(Agency, "updateAgency", async () => ({}) as never);
    const updatePolicies = mock.method(Agency, "updatePolicies", async () => ({ policies: null }));
    const cookies = sessionCookie(app, AGENCY_A, USER_A);

    const profile = await app.inject({
      method: "PATCH",
      url: "/api/agencies",
      cookies,
      payload: { name: "Agencia", phone: "+522281234567", phoneCountry: "MX", email: "a@a.mx" },
    });
    const policies = await app.inject({
      method: "PATCH",
      url: "/api/agencies/policies",
      cookies,
      payload: { policies: "Texto" },
    });

    assert.equal(profile.statusCode, 200);
    assert.equal(policies.statusCode, 200);
    assert.equal(updateAgency.mock.calls[0]?.arguments[2], USER_A);
    assert.equal(updatePolicies.mock.calls[0]?.arguments[2], USER_A);
  });
});
