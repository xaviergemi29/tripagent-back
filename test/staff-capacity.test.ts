import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "../src/db/index.js";
import { AGENCY_A, USER_A, chain, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

// Cupo de staff vs. asientos de staff del croquis (2026-11-25): `PATCH /tours/:id` no deja el cupo
// por debajo de los bloqueos de staff (409 STAFF_ALLOCATIONS_EXCEED_CAPACITY, asientos y/o camas de hotel) y, con
// `releaseStaffSeats` y `releaseStaffLodgingSlots`, libera lo confirmado en la misma transacción.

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
 * Transacción simulada: 1) fila del tour (FOR UPDATE), 2) bloqueos de staff del tour, 3…) consultas
 * de hospedaje en orden (`lodgingResults`); ocupados con `query.bookings.findMany`. Guarda los parámetros de cada DELETE y cada payload de UPDATE.
 */
function mockTourTx(
  blockedLabels: string[],
  tour: Record<string, unknown> = current,
  lodgingResults: unknown[] = [],
) {
  const results: unknown[] = [
    [tour],
    blockedLabels.map((seatLabel) => ({ seatLabel })),
    ...lodgingResults,
  ];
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
        "No puedes reducir los lugares de staff a 1: el croquis tiene 3 asientos asignados (libera 2). Libera primero lo sobrante antes de reducir el cupo.",
      code: "STAFF_ALLOCATIONS_EXCEED_CAPACITY",
      requestedStaffCapacity: 1,
      seats: { assignedCount: 3, requiredCount: 2, releasableSeatLabels: ["1", "2", "3"] },
      hotels: [],
    });
    assert.equal(deletes.length, 0);
    assert.equal(updates.length, 0);
  });

  it("mensaje en singular cuando falta liberar un asiento", async () => {
    mockTourTx(["4", "5"]);
    const res = await patch({ staffCapacity: 1 });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /el croquis tiene 2 asientos asignados \(libera 1\)/);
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
    assert.deepEqual(res.json().seats, {
      assignedCount: 2,
      requiredCount: 1,
      releasableSeatLabels: ["1", "2"],
    });
    assert.deepEqual(res.json().hotels, []);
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
    assert.deepEqual(res.json().seats.releasableSeatLabels, ["1"]);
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

  describe("camas de hotel de staff (releaseStaffLodgingSlots)", () => {
    const ROOM_1 = "a1a1a1a1-0000-4000-8000-000000000001";
    const ROOM_2 = "a1a1a1a1-0000-4000-8000-000000000002";
    const ROOM_3 = "a1a1a1a1-0000-4000-8000-000000000003";
    const HOTEL_1 = "b1b1b1b1-0000-4000-8000-000000000001";
    const HOTEL_2 = "b1b1b1b1-0000-4000-8000-000000000002";

    const rooms = [
      { id: ROOM_1, position: 1, roomNumber: "101", matrimonialBeds: 1, singleBeds: 0 },
      { id: ROOM_2, position: 2, roomNumber: null, matrimonialBeds: 0, singleBeds: 2 },
      { id: ROOM_3, position: 1, roomNumber: null, matrimonialBeds: 1, singleBeds: 1 },
    ];
    const hotels = [
      { id: HOTEL_1, name: "Hotel Real", createdAt: "2026-11-20T10:00:00.000Z" },
      { id: HOTEL_2, name: "Hotel Mar", createdAt: "2026-11-21T10:00:00.000Z" },
    ];
    // Staff: Hotel Real (3 lugares), Hotel Mar (2 lugares).
    const staffRows = [
      { hotelId: HOTEL_1, roomId: ROOM_2, slotIndex: 2 },
      { hotelId: HOTEL_1, roomId: ROOM_1, slotIndex: 2 },
      { hotelId: HOTEL_1, roomId: ROOM_1, slotIndex: 1 },
      { hotelId: HOTEL_2, roomId: ROOM_3, slotIndex: 3 },
      { hotelId: HOTEL_2, roomId: ROOM_3, slotIndex: 1 },
    ];
    const withIds = staffRows.map((row, i) => ({ id: `row-${i}`, ...row }));

    it("exceso solo en un hotel → 409 con camas legibles y seats null", async () => {
      const { updates } = mockTourTx([], current, [staffRows, rooms, hotels]);
      const res = await patch({ staffCapacity: 2 }); // Hotel Real tiene 3, Hotel Mar 2
      assert.equal(res.statusCode, 409);
      const body = res.json();
      assert.equal(body.code, "STAFF_ALLOCATIONS_EXCEED_CAPACITY");
      assert.equal(body.requestedStaffCapacity, 2);
      assert.equal(body.seats, null);
      assert.deepEqual(body.hotels, [
        {
          hotelId: HOTEL_1,
          hotelName: "Hotel Real",
          assignedCount: 3,
          requiredCount: 1,
          beds: [
            {
              roomId: ROOM_1,
              slotIndex: 1,
              roomLabel: "Hab. 101",
              bedLabel: "Cama matrimonial 1 (lugar 1)",
            },
            {
              roomId: ROOM_1,
              slotIndex: 2,
              roomLabel: "Hab. 101",
              bedLabel: "Cama matrimonial 1 (lugar 2)",
            },
            {
              roomId: ROOM_2,
              slotIndex: 2,
              roomLabel: "Habitación 2",
              bedLabel: "Cama individual 2",
            },
          ],
        },
      ]);
      assert.equal(updates.length, 0);
    });

    it("exceso en varios hoteles → un solo 409 con ambos", async () => {
      mockTourTx([], current, [staffRows, rooms, hotels]);
      const res = await patch({ staffCapacity: 1 });
      assert.equal(res.statusCode, 409);
      assert.deepEqual(
        res
          .json()
          .hotels.map((h: { hotelName: string; requiredCount: number }) => [
            h.hotelName,
            h.requiredCount,
          ]),
        [
          ["Hotel Real", 2],
          ["Hotel Mar", 1],
        ],
      );
    });

    it("exceso en asientos y hoteles a la vez → seats y hotels en el mismo 409", async () => {
      mockTourTx(["1", "2"], current, [staffRows, rooms, hotels]);
      const res = await patch({ staffCapacity: 1 });
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json().seats, {
        assignedCount: 2,
        requiredCount: 1,
        releasableSeatLabels: ["1", "2"],
      });
      assert.equal(res.json().hotels.length, 2);
      assert.match(res.json().error, /croquis.*hotel "Hotel Real"/);
    });

    it("libera asientos y camas en un solo PATCH → 200, ambos borrados y tour actualizado", async () => {
      // 1) release: staff del tour; 2) exceso tras liberar: solo queda 1 por hotel.
      const remaining = [staffRows[2]!, staffRows[4]!];
      const { deletes, updates } = mockTourTx(["1", "2"], current, [withIds, remaining]);
      const res = await patch({
        staffCapacity: 1,
        releaseStaffSeats: ["2"],
        releaseStaffLodgingSlots: [
          { roomId: ROOM_2, slotIndex: 2 },
          { roomId: ROOM_1, slotIndex: 2 },
          { roomId: ROOM_3, slotIndex: 3 },
        ],
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(deletes.length, 2); // bloqueo + camas
      assert.deepEqual(deletes[1], ["row-0", "row-1", "row-3", AGENCY_A]);
      assert.equal(updates[0]?.staffCapacity, 1);
      assert.equal("releaseStaffLodgingSlots" in (updates[0] ?? {}), false);
    });

    it("si se liberan menos camas de las necesarias, el 409 refleja solo las restantes", async () => {
      const remaining = [staffRows[1]!, staffRows[2]!, staffRows[4]!];
      mockTourTx([], current, [withIds, remaining, rooms, hotels]);
      const res = await patch({
        staffCapacity: 1,
        releaseStaffLodgingSlots: [{ roomId: ROOM_2, slotIndex: 2 }],
      });
      assert.equal(res.statusCode, 409);
      const [hotel, ...others] = res.json().hotels;
      assert.equal(others.length, 0);
      assert.equal(hotel.hotelName, "Hotel Real");
      assert.equal(hotel.assignedCount, 2);
      assert.equal(hotel.requiredCount, 1);
    });

    it("cama de un pasajero, vacía o de otro tour → 404 sin borrar ni actualizar", async () => {
      // `staffRows` solo trae lugares de staff del tour: lo demás no aparece en la consulta.
      const { deletes, updates } = mockTourTx([], current, [withIds]);
      const res = await patch({
        staffCapacity: 1,
        releaseStaffLodgingSlots: [
          { roomId: ROOM_2, slotIndex: 2 },
          { roomId: ROOM_2, slotIndex: 1 },
        ],
      });
      assert.equal(res.statusCode, 404);
      assert.match(res.json().error, /no es un lugar de staff de este tour/);
      assert.equal(deletes.length, 0);
      assert.equal(updates.length, 0);
    });

    it("pares repetidos o roomId inválido → 400", async () => {
      mockTourTx([]);
      const dup = { roomId: ROOM_1, slotIndex: 1 };
      assert.equal(
        (await patch({ staffCapacity: 1, releaseStaffLodgingSlots: [dup, dup] })).statusCode,
        400,
      );
      assert.equal(
        (
          await patch({
            staffCapacity: 1,
            releaseStaffLodgingSlots: [{ roomId: "x", slotIndex: 1 }],
          })
        ).statusCode,
        400,
      );
    });

    it("con el cupo igual y sin liberar, no consulta el hospedaje", async () => {
      const { tx } = mockTourTx([], current, [staffRows, rooms, hotels]);
      const res = await patch({ staffCapacity: 3, title: "Nuevo título" });
      assert.equal(res.statusCode, 200);
      assert.equal(tx.select.mock.callCount(), 1);
    });
  });
});
