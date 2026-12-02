import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { TourService } from "../src/modules/tours/tours.service.js";
import { LodgingService } from "../src/modules/lodging/lodging.service.js";
import { BookingStatusService } from "../src/modules/bookings/booking-status.service.js";
import {
  AGENCY_A,
  USER_A,
  chain,
  createTestApp,
  seatCell,
  sessionCookie,
  toLayout,
  type TestApp,
} from "./helpers.js";

// Decisiones del PM (2026-11-12): candado físico del vehículo, staff en el croquis y blindaje
// financiero del tour (borrado, moneda/precio congelados, anticipo que resincroniza estados).

const TOUR_ID = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const VEHICLE_ID = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2";
const BOOKING_ID = "f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3";

/** Devuelve, en orden, el resultado de cada `tx.select(...)`; después del último, `[]`. */
function selectSequence(...results: unknown[]) {
  let call = 0;
  return mock.fn(() => chain(results[call++] ?? []));
}

/** `update().set(payload).where().returning()`: guarda cada payload y resuelve `returning`. */
function updateSpy(returning: unknown[] = [{ id: TOUR_ID }]) {
  const payloads: Record<string, unknown>[] = [];
  const update = mock.fn(() => ({
    set: (payload: Record<string, unknown>) => {
      payloads.push(payload);
      return chain(returning);
    },
  }));
  return { update, payloads };
}

function mockTransaction(tx: Record<string, unknown>) {
  mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
}

describe("Ciclo de vida del tour", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const cookies = () => sessionCookie(app, AGENCY_A, USER_A);

  describe("DELETE /api/tours/:id — no se borra un tour con reservas o dinero", () => {
    it("con reservas activas → 409 y no borra", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence(
          [{ id: TOUR_ID, currency: "MXN" }],
          [{ activeBookings: 2, totalPaid: "0" }],
        ),
        update,
      });

      const res = await app.inject({
        method: "DELETE",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /2 reserva\(s\) activa\(s\)/);
      assert.equal(update.mock.callCount(), 0);
    });

    it("sin reservas activas pero con dinero abonado → 409 y no borra", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence(
          [{ id: TOUR_ID, currency: "MXN" }],
          [{ activeBookings: 0, totalPaid: "500.00" }],
        ),
        update,
      });

      const res = await app.inject({
        method: "DELETE",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /Reembolsa los abonos/);
      assert.equal(update.mock.callCount(), 0);
    });

    it("sin reservas activas ni dinero → 200 (borrado lógico)", async () => {
      const { update, payloads } = updateSpy([{ id: TOUR_ID }]);
      mockTransaction({
        select: selectSequence(
          [{ id: TOUR_ID, currency: "MXN" }],
          [{ activeBookings: 0, totalPaid: "0" }],
        ),
        update,
      });

      const res = await app.inject({
        method: "DELETE",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
      });

      assert.equal(res.statusCode, 200);
      assert.ok(payloads[0]?.deletedAt);
      assert.equal(payloads[0]?.updatedByUserId, USER_A); // quién lo dio de baja
    });

    it("tour inexistente o de otra agencia → 404", async () => {
      mockTransaction({ select: selectSequence([]) });

      const res = await app.inject({
        method: "DELETE",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
      });

      assert.equal(res.statusCode, 404);
    });
  });

  describe("PATCH /api/tours/:id — moneda y precio congelados, anticipo resincroniza", () => {
    const current = {
      maxCapacity: 20,
      staffCapacity: 0,
      price: 1000,
      currency: "MXN",
      depositPerPerson: 500,
      brochureUrl: null,
      // Al menos un método de cobro guardado (OBS-038).
      acceptsBankTransfer: false,
      acceptsCreditCard: false,
      acceptsCash: true,
    };

    it("cambiar la moneda con pagos registrados → 409 y no actualiza", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current], [{ id: "payment-1" }]), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { currency: "USD" },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /ya tiene pagos registrados/);
      assert.equal(update.mock.callCount(), 0);
    });

    it("cambiar el precio con pagos registrados → 409", async () => {
      mockTransaction({ select: selectSequence([current], [{ id: "payment-1" }]) });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { price: 1200 },
      });

      assert.equal(res.statusCode, 409);
    });

    it("reenviar la misma moneda y precio (formulario completo) → 200 sin consultar pagos", async () => {
      const select = selectSequence([current]);
      const { update } = updateSpy();
      mockTransaction({ select, update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { currency: "MXN", price: 1000, title: "Nuevo título del tour" },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(select.mock.callCount(), 1); // solo la lectura del tour
    });

    it("cambiar el precio sin pagos → 200", async () => {
      const { update, payloads } = updateSpy();
      mockTransaction({ select: selectSequence([current], []), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { price: 1200 },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 1);
      assert.equal(payloads[0]?.updatedByUserId, USER_A); // auditoría: último editor
    });

    // Decisión del PM (2026-11-14): la capacidad vendible no puede quedar bajo los ocupados.
    /** Reservas activas del tour: 12 lugares ocupados (8 por token + 4 por total / precio). */
    const occupiedTx = () => ({
      bookings: {
        findMany: mock.fn(async () => [
          { totalPrice: 8000, magicToken: { numberPassengers: 8 } },
          { totalPrice: 4000, magicToken: null },
        ]),
      },
    });

    it("reducir la capacidad total por debajo de los ocupados → 409 y no actualiza", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update, query: occupiedTx() });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 11 },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /11 lugares a la venta: el tour ya tiene 12 lugares ocupados/);
      assert.equal(update.mock.callCount(), 0);
    });

    it("subir los lugares de staff hasta dejar la vendible bajo los ocupados → 409", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update, query: occupiedTx() });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { staffCapacity: 9 }, // 20 − 9 = 11 < 12
      });

      assert.equal(res.statusCode, 409);
      assert.equal(update.mock.callCount(), 0);
    });

    it("bajar staffCapacity por debajo de los lugares de staff de un hotel → 409 STAFF_LODGING_EXCEED_CAPACITY", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([{ ...current, staffCapacity: 3 }]),
        update,
        query: occupiedTx(),
      });
      const maxStaff = mock.method(LodgingService, "getMaxStaffSlotsPerHotel", async () => ({
        hotelName: "Hotel Real",
        count: 3,
      }));

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { staffCapacity: 2 },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "STAFF_LODGING_EXCEED_CAPACITY");
      assert.match(res.json().error, /Hotel Real.*3 lugares de staff/);
      assert.equal(update.mock.callCount(), 0);
      assert.equal(maxStaff.mock.callCount(), 1);
    });

    it("bajar staffCapacity con lugares de staff que sí caben → 200", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([{ ...current, staffCapacity: 3 }]),
        update,
        query: occupiedTx(),
      });
      mock.method(LodgingService, "getMaxStaffSlotsPerHotel", async () => ({
        hotelName: "Hotel Real",
        count: 2,
      }));

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { staffCapacity: 2 },
      });

      assert.equal(res.statusCode, 200);
    });

    it("capacidad vendible igual a los ocupados → 200", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update, query: occupiedTx() });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 14, staffCapacity: 2 }, // 12 vendibles = 12 ocupados
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 1);
    });

    // Tope de la unidad asignada (2026-11-29).
    const vehicleCurrent = { ...current, vehicleId: VEHICLE_ID };
    const withVehicle = (seatCount: number) => ({
      ...occupiedTx(),
      vehicles: {
        findFirst: mock.fn(async () => ({
          layoutMap: [Array.from({ length: seatCount }, (_, i) => seatCell(i + 1))],
        })),
      },
    });

    it("subir la capacidad total por encima de los asientos de la unidad → 409 con código", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([vehicleCurrent]),
        update,
        query: withVehicle(14),
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 16 },
      });

      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), {
        error:
          "La unidad asignada tiene 14 asientos: la capacidad total no puede ser mayor a 14. Cambia de unidad o reduce la capacidad.",
        code: "MAX_CAPACITY_EXCEEDS_VEHICLE",
        passengerSeats: 14,
        requestedMaxCapacity: 16,
      });
      assert.equal(update.mock.callCount(), 0);
    });

    it("reenviar la misma capacidad en un tour que ya excede su unidad → 200", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([vehicleCurrent]),
        update,
        query: withVehicle(14), // maxCapacity guardado: 20 > 14
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 20, title: "Nuevo título del tour" },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(update.mock.callCount(), 1);
    });

    it("bajar la capacidad total con unidad asignada → 200", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([vehicleCurrent]),
        update,
        query: withVehicle(14),
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 14 },
      });

      assert.equal(res.statusCode, 200);
    });

    it("sin vehículo asignado no hay tope para la capacidad total", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update, query: occupiedTx() });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { maxCapacity: 100 },
      });

      assert.equal(res.statusCode, 200);
    });

    it("subir el staff sin que alcancen los asientos de la unidad → 409 VEHICLE_CAPACITY_INSUFFICIENT", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([vehicleCurrent]),
        update,
        query: withVehicle(14), // 12 ocupados + 3 staff = 15 > 14
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { staffCapacity: 3 },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "VEHICLE_CAPACITY_INSUFFICIENT");
      assert.equal(res.json().requiredSeats, 15);
      assert.equal(res.json().occupiedSeats, 12);
      assert.equal(res.json().staffCapacity, 3);
      assert.equal(update.mock.callCount(), 0);
    });

    it("subir el staff cuando la unidad alcanza → 200", async () => {
      const { update } = updateSpy();
      mockTransaction({
        select: selectSequence([vehicleCurrent]),
        update,
        query: withVehicle(15),
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { staffCapacity: 3 },
      });

      assert.equal(res.statusCode, 200);
    });

    it("un PATCH parcial solo escribe los campos enviados (sin defaults)", async () => {
      const { update, payloads } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { title: "Nuevo título del tour" },
      });

      assert.equal(res.statusCode, 200);
      // Además del campo enviado, solo la auditoría: fecha y operador del último cambio.
      assert.deepEqual(Object.keys(payloads[0]!).sort(), ["title", "updatedAt", "updatedByUserId"]);
    });

    // OBS-038 (2026-11-17): al menos un método de cobro, combinando lo enviado con lo guardado.
    it("PATCH que apaga el único método de cobro → 400 sin escribir", async () => {
      const { update } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { acceptsCash: false },
      });

      assert.equal(res.statusCode, 400);
      assert.equal(
        res.json().error,
        "Debes habilitar al menos un método de cobro para tus viajeros",
      );
      assert.equal(update.mock.callCount(), 0);
    });

    it("PATCH que cambia efectivo por transferencia → 200 (aunque la agencia aún no tenga CLABE)", async () => {
      const { update, payloads } = updateSpy();
      mockTransaction({ select: selectSequence([current]), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { acceptsCash: false, acceptsBankTransfer: true },
      });

      assert.equal(res.statusCode, 200, res.body);
      assert.equal(payloads[0]?.acceptsBankTransfer, true);
    });

    it("el tour ya no tiene políticas propias: un `policies` enviado se ignora", async () => {
      // Decisión del PM (MVP): solo existen las políticas generales de la agencia; lo particular
      // de cada tour va en las Instrucciones Post-Pago.
      const { update, payloads } = updateSpy();
      mockTransaction({ select: selectSequence([current], [current]), update });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { policies: "Llevar identificación.", postPaymentInstructions: "  Botas.  " },
      });

      assert.equal(res.statusCode, 200);
      assert.equal("policies" in payloads[0]!, false);
      assert.equal(payloads[0]!.postPaymentInstructions, "Botas.");
    });

    it("cambiar el anticipo recalcula el estado de cada reserva activa", async () => {
      const syncStatus = mock.method(BookingStatusService, "syncStatus", (async () => {}) as never);
      mockTransaction({
        select: selectSequence([current], [{ id: "b-1" }, { id: "b-2" }]),
        update: updateSpy().update,
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { depositPerPerson: 800 },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(syncStatus.mock.callCount(), 2);
    });

    it("sin cambio de anticipo no se recalculan estados", async () => {
      const syncStatus = mock.method(BookingStatusService, "syncStatus", (async () => {}) as never);
      mockTransaction({ select: selectSequence([current]), update: updateSpy().update });

      await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}`,
        cookies: cookies(),
        payload: { depositPerPerson: 500 },
      });

      assert.equal(syncStatus.mock.callCount(), 0);
    });
  });

  describe("GET /api/tours/:id — unidad asignada", () => {
    const tourRowWith = (vehicleId: string | null) => ({
      id: TOUR_ID,
      agencyId: AGENCY_A,
      vehicleId,
      departureDateTime: "2099-12-15",
      returnDate: null,
      cancelledAt: null,
    });
    const get = () =>
      app.inject({ method: "GET", url: `/api/tours/${TOUR_ID}`, cookies: cookies() });

    it("trae vehicle { id, name, passengerSeats } sin el croquis", async () => {
      mock.method(TourService, "hasRegisteredPayments", (async () => false) as never);
      mock.method(db.query.tours, "findFirst", (async () => tourRowWith(VEHICLE_ID)) as never);
      mock.method(db.query.vehicles, "findFirst", (async () => ({
        id: VEHICLE_ID,
        name: "Sprinter 14",
        layoutMap: toLayout([
          ["01", "02", "AISLE", "03"],
          [{ type: "DRIVER" }, "04", "AISLE", "05"],
        ]),
      })) as never);

      const res = await get();

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().data?.vehicle ?? res.json().vehicle, {
        id: VEHICLE_ID,
        name: "Sprinter 14",
        passengerSeats: 5,
      });
    });

    it("sin unidad asignada → vehicle null", async () => {
      mock.method(TourService, "hasRegisteredPayments", (async () => false) as never);
      mock.method(db.query.tours, "findFirst", (async () => tourRowWith(null)) as never);

      const res = await get();

      assert.equal(res.statusCode, 200);
      assert.equal((res.json().data ?? res.json()).vehicle, null);
    });
  });

  describe("PATCH /api/tours/:id/vehicle — candado físico", () => {
    const tourRow = {
      id: TOUR_ID,
      price: 1000,
      depositPerPerson: 500,
      maxCapacity: 20,
      staffCapacity: 0,
    };
    // Grupo de 3 con anticipo cubierto (3 × $500 = $1,500).
    const paidGroupOf3 = {
      totalPrice: 3000,
      amountPaid: 1500,
      magicToken: { numberPassengers: 3 },
    };
    /** Grupos de `n` lugares sin ningún pago (ocupan cupo igual). */
    const unpaidGroup = (n: number) => ({
      totalPrice: 1000 * n,
      amountPaid: 0,
      magicToken: { numberPassengers: n },
    });

    function vehicleTx(
      layoutMap: (string | null | object)[][],
      released: unknown[] = [],
      tour: Record<string, unknown> = tourRow,
      groups: unknown[] = [paidGroupOf3],
    ) {
      let updates = 0;
      const sets: Record<string, unknown>[] = [];
      const update = mock.fn(() => ({
        set: (payload: Record<string, unknown>) => {
          sets.push(payload);
          return chain(
            updates++ === 0 ? [{ id: TOUR_ID, vehicleId: VEHICLE_ID, ...payload }] : released,
          );
        },
      }));
      const del = mock.fn(() => chain([{ seatLabel: "30" }]));
      mockTransaction({
        query: {
          vehicles: { findFirst: async () => ({ layoutMap: toLayout(layoutMap) }) },
          bookings: { findMany: async () => groups },
        },
        select: () => chain([tour]),
        update,
        delete: del,
      });
      return { update, del, sets };
    }

    const assign = () =>
      app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}/vehicle`,
        cookies: cookies(),
        payload: { vehicleId: VEHICLE_ID },
      });
    /** Croquis lineal de `n` asientos de pasajero. */
    const seats = (n: number) => [
      Array.from({ length: n }, (_, i) => seatCell(String(i + 1).padStart(2, "0"))),
    ];

    it("unidad más chica que los lugares ocupados → 409 sin escribir", async () => {
      const { update, del } = vehicleTx([["01", "AISLE", "02"]]); // 2 asientos < 3 ocupados

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}/vehicle`,
        cookies: cookies(),
        payload: { vehicleId: VEHICLE_ID },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.json().code, "VEHICLE_CAPACITY_INSUFFICIENT");
      assert.equal(update.mock.callCount(), 0);
      assert.equal(del.mock.callCount(), 0);
    });

    it("tour 20/1 con 19 ocupados sin anticipo → Sprinter 14 da 409 con todos los números", async () => {
      const { update, del } = vehicleTx(
        seats(14),
        [],
        { ...tourRow, maxCapacity: 20, staffCapacity: 1 },
        [unpaidGroup(19)],
      );

      const res = await assign();

      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), {
        error:
          "La unidad tiene 14 asientos y el tour necesita 20: 19 lugares ocupados + 1 lugar de staff. Elige una unidad más grande, libera lugares o reduce los lugares de staff.",
        code: "VEHICLE_CAPACITY_INSUFFICIENT",
        passengerSeats: 14,
        occupiedSeats: 19,
        staffCapacity: 1,
        requiredSeats: 20,
      });
      assert.equal(update.mock.callCount(), 0);
      assert.equal(del.mock.callCount(), 0);
    });

    it("asientos que no superan al staff → 409 sin ningún lugar a la venta", async () => {
      const { update } = vehicleTx(seats(2), [], { ...tourRow, staffCapacity: 2 }, []);

      const res = await assign();

      assert.equal(res.statusCode, 409);
      assert.equal(
        res.json().error,
        "La unidad tiene 2 asientos y el tour reserva 2 lugares de staff: no quedaría ningún lugar a la venta. Reduce los lugares de staff o elige una unidad más grande.",
      );
      assert.equal(res.json().requiredSeats, 3); // staff + al menos 1 a la venta
      assert.equal(update.mock.callCount(), 0);
    });

    it("mensajes con singular y plural (asiento, lugar de staff, lugares ocupados)", async () => {
      vehicleTx(seats(1), [], { ...tourRow, staffCapacity: 1 }, [unpaidGroup(1)]);

      const res = await assign();

      assert.equal(res.statusCode, 409);
      assert.match(
        res.json().error,
        /^La unidad tiene 1 asiento y el tour reserva 1 lugar de staff/,
      );

      vehicleTx(seats(2), [], { ...tourRow, staffCapacity: 1 }, [unpaidGroup(2)]);
      const second = await assign();
      assert.equal(second.statusCode, 409);
      assert.match(
        second.json().error,
        /^La unidad tiene 2 asientos y el tour necesita 3: 2 lugares ocupados \+ 1 lugar de staff\./,
      );
    });

    it("unidad que alcanza justo → 200", async () => {
      vehicleTx(seats(8), [], { ...tourRow, staffCapacity: 1 }, [unpaidGroup(7)]);

      const res = await assign();

      assert.equal(res.statusCode, 200);
    });

    it("unidad más chica que maxCapacity → baja maxCapacity y reporta capacityAdjustment", async () => {
      const { sets } = vehicleTx(seats(14), [], { ...tourRow, staffCapacity: 1 }, [unpaidGroup(5)]);

      const res = await assign();

      assert.equal(res.statusCode, 200);
      assert.equal(sets[0]?.maxCapacity, 14);
      assert.equal(res.json().data.maxCapacity, 14);
      assert.deepEqual(res.json().data.capacityAdjustment, {
        previousMaxCapacity: 20,
        newMaxCapacity: 14,
      });
    });

    it("unidad más grande que maxCapacity → maxCapacity intacto y capacityAdjustment null", async () => {
      const { sets } = vehicleTx(seats(30));

      const res = await assign();

      assert.equal(res.statusCode, 200);
      assert.equal("maxCapacity" in (sets[0] ?? {}), false);
      assert.equal(res.json().data.capacityAdjustment, null);
    });

    it("unidad con exactamente maxCapacity asientos → sin ajuste", async () => {
      const { sets } = vehicleTx(seats(20));

      const res = await assign();

      assert.equal(res.statusCode, 200);
      assert.equal("maxCapacity" in (sets[0] ?? {}), false);
      assert.equal(res.json().data.capacityAdjustment, null);
    });

    it("los bloqueos de staff sin etiqueta en el nuevo croquis se liberan y staffCapacity se conserva", async () => {
      const { sets, del } = vehicleTx(seats(10), [], { ...tourRow, staffCapacity: 1 }, [
        unpaidGroup(2),
      ]);

      const res = await assign();

      assert.equal(res.statusCode, 200);
      assert.equal(del.mock.callCount(), 1);
      assert.equal(res.json().data.releasedSeats.blocked, 1);
      assert.equal("staffCapacity" in (sets[0] ?? {}), false);
    });

    it("vehículo suficiente → 200 y reporta los asientos liberados (solo pasajeros activos)", async () => {
      vehicleTx(
        [
          ["01", "02", "AISLE", "03"],
          [null, "04", "AISLE", "05"],
        ],
        [
          { seatLabel: "A1", status: "ACTIVE" },
          { seatLabel: "09", status: "CANCELLED" },
        ],
      );

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}/vehicle`,
        cookies: cookies(),
        // `resetOrphans` ya no existe: si un cliente viejo lo manda, se ignora.
        payload: { vehicleId: VEHICLE_ID, resetOrphans: false },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().data.releasedSeats, { passengers: 1, blocked: 1 });
    });

    // Solo se cambia de unidad mientras el tour es PRÓXIMO (petición del usuario, 2026-11-17).
    const shiftDays = (days: number) => {
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const bigLayout = [
      ["01", "02", "AISLE", "03"],
      [null, "04", "AISLE", "05"],
    ];

    for (const [label, overrides, message] of [
      [
        "EN CURSO",
        { departureDateTime: shiftDays(-1), returnDate: shiftDays(1) },
        /ya está en curso/,
      ],
      ["FINALIZADO", { departureDateTime: shiftDays(-10), returnDate: shiftDays(-8) }, /finalizó/],
      [
        "CANCELADO",
        { departureDateTime: shiftDays(5), cancelledAt: "2026-11-14T10:00:00.000Z" },
        /cancelado/,
      ],
    ] as const) {
      it(`tour ${label} con unidad → 409 al cambiarla, sin escribir`, async () => {
        const { update, del } = vehicleTx(bigLayout, [], {
          ...tourRow,
          vehicleId: "otra-unidad",
          ...overrides,
        });

        const res = await app.inject({
          method: "PATCH",
          url: `/api/tours/${TOUR_ID}/vehicle`,
          cookies: cookies(),
          payload: { vehicleId: VEHICLE_ID },
        });

        assert.equal(res.statusCode, 409);
        assert.match(res.json().error, message);
        assert.equal(update.mock.callCount(), 0);
        assert.equal(del.mock.callCount(), 0);
      });
    }

    it("tour EN CURSO sin unidad todavía → sí se puede asignar la primera", async () => {
      vehicleTx(bigLayout, [], {
        ...tourRow,
        vehicleId: null,
        departureDateTime: shiftDays(0),
        returnDate: shiftDays(1),
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/tours/${TOUR_ID}/vehicle`,
        cookies: cookies(),
        payload: { vehicleId: VEHICLE_ID },
      });

      assert.equal(res.statusCode, 200);
    });

    // Modo Auditoría (OBS-004): en FINALIZADO o CANCELADO tampoco se asigna la primera unidad.
    for (const [label, overrides] of [
      ["FINALIZADO", { departureDateTime: shiftDays(-10), returnDate: shiftDays(-8) }],
      ["CANCELADO", { departureDateTime: shiftDays(5), cancelledAt: "2026-11-14T10:00:00.000Z" }],
    ] as const) {
      it(`tour ${label} sin unidad → 409 al asignar la primera, sin escribir`, async () => {
        const { update, del } = vehicleTx(bigLayout, [], {
          ...tourRow,
          vehicleId: null,
          ...overrides,
        });

        const res = await app.inject({
          method: "PATCH",
          url: `/api/tours/${TOUR_ID}/vehicle`,
          cookies: cookies(),
          payload: { vehicleId: VEHICLE_ID },
        });

        assert.equal(res.statusCode, 409);
        assert.match(res.json().error, /solo consulta/);
        assert.equal(update.mock.callCount(), 0);
        assert.equal(del.mock.callCount(), 0);
      });
    }
  });

  describe("PATCH /api/seats/:tourId/seats/:label BLOCKED — tope de staff", () => {
    function seatTx(staffCapacity: number, otherBlocks: number) {
      const insert = mock.fn(() => chain(undefined));
      mockTransaction({
        query: {
          tours: {
            findFirst: async () => ({
              id: TOUR_ID,
              price: 1000,
              depositPerPerson: 0,
              staffCapacity,
            }),
          },
        },
        // 1) candado del tour (FOR UPDATE), 2) bloqueos de staff en otras etiquetas,
        // 3) reservas del tour.
        select: selectSequence(
          [{ id: TOUR_ID, staffCapacity }],
          Array.from({ length: otherBlocks }, (_, index) => ({ seatLabel: `S${index}` })),
          [{ id: BOOKING_ID }],
        ),
        update: () => chain([]),
        delete: () => chain(undefined),
        insert,
      });
      return { insert };
    }

    const block = () =>
      app.inject({
        method: "PATCH",
        url: `/api/seats/${TOUR_ID}/seats/01`,
        cookies: cookies(),
        payload: { status: "BLOCKED" },
      });

    it("con los lugares de staff ya bloqueados → 409 sin insertar", async () => {
      const { insert } = seatTx(1, 1);
      const res = await block();
      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /Ya están ocupados los 1 lugar/);
      assert.equal(insert.mock.callCount(), 0);
    });

    it("tour sin lugares de staff → 409", async () => {
      seatTx(0, 0);
      const res = await block();
      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /no tiene lugares de staff/);
    });

    it("con cupo de staff disponible → 200 e inserta el bloqueo", async () => {
      const { insert } = seatTx(2, 1);
      const res = await block();
      assert.equal(res.statusCode, 200);
      assert.equal(insert.mock.callCount(), 1);
    });
  });

  describe("PATCH /api/bookings/:id/cancel-full — libera asientos", () => {
    it("los pasajeros cancelados quedan sin seatLabel", async () => {
      const { update, payloads } = updateSpy([]);
      mockTransaction({
        query: {
          bookings: {
            findFirst: async () => ({
              id: BOOKING_ID,
              status: "CONFIRMED",
              totalPrice: 2000,
              unitPrice: 1000,
              amountPaid: 1000,
              paymentStatus: "PARTIAL",
              tour: {
                currency: "MXN",
                departureDateTime: "2099-12-20",
                returnDate: null,
                cancelledAt: null,
                price: 1000,
                depositPerPerson: 0,
              },
              magicToken: { numberPassengers: 2 },
            }),
          },
          bookingCharges: { findMany: async () => [] },
          payments: {
            findMany: async () => [{ id: "p1", type: "PAYMENT", amount: 1000 }],
          },
        },
        // Candado de la reserva (lockBookingForUpdate).
        select: () => chain([{ id: BOOKING_ID }]),
        delete: () => chain([]),
        insert: () => ({
          values: (values: Record<string, unknown>) => ({
            returning: async () => [{ id: "charge-1", ...values }],
          }),
        }),
        update,
      });

      const res = await app.inject({
        method: "PATCH",
        url: `/api/bookings/${BOOKING_ID}/cancel-full`,
        cookies: cookies(),
        // Cancelación total: retención + devolución = lo abonado (libro contable).
        payload: { resolutionType: "RETAIN_PENALTY", retentionAmount: 1000 },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(payloads[0]?.status, "CANCELLED");
      assert.equal(payloads[0]?.seatLabel, null);
      // Auditoría: quién y cuándo canceló la reserva.
      const cancelled = payloads.find((p) => p.status === "CANCELLED" && "cancelledAt" in p);
      assert.equal(cancelled?.cancelledByUserId, USER_A);
      assert.equal(typeof cancelled?.cancelledAt, "string");
    });
  });
});
