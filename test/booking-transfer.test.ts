import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { db } from "../src/db/index.js";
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

// Transferencia de lugar: re-vincula el lugar a otro viajero; el titular hereda el saldo y,
// si cambia el WhatsApp, se regenera el Magic Link.
const BOOKING_ID = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const TOUR_ID = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2";
const TITULAR_ID = "f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3";
const COMPANION_ID = "f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f4";

const booking = {
  id: BOOKING_ID,
  agencyId: AGENCY_A,
  tourId: TOUR_ID,
  travelerId: TITULAR_ID,
  status: "PENDING",
  paymentStatus: "PARTIAL",
  totalPrice: 4000,
  amountPaid: 1500,
  updatedAt: "2026-11-01T00:00:00.000Z",
  deletedAt: null,
  magicToken: { token: "tokenoriginal" },
};

const titularSlot = {
  id: "bp-titular",
  bookingId: BOOKING_ID,
  travelerId: TITULAR_ID,
  isTitular: true,
  status: "ACTIVE",
  boardingPoint: "Xalapa (06:00)",
  seatLabel: "3A",
  traveler: { id: TITULAR_ID, whatsappPhone: "+522281111111" },
};

const companionSlot = {
  id: "bp-companion",
  bookingId: BOOKING_ID,
  travelerId: COMPANION_ID,
  isTitular: false,
  status: "ACTIVE",
  boardingPoint: "Coatepec (06:30)",
  seatLabel: "3B",
  traveler: { id: COMPANION_ID, whatsappPhone: null },
};

interface FakeOptions {
  slot: typeof titularSlot | typeof companionSlot;
  existingTraveler?: {
    id: string;
    fullName?: string | null;
    email?: string | null;
    whatsappCountry?: string | null;
    birthDate?: string | null;
  };
  alreadyInTour?: unknown;
  // Tour de la reserva (columnas que lee la transferencia); sin él, la reserva no trae `tour`.
  tour?: { boardingPoints: { id: string; location: string; time: string }[] };
}

function fakeTransaction(opts: FakeOptions) {
  const updates: { table: string; set: Record<string, unknown> }[] = [];
  const inserts: { table: string; values: Record<string, unknown> }[] = [];
  const calls: string[] = [];
  // La transferencia conserva la cama de hospedaje (RB-RES-007): nunca debe borrar asignaciones.
  const deletes: string[] = [];

  const tx = {
    delete: (table: Table) => {
      deletes.push(getTableName(table));
      return chain([]);
    },
    // Candado de la reserva (`lockBookingForUpdate`): la reserva existe; la pertenencia la confirma
    // después la lectura filtrada por agencia.
    select: () => {
      calls.push("lock");
      return chain([{ id: BOOKING_ID }]);
    },
    insert: (table: Table) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table: getTableName(table), values });
        return { returning: async () => [{ id: "traveler-new" }] };
      },
    }),
    update: (table: Table) => ({
      set: (set: Record<string, unknown>) => {
        updates.push({ table: getTableName(table), set });
        return chain(undefined);
      },
    }),
    query: {
      bookings: {
        findFirst: async ({ where }: { where?: SQL }) => {
          calls.push("read-booking");
          // La primera lectura filtra por agencia; la relectura final solo por id.
          try {
            const row = opts.tour ? { ...booking, tour: opts.tour } : booking;
            return rowMatches(where, row) ? row : undefined;
          } catch {
            return booking;
          }
        },
      },
      travelers: { findFirst: async () => opts.existingTraveler },
      bookingPassengers: {
        findFirst: async (args: { with?: unknown; where?: SQL }) => {
          if (args.with) return opts.slot; // lugar a transferir
          try {
            // Búsqueda del titular para heredar el punto de abordaje (solo eq).
            return rowMatches(args.where, titularSlot) ? titularSlot : undefined;
          } catch {
            return opts.alreadyInTour; // anti-duplicado (usa inArray)
          }
        },
      },
    },
  };

  mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
  return { updates, inserts, calls, deletes };
}

describe("PATCH /api/bookings/:bookingId/transfer", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const transfer = (payload: Record<string, unknown>, agencyId = AGENCY_A, userId = USER_A) =>
    app.inject({
      method: "PATCH",
      url: `/api/bookings/${BOOKING_ID}/transfer`,
      cookies: sessionCookie(app, agencyId, userId),
      payload,
    });

  const titularPayload = {
    passengerId: TITULAR_ID,
    role: "TITULAR",
    fullName: "Nuevo Titular",
    whatsapp: "+522289999999",
    email: "nuevo@correo.mx",
    isMinor: false,
  };

  it("titular con WhatsApp nuevo: crea viajero sin datos heredados, cambia dueño y regenera el token", async () => {
    const { updates, inserts, deletes } = fakeTransaction({ slot: titularSlot });

    const res = await transfer(titularPayload);

    assert.equal(res.statusCode, 200);
    const data = res.json().data;
    assert.equal(data.tokenRegenerated, true);
    assert.equal(data.amountPaid, 1500); // el saldo se hereda, no se toca

    const traveler = inserts.find((i) => i.table === "travelers")!.values;
    // Sin notas médicas desde el 2026-11-22 (dato sensible, LFPDPPP): ni se capturan ni se heredan.
    assert.ok(!("medicalNotes" in traveler));
    assert.equal(traveler.agencyId, AGENCY_A);

    // El viajero original no se modifica.
    assert.ok(!updates.some((u) => u.table === "travelers"));
    const slotUpdate = updates.find((u) => u.table === "booking_passengers")!.set;
    assert.equal(slotUpdate.travelerId, "traveler-new");
    assert.equal(slotUpdate.boardingPoint, "Xalapa (06:00)");
    assert.ok(!("seatLabel" in slotUpdate)); // el asiento se conserva
    // Auditoría: viajero anterior, operador y fecha de la transferencia; la cama se conserva.
    assert.equal(slotUpdate.previousTravelerId, TITULAR_ID);
    assert.equal(slotUpdate.transferredByUserId, USER_A);
    assert.equal(typeof slotUpdate.transferredAt, "string");
    assert.deepEqual(deletes, []);
    assert.equal(updates.find((u) => u.table === "bookings")!.set.travelerId, "traveler-new");
    const token = updates.find((u) => u.table === "magic_tokens")!.set.token as string;
    assert.match(token, /^[0-9a-f]{32}$/);
    assert.ok(!updates.some((u) => u.table === "payments"));
    // Libro contable, caso 7: la transferencia no crea cargos ni movimientos ni toca el total.
    assert.ok(!inserts.some((i) => i.table === "booking_charges" || i.table === "payments"));
    assert.ok(!updates.some((u) => "totalPrice" in u.set || "amountPaid" in u.set));
    assert.equal(data.totalPrice, 4000);
  });

  it("titular con el mismo WhatsApp: corrige datos sin regenerar el token", async () => {
    const { updates } = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: TITULAR_ID },
    });

    const res = await transfer({ ...titularPayload, whatsapp: "+522281111111" });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.tokenRegenerated, false);
    assert.ok(!updates.some((u) => u.table === "magic_tokens"));
    assert.ok(!updates.some((u) => u.table === "bookings"));
    // Corregir datos del mismo viajero no es una transferencia: sin constancia.
    const correction = updates.find((u) => u.table === "booking_passengers")!.set;
    assert.ok(!("transferredAt" in correction) && !("previousTravelerId" in correction));
    // Sin acordeón, el contacto de emergencia del mismo viajero no se toca.
    assert.ok(!("emergencyContactName" in updates.find((u) => u.table === "travelers")!.set));
  });

  it("titular con el mismo número en E.164: no regenera y no reescribe el teléfono", async () => {
    const { updates } = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: TITULAR_ID },
    });

    const res = await transfer({
      ...titularPayload,
      whatsapp: "+522281111111",
      whatsappCountry: "MX",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.tokenRegenerated, false);
    const travelerSet = updates.find((u) => u.table === "travelers")!.set;
    assert.ok(!("whatsappPhone" in travelerSet));
    assert.ok(!("whatsappCountry" in travelerSet));
  });

  it("acompañante menor sin WhatsApp: viajero nuevo CHILD, hereda el abordaje del titular, sin token", async () => {
    const { updates, inserts, deletes } = fakeTransaction({ slot: companionSlot });

    const res = await transfer({
      passengerId: COMPANION_ID,
      role: "COMPANION",
      fullName: "Niña Nueva",
      isMinor: true,
      inheritTitularBoardingPoint: true,
    });

    assert.equal(res.statusCode, 200);
    const traveler = inserts.find((i) => i.table === "travelers")!.values;
    assert.equal(traveler.whatsappPhone, null);
    assert.equal(traveler.email, null);
    assert.ok(!("medicalNotes" in traveler));
    const slotUpdate = updates.find((u) => u.table === "booking_passengers")!.set;
    assert.equal(slotUpdate.passengerType, "CHILD");
    assert.equal(slotUpdate.boardingPoint, "Xalapa (06:00)");
    // Auditoría de la transferencia del acompañante; la cama de hospedaje no se toca.
    assert.equal(slotUpdate.previousTravelerId, COMPANION_ID);
    assert.equal(slotUpdate.transferredByUserId, USER_A);
    assert.equal(typeof slotUpdate.transferredAt, "string");
    assert.deepEqual(deletes, []);
    assert.ok(!updates.some((u) => u.table === "magic_tokens" || u.table === "bookings"));
  });

  it("acompañante sin heredar abordaje conserva el punto del lugar", async () => {
    const { updates } = fakeTransaction({ slot: companionSlot });

    const res = await transfer({
      passengerId: COMPANION_ID,
      role: "COMPANION",
      fullName: "Adulto Nuevo",
      whatsapp: "+522287777777",
      email: "adulto@correo.mx",
      isMinor: false,
      inheritTitularBoardingPoint: false,
    });

    assert.equal(res.statusCode, 200);
    const slotUpdate = updates.find((u) => u.table === "booking_passengers")!.set;
    assert.equal(slotUpdate.boardingPoint, "Coatepec (06:30)");
  });

  it("la persona destino ya tiene lugar activo en el tour → 409 sin re-vincular", async () => {
    const { updates } = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: "otro-viajero" },
      alreadyInTour: { id: "bp-otro" },
    });

    const res = await transfer(titularPayload);

    assert.equal(res.statusCode, 409);
    assert.ok(!updates.some((u) => u.table === "booking_passengers"));
  });

  it("valida el payload: titular menor, correo con formato inválido y rol que no coincide", async () => {
    fakeTransaction({ slot: titularSlot });
    assert.equal((await transfer({ ...titularPayload, isMinor: true })).statusCode, 400);
    assert.equal((await transfer({ ...titularPayload, email: "no-es-correo" })).statusCode, 400);

    fakeTransaction({ slot: companionSlot });
    const res = await transfer({ ...titularPayload, passengerId: COMPANION_ID });
    assert.equal(res.statusCode, 400);
  });

  it("adulto sin correo (opcional desde el 2026-11-25) → 200", async () => {
    fakeTransaction({ slot: titularSlot });
    const { email: _omitted, ...withoutEmail } = titularPayload;
    assert.equal((await transfer(withoutEmail)).statusCode, 200);
    fakeTransaction({ slot: titularSlot });
    assert.equal((await transfer({ ...titularPayload, email: "" })).statusCode, 200);
  });

  it("destino existente (otra persona) con nombre y correo: se conservan", async () => {
    const { updates } = fakeTransaction({
      slot: titularSlot,
      existingTraveler: {
        id: "otro-viajero",
        fullName: "Nombre Guardado",
        email: "guardado@correo.mx",
      },
    });

    const res = await transfer(titularPayload);

    assert.equal(res.statusCode, 200);
    const set = updates.find((u) => u.table === "travelers")!.set;
    assert.ok(!("fullName" in set));
    assert.ok(!("email" in set));
  });

  it("destino existente con campos vacíos o correo N/A: solo se rellenan los vacíos", async () => {
    const vacio = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: "otro-viajero", fullName: "Nombre Guardado", email: "N/A" },
    });
    assert.equal((await transfer(titularPayload)).statusCode, 200);
    const set = vacio.updates.find((u) => u.table === "travelers")!.set;
    assert.ok(!("fullName" in set));
    assert.equal(set.email, "nuevo@correo.mx");

    mock.restoreAll();
    const sinNombre = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: "otro-viajero", fullName: "  ", email: "guardado@correo.mx" },
    });
    assert.equal((await transfer(titularPayload)).statusCode, 200);
    const set2 = sinNombre.updates.find((u) => u.table === "travelers")!.set;
    assert.equal(set2.fullName, "Nuevo Titular");
    assert.ok(!("email" in set2));
  });

  it("destino nuevo: se crea con los datos enviados", async () => {
    const { inserts } = fakeTransaction({ slot: titularSlot });
    assert.equal((await transfer(titularPayload)).statusCode, 200);
    const values = inserts.find((i) => i.table === "travelers")!.values;
    assert.equal(values.fullName, "Nuevo Titular");
    assert.equal(values.email, "nuevo@correo.mx");
  });

  it("bloquea la reserva antes de leerla o mutarla", async () => {
    const { calls, updates } = fakeTransaction({ slot: titularSlot });
    assert.equal((await transfer(titularPayload)).statusCode, 200);
    assert.equal(calls[0], "lock");
    assert.ok(calls.indexOf("lock") < calls.indexOf("read-booking"));
    assert.ok(updates.length > 0);
  });

  describe("punto de abordaje elegido (boardingPointId)", () => {
    const tour = {
      // Fechas futuras: el tour no está en Modo Auditoría.
      departureDateTime: "2099-01-10",
      returnDate: "2099-01-12",
      cancelledAt: null,
      boardingPoints: [
        { id: "bp-xal", location: "Xalapa", time: "06:00" },
        { id: "bp-coa", location: "Coatepec", time: "06:30" },
      ],
    };
    const companionPayload = {
      passengerId: COMPANION_ID,
      role: "COMPANION",
      fullName: "Adulto Nuevo",
      whatsapp: "+522287777777",
      isMinor: false,
    };

    it("acompañante que no hereda: guarda el id del punto elegido", async () => {
      const { updates } = fakeTransaction({ slot: companionSlot, tour });
      const res = await transfer({ ...companionPayload, boardingPointId: "bp-xal" });
      assert.equal(res.statusCode, 200);
      const slotUpdate = updates.find((u) => u.table === "booking_passengers")!.set;
      assert.equal(slotUpdate.boardingPoint, "bp-xal");
    });

    it("titular: guarda el punto elegido sin tocar a los acompañantes", async () => {
      const { updates } = fakeTransaction({ slot: titularSlot, tour });
      const res = await transfer({ ...titularPayload, boardingPointId: "bp-coa" });
      assert.equal(res.statusCode, 200);
      const slotUpdates = updates.filter((u) => u.table === "booking_passengers");
      assert.equal(slotUpdates.length, 1); // sin cascada a otros lugares
      assert.equal(slotUpdates[0]!.set.boardingPoint, "bp-coa");
    });

    it("punto que no existe en el tour → 400 sin escribir", async () => {
      const { updates, inserts } = fakeTransaction({ slot: companionSlot, tour });
      const res = await transfer({ ...companionPayload, boardingPointId: "bp-ajeno" });
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /no existe en este tour/);
      assert.deepEqual(updates, []);
      assert.deepEqual(inserts, []);
    });

    it("tour sin puntos configurados → 400 si se envía un punto", async () => {
      fakeTransaction({ slot: companionSlot, tour: { ...tour, boardingPoints: [] } });
      const res = await transfer({ ...companionPayload, boardingPointId: "bp-xal" });
      assert.equal(res.statusCode, 400);
    });

    it("boardingPointId junto con inheritTitularBoardingPoint → 400 de validación", async () => {
      const { updates } = fakeTransaction({ slot: companionSlot, tour });
      const res = await transfer({
        ...companionPayload,
        boardingPointId: "bp-xal",
        inheritTitularBoardingPoint: true,
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().issues[0].path[0], "boardingPointId");
      assert.deepEqual(updates, []);
    });

    it("sin boardingPointId conserva el punto del lugar", async () => {
      const { updates } = fakeTransaction({ slot: companionSlot, tour });
      assert.equal((await transfer({ ...companionPayload, boardingPointId: "" })).statusCode, 200);
      const slotUpdate = updates.find((u) => u.table === "booking_passengers")!.set;
      assert.equal(slotUpdate.boardingPoint, "Coatepec (06:30)");
    });
  });

  it("titular: un viajero existente con fecha de menor guardada → 400 MINOR_HOLDER_ERROR", async () => {
    const { updates } = fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: "otro-viajero", birthDate: "2015-05-05" },
    });
    const res = await transfer(titularPayload); // isMinor: false, pero la fecha guardada manda
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /mayor de edad/);
    assert.deepEqual(updates, []);
  });

  it("titular: un viajero existente adulto se acepta; un acompañante menor también", async () => {
    fakeTransaction({
      slot: titularSlot,
      existingTraveler: { id: "otro-viajero", birthDate: "1990-01-01" },
    });
    assert.equal((await transfer(titularPayload)).statusCode, 200);

    mock.restoreAll();
    fakeTransaction({
      slot: companionSlot,
      existingTraveler: { id: "otro-viajero", birthDate: "2015-05-05" },
    });
    const res = await transfer({
      passengerId: COMPANION_ID,
      role: "COMPANION",
      fullName: "Menor Registrado",
      whatsapp: "+522286666666",
      isMinor: true,
    });
    assert.equal(res.statusCode, 200);
  });

  it("una reserva de otra agencia → 404", async () => {
    fakeTransaction({ slot: titularSlot });

    const res = await transfer(titularPayload, AGENCY_B, USER_B);

    assert.equal(res.statusCode, 404);
  });
});
