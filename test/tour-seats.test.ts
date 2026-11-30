import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { SQL } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { bookingPassengers, bookings, tourBlockedSeats, tours } from "../src/db/schema.js";
import {
  AGENCY_A,
  AGENCY_B,
  USER_A,
  USER_B,
  chain,
  createTestApp,
  rowMatches,
  sessionCookie,
  type TestApp,
} from "./helpers.js";

const TOUR_A = "77777777-7777-4777-8777-777777777777";
const TOUR_B = "88888888-8888-4888-8888-888888888888";
const BOOKING_A = "99999999-9999-4999-8999-999999999999";
const PASSENGER_A = "aaaaaaaa-0000-4000-8000-000000000001"; // traveler.id de un pasajero del tour A
const PASSENGER_B = "bbbbbbbb-0000-4000-8000-000000000002"; // traveler.id de otra agencia

// Tour A: $1,000 por persona, anticipo $500 por persona.
const toursTable = [
  { id: TOUR_A, agencyId: AGENCY_A, deletedAt: null, price: 1000, depositPerPerson: 500 },
  { id: TOUR_B, agencyId: AGENCY_B, deletedAt: null, price: 1000, depositPerPerson: 500 },
];

/** Grupo de 2 lugares ($2,000) del pasajero A. Anticipo requerido: 2 × $500 = $1,000. */
const groupWithPaid = (amountPaid: number) => ({
  id: "bp-1",
  booking: { amountPaid, totalPrice: 2000, magicToken: { numberPassengers: 2 } },
});

const toursFindFirst = async ({ where }: { where?: SQL }) =>
  toursTable.find((t) => rowMatches(where, t));

const seatsUrl = (tourId: string, seat?: string) =>
  `/api/seats/${tourId}/seats${seat ? `/${seat}` : ""}`;

/**
 * Transacción simulada de updateSeatStatus. `assignedRows` es lo que devuelve el UPDATE de
 * asignación (filas de booking_passengers del tour que coinciden con passengerId) y `passenger`
 * lo que encuentra la validación de anticipo (undefined = el pasajero no es de este tour).
 */
function mockSeatTransaction(
  assignedRows: { id: string }[],
  passenger: ReturnType<typeof groupWithPaid> | undefined = groupWithPaid(1000),
  /** OBS-039: bloqueos de staff existentes y ocupante actual del asiento (otro pasajero). */
  seatState: { blockedRows?: { id: string }[]; occupantName?: string } = {},
) {
  // El select se resuelve por tabla: tours (candado), bookings, bloqueos de staff y ocupante.
  const select = mock.fn(() => ({
    from: (table: unknown) => {
      if (table === tours) return chain([{ staffCapacity: 2 }]);
      if (table === bookings) return chain([{ id: BOOKING_A, status: "PENDING" }]);
      if (table === tourBlockedSeats) return chain(seatState.blockedRows ?? []);
      if (table === bookingPassengers) {
        return chain(seatState.occupantName ? [{ fullName: seatState.occupantName }] : []);
      }
      return chain([]);
    },
  }));
  const sets: Record<string, unknown>[] = [];
  const update = mock.fn(() => ({
    set: (values: Record<string, unknown>) => {
      sets.push(values);
      return chain(assignedRows);
    },
  }));
  const del = mock.fn(() => chain(undefined));
  const insert = mock.fn(() => chain(undefined));
  const tx = {
    query: {
      tours: { findFirst: toursFindFirst },
      bookingPassengers: { findFirst: async () => passenger },
    },
    select,
    update,
    delete: del,
    insert,
  };
  mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
  return { select, update, del, insert, sets };
}

describe("/api/seats: autenticación y aislamiento por agencia", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  describe("GET /:tourId/seats", () => {
    it("sin autenticación: 401 y no consulta la base", async () => {
      const findFirst = mock.method(db.query.tours, "findFirst", toursFindFirst as never);
      const select = mock.method(db, "select", (() => chain([])) as never);

      const res = await app.inject({ method: "GET", url: seatsUrl(TOUR_A) });

      assert.equal(res.statusCode, 401);
      assert.equal(findFirst.mock.callCount(), 0);
      assert.equal(select.mock.callCount(), 0);
    });

    it("usuario de A lee el mapa de asientos de su tour", async () => {
      mock.method(db.query.tours, "findFirst", toursFindFirst as never);
      const results = [
        [{ seatLabel: "01", passengerId: PASSENGER_A, fullName: "Pasajero A" }],
        [{ seatLabel: "02", reason: "STAFF" }],
      ];
      mock.method(db, "select", (() => chain(results.shift())) as never);

      const res = await app.inject({
        method: "GET",
        url: seatsUrl(TOUR_A),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().data, [
        {
          seatLabel: "01",
          status: "ASSIGNED",
          passenger: { id: PASSENGER_A, fullName: "Pasajero A" },
        },
        { seatLabel: "02", status: "BLOCKED", passenger: null },
      ]);
    });

    it("usuario de A no puede leer los asientos de un tour de B (404, sin leer pasajeros)", async () => {
      mock.method(db.query.tours, "findFirst", toursFindFirst as never);
      const select = mock.method(db, "select", (() => chain([])) as never);

      const res = await app.inject({
        method: "GET",
        url: seatsUrl(TOUR_B),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });

      assert.equal(res.statusCode, 404);
      assert.equal(select.mock.callCount(), 0);
    });
  });

  describe("PATCH /:tourId/seats/:seatLabel", () => {
    it("sin autenticación: 401 y no abre transacción", async () => {
      const transaction = mock.method(db, "transaction", (async () => undefined) as never);

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        payload: { status: "BLOCKED" },
      });

      assert.equal(res.statusCode, 401);
      assert.equal(transaction.mock.callCount(), 0);
    });

    it("usuario de B no puede modificar asientos del tour de A (404, sin escrituras)", async () => {
      const { select, update, del, insert } = mockSeatTransaction([{ id: "row" }]);

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_B, USER_B),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 404);
      assert.equal(select.mock.callCount() + update.mock.callCount(), 0);
      assert.equal(del.mock.callCount() + insert.mock.callCount(), 0);
    });

    it("usuario de A asigna un asiento a un pasajero de su tour", async () => {
      const { update, sets } = mockSeatTransaction([{ id: "row" }]);

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().data, { success: true, seatLabel: "01", status: "ASSIGNED" });
      assert.equal(update.mock.callCount(), 2); // liberar etiqueta + asignar
      // Auditoría: la asignación guarda al operador de la sesión.
      assert.deepEqual(sets[1], { seatLabel: "01", seatAssignedByUserId: USER_A });
    });

    it("manipular passengerId con un viajero ajeno al tour: 404 (la transacción se revierte)", async () => {
      mockSeatTransaction([], undefined); // el viajero no pertenece a ninguna reserva del tour

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_B },
      });

      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error, "Pasajero no encontrado en este tour");
    });

    it("regla del PM: un abono menor al anticipo requerido no da derecho a asiento (409)", async () => {
      // Pagó $50 y el anticipo del grupo es $1,000.
      const { update, del } = mockSeatTransaction([{ id: "row" }], groupWithPaid(50));

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /anticipo requerido/);
      // Se rechaza antes de escribir: el asiento no se libera ni se reasigna.
      assert.equal(update.mock.callCount() + del.mock.callCount(), 0);
    });

    it("regla del PM: cubrir exactamente el anticipo requerido da derecho a asiento", async () => {
      const { update } = mockSeatTransaction([{ id: "row" }], groupWithPaid(1000));

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 2);
    });

    it("OBS-039: asiento ocupado por otro pasajero sin force: 409 SEAT_ALREADY_OCCUPIED y no escribe", async () => {
      const { update, del, insert } = mockSeatTransaction([{ id: "row" }], undefined, {
        occupantName: "María López",
      });

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "SEAT_ALREADY_OCCUPIED");
      assert.equal(res.json().occupantName, "María López");
      // El ocupante original no se toca: ni se libera su asiento ni se asigna el nuevo.
      assert.equal(update.mock.callCount() + del.mock.callCount() + insert.mock.callCount(), 0);
    });

    it("OBS-039: asiento bloqueado para staff sin force: 409 SEAT_BLOCKED_FOR_STAFF y conserva el bloqueo", async () => {
      const { update, del } = mockSeatTransaction([{ id: "row" }], undefined, {
        blockedRows: [{ id: "blk-1" }],
      });

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A, force: false },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "SEAT_BLOCKED_FOR_STAFF");
      assert.equal(res.json().occupantName, undefined);
      assert.equal(update.mock.callCount() + del.mock.callCount(), 0);
    });

    it("OBS-039: con force true reemplaza al ocupante y libera el bloqueo de staff", async () => {
      const { update, del, sets } = mockSeatTransaction([{ id: "row" }], undefined, {
        blockedRows: [{ id: "blk-1" }],
        occupantName: "María López",
      });

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A, force: true },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 2); // libera al ocupante + asigna
      assert.equal(del.mock.callCount(), 1); // borra el bloqueo de staff
      assert.deepEqual(sets[0], { seatLabel: null });
      assert.deepEqual(sets[1], { seatLabel: "01", seatAssignedByUserId: USER_A });
    });

    it("OBS-039: el mismo pasajero en su propio asiento sin force es idempotente (200)", async () => {
      // El ocupante excluye al propio pasajero (`ne travelerId`): la consulta no devuelve nada.
      const { update } = mockSeatTransaction([{ id: "row" }]);

      const res = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "01"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "ASSIGNED", passengerId: PASSENGER_A },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 2);
    });

    it("usuario de A bloquea y libera asientos de su tour", async () => {
      const { insert } = mockSeatTransaction([]);

      const blocked = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "03"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "BLOCKED" },
      });
      const released = await app.inject({
        method: "PATCH",
        url: seatsUrl(TOUR_A, "03"),
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: { status: "AVAILABLE", passengerId: null },
      });

      assert.equal(blocked.statusCode, 200);
      assert.equal(released.statusCode, 200);
      assert.equal(insert.mock.callCount(), 1); // solo el bloqueo inserta
    });
  });
});
