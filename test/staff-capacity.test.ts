import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "../src/db/index.js";
import { AGENCY_A, USER_A, chain, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

// Cupo de staff vs. asientos de staff del croquis (2026-11-25): `PATCH /tours/:id` no deja el cupo
// por debajo de los bloqueos de staff (409 STAFF_SEATS_EXCEED_CAPACITY) y, con `releaseStaffSeats`,
// libera los bloqueos confirmados en la misma transacción.

const TOUR_ID = "c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5";
const dialect = new PgDialect();

const current = {
  maxCapacity: 20,
  staffCapacity: 3,
  price: 1000,
  currency: "MXN",
  depositPerPerson: 0,
  brochureUrl: null,
  departureDateTime: "2099-12-20",
  returnDate: null,
  cancelledAt: null,
  acceptsBankTransfer: false,
  acceptsCreditCard: false,
  acceptsCash: true,
};

/**
 * Transacción simulada: 1) fila del tour (FOR UPDATE), 2) bloqueos de staff del tour; ocupados
 * con `query.bookings.findMany`. Guarda los parámetros de cada DELETE y cada payload de UPDATE.
 */
function mockTourTx(blockedLabels: string[], tour: Record<string, unknown> = current) {
  const results: unknown[] = [[tour], blockedLabels.map((seatLabel) => ({ seatLabel }))];
  let call = 0;
  const deletes: unknown[][] = [];
  const updates: Record<string, unknown>[] = [];
  const tx = {
    select: mock.fn(() => chain(results[call++] ?? [])),
    query: { bookings: { findMany: async () => [] } },
    delete: mock.fn(() => ({
      where: (where: SQL) => {
        deletes.push(dialect.sqlToQuery(where).params);
        return Promise.resolve();
      },
    })),
    update: mock.fn(() => ({
      set: (payload: Record<string, unknown>) => {
        updates.push(payload);
        return chain([{ id: TOUR_ID }]);
      },
    })),
  };
  mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
  return { tx, deletes, updates };
}

describe("PATCH /api/tours/:id — cupo de staff", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const patch = (payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/api/tours/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload,
    });

  it("reducir de 3 a 1 con 3 bloqueos → 409 con los campos del contrato, sin escribir", async () => {
    const { deletes, updates } = mockTourTx(["1", "2", "3"]);

    const res = await patch({ staffCapacity: 1 });

    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), {
      error:
        "No puedes reducir los lugares de staff a 1 porque actualmente hay 3 asientos asignados en el croquis del autobús. Libera primero 2 asientos de staff en el mapa antes de reducir el cupo.",
      code: "STAFF_SEATS_EXCEED_CAPACITY",
      assignedStaffSeats: 3,
      requestedStaffCapacity: 1,
      releasableSeatLabels: ["1", "2", "3"],
    });
    assert.equal(deletes.length, 0);
    assert.equal(updates.length, 0);
  });

  it("mensaje en singular cuando falta liberar un asiento", async () => {
    mockTourTx(["4", "5"]);
    const res = await patch({ staffCapacity: 1 });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /hay 2 asientos asignados.*Libera primero 1 asiento de staff/);
  });

  it("reducir de 3 a 1 con 1 bloqueo → 200", async () => {
    const { updates } = mockTourTx(["1"]);
    const res = await patch({ staffCapacity: 1 });
    assert.equal(res.statusCode, 200);
    assert.equal(updates[0]?.staffCapacity, 1);
    assert.equal("releaseStaffSeats" in (updates[0] ?? {}), false);
  });

  it("releaseStaffSeats de 2 → 200: borra solo esos bloqueos y conserva el restante", async () => {
    const { deletes, updates } = mockTourTx(["1", "2", "3"]);

    const res = await patch({ staffCapacity: 1, releaseStaffSeats: ["2", "3"] });

    assert.equal(res.statusCode, 200);
    assert.equal(deletes.length, 1);
    assert.deepEqual(deletes[0], [TOUR_ID, "2", "3"]);
    assert.equal(updates[0]?.staffCapacity, 1);
  });

  it("releaseStaffSeats insuficiente → 409 con las etiquetas que siguen bloqueadas", async () => {
    mockTourTx(["1", "2", "3"]);
    const res = await patch({ staffCapacity: 1, releaseStaffSeats: ["3"] });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json().releasableSeatLabels, ["1", "2"]);
    assert.equal(res.json().assignedStaffSeats, 2);
  });

  it("una etiqueta sin bloqueo de staff en releaseStaffSeats → 404 sin borrar ni actualizar", async () => {
    const { deletes, updates } = mockTourTx(["1", "2", "3"]);
    const res = await patch({ staffCapacity: 1, releaseStaffSeats: ["2", "9"] });
    assert.equal(res.statusCode, 404);
    assert.match(res.json().error, /9 no está bloqueado para staff/);
    assert.equal(deletes.length, 0);
    assert.equal(updates.length, 0);
  });

  it("releaseStaffSeats con etiquetas repetidas → 400", async () => {
    const { deletes } = mockTourTx(["1", "2"]);
    const res = await patch({ staffCapacity: 0, releaseStaffSeats: ["1", "1"] });
    assert.equal(res.statusCode, 400);
    assert.equal(deletes.length, 0);
  });

  it("el croquis no tiene asientos de staff fijos: todo bloqueo es liberable", async () => {
    mockTourTx(["1"]);
    const res = await patch({ staffCapacity: 0 });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json().releasableSeatLabels, ["1"]);
  });

  it("reenviar el mismo cupo (formulario completo) no consulta los bloqueos", async () => {
    const { tx } = mockTourTx(["1", "2", "3", "4"]);
    const res = await patch({ staffCapacity: 3, title: "Nuevo título del tour" });
    assert.equal(res.statusCode, 200);
    assert.equal(tx.select.mock.callCount(), 1); // solo la fila del tour
  });

  it("la capacidad vendible sigue validándose (regla 12)", async () => {
    mockTourTx([]);
    const res = await patch({ staffCapacity: 20 });
    assert.equal(res.statusCode, 400);
  });

  it("Modo Auditoría: un tour FINALIZADO → 409 sin liberar asientos", async () => {
    const { deletes, updates } = mockTourTx(["1", "2"], {
      ...current,
      departureDateTime: "2020-01-10",
    });
    const res = await patch({ staffCapacity: 0, releaseStaffSeats: ["1", "2"] });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /solo consulta/);
    assert.equal(deletes.length, 0);
    assert.equal(updates.length, 0);
  });
});
