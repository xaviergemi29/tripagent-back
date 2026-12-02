import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { db } from "../src/db/index.js";
import {
  AGENCY_A,
  AGENCY_B,
  USER_A,
  chain,
  createTestApp,
  rowMatches,
  sessionCookie,
  type TestApp,
} from "./helpers.js";

// Inscripción directa del operador: titular + acompañantes con datos completos, sin Magic Link previo.
const TOUR_ID = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";

const baseTour = {
  id: TOUR_ID,
  agencyId: AGENCY_A,
  price: 1000,
  currency: "MXN",
  depositPerPerson: 300,
  maxCapacity: 10,
  staffCapacity: 2, // 8 vendibles
  boardingPoints: [
    { id: "p1", location: "Terminal Xalapa", time: "06:00" },
    { id: "p2", location: "Plaza Américas", time: "06:30" },
  ],
  departureDateTime: "2026-12-20",
  returnDate: null,
  cancelledAt: null,
  deletedAt: null,
};

interface Row extends Record<string, unknown> {
  id: string;
}

interface World {
  tour: Record<string, unknown>;
  /** Lugares ya ocupados por otras reservas. */
  occupied: number;
  travelers: Row[];
  /** Viajeros que ya tienen un lugar vigente en el tour. */
  inTour: { travelerId: string; traveler: { fullName: string } }[];
}

interface Recorded {
  inserts: { table: string; values: unknown }[];
  updates: { table: string; values: Record<string, unknown> }[];
}

/** Serializa los `SELECT … FOR UPDATE` del tour como lo haría Postgres (hasta el commit). */
function installWorld(overrides: Partial<World> = {}) {
  const world: World = {
    tour: { ...baseTour },
    occupied: 0,
    travelers: [],
    inTour: [],
    ...overrides,
  };
  const recorded: Recorded = { inserts: [], updates: [] };
  let tail: Promise<void> = Promise.resolve();
  let counter = 0;

  mock.method(db, "transaction", (async (fn: (t: unknown) => Promise<unknown>) => {
    let release!: () => void;
    const previous = tail;
    tail = new Promise<void>((resolve) => (release = resolve));
    const pending: Recorded = { inserts: [], updates: [] };
    let pendingSeats = 0;
    let bookingRow: Record<string, unknown> | undefined;
    let locked = false;

    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => {
              await previous;
              locked = true;
              return [world.tour];
            },
          }),
        }),
      }),
      insert: (table: Table) => ({
        values: (values: unknown) => {
          const name = getTableName(table);
          pending.inserts.push({ table: name, values });
          const rows = Array.isArray(values) ? values : [values];
          if (name === "magic_tokens") {
            pendingSeats += (values as { numberPassengers: number }).numberPassengers;
          }
          if (name === "bookings") {
            bookingRow = {
              ...(values as object),
              id: "booking-new",
              magicToken: null,
            };
          }
          if (name === "travelers") {
            const row = { ...(values as object), id: `traveler-${++counter}`, deletedAt: null };
            world.travelers.push(row as Row);
          }
          return Object.assign(Promise.resolve(), {
            returning: async () =>
              name === "travelers"
                ? [{ id: world.travelers.at(-1)!.id }]
                : rows.map(() => ({
                    id: `${name}-new`,
                    groupReference: (values as { groupReference?: string }).groupReference,
                  })),
          });
        },
      }),
      update: (table: Table) => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            pending.updates.push({ table: getTableName(table), values });
            if (getTableName(table) === "bookings" && bookingRow) Object.assign(bookingRow, values);
          },
        }),
      }),
      query: {
        tours: {
          findFirst: async ({ where }: { where?: SQL }) =>
            rowMatches(where, world.tour) ? world.tour : undefined,
        },
        travelers: {
          findFirst: async ({ where }: { where?: SQL }) =>
            world.travelers.find((row) => rowMatches(where, row)),
        },
        bookingPassengers: { findMany: async () => world.inTour },
        bookings: {
          findMany: async () =>
            world.occupied > 0
              ? [{ totalPrice: 0, magicToken: { numberPassengers: world.occupied } }]
              : [],
          findFirst: async () => {
            const seats = pending.inserts
              .filter((i) => i.table === "magic_tokens")
              .reduce(
                (sum, i) => sum + (i.values as { numberPassengers: number }).numberPassengers,
                0,
              );
            return {
              ...bookingRow,
              magicToken: { numberPassengers: seats },
              tour: { price: 1000, depositPerPerson: world.tour.depositPerPerson },
            };
          },
        },
        magicTokens: { findFirst: async () => undefined },
        bookingCharges: { findMany: async () => [] },
        payments: { findMany: async () => [] },
      },
    };

    try {
      const result = await fn(tx);
      // Commit: la ocupación nueva queda visible para quien esperaba el candado.
      world.occupied += pendingSeats;
      recorded.inserts.push(...pending.inserts);
      recorded.updates.push(...pending.updates);
      return result;
    } finally {
      void locked;
      release();
    }
  }) as never);

  return { world, recorded };
}

const titular = {
  fullName: "Laura Méndez",
  whatsapp: "+522281234567",
  birthDate: "1990-05-10",
  boardingPoint: "p1",
};

describe("POST /api/bookings/:tourId/direct-enrollment", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const enroll = (payload: unknown, tourId = TOUR_ID, agencyId = AGENCY_A, target = app) =>
    target.inject({
      method: "POST",
      url: `/api/bookings/${tourId}/direct-enrollment`,
      cookies: sessionCookie(target, agencyId, USER_A),
      payload: payload as object,
    });

  it("inscribe a un titular nuevo: reserva PENDING con anticipo, token, auditoría y sin avisos", async () => {
    const { recorded } = installWorld();

    const res = await enroll({ titular });

    assert.equal(res.statusCode, 201);
    const data = res.json().data;
    assert.equal(data.status, "PENDING");
    assert.equal(data.paymentStatus, "PENDING");
    assert.equal(data.totalPassengers, 1);
    assert.equal(data.totalPrice, 1000);
    assert.equal(data.requiredDeposit, 300);
    assert.equal(data.currency, "MXN");
    assert.equal(data.availableSeats, 7);
    assert.match(data.token, /^[0-9a-f]{32}$/);
    assert.equal(data.titular.boardingPoint, "p1");

    const booking = recorded.inserts.find((i) => i.table === "bookings")!.values as Record<
      string,
      unknown
    >;
    assert.equal(booking.unitPrice, 1000);
    assert.equal(booking.amountPaid, 0);
    const token = recorded.inserts.find((i) => i.table === "magic_tokens")!.values as Record<
      string,
      unknown
    >;
    assert.equal(token.numberPassengers, 1);
    assert.equal(token.createdByUserId, USER_A);
    const traveler = recorded.inserts.find((i) => i.table === "travelers")!.values as Record<
      string,
      unknown
    >;
    assert.equal(traveler.emergencyContactName, "");
    assert.ok(!recorded.inserts.some((i) => i.table === "notifications"));
  });

  it("con anticipo $0 la reserva nace CONFIRMED", async () => {
    installWorld({ tour: { ...baseTour, depositPerPerson: 0 } });
    const res = await enroll({ titular });
    assert.equal(res.statusCode, 201);
    assert.equal(res.json().data.status, "CONFIRMED");
    assert.equal(res.json().data.requiredDeposit, 0);
  });

  it("titular existente en el CRM: no duplica al viajero y solo completa campos vacíos", async () => {
    const { recorded } = installWorld({
      travelers: [
        {
          id: "traveler-crm",
          agencyId: AGENCY_A,
          whatsappPhone: "+522281234567",
          deletedAt: null,
          fullName: "Laura M. (guardado)",
          email: null,
          birthDate: "1990-05-10",
          emergencyContactName: "",
          emergencyContactPhone: "",
        },
      ],
    });

    const res = await enroll({
      titular: {
        ...titular,
        email: "laura@correo.mx",
        emergencyContactName: "Pedro Méndez",
        emergencyContactPhone: "+522289990000",
      },
    });

    assert.equal(res.statusCode, 201);
    assert.equal(res.json().data.titular.travelerId, "traveler-crm");
    assert.ok(!recorded.inserts.some((i) => i.table === "travelers"));
    const patch = recorded.updates.find((u) => u.table === "travelers")!.values;
    assert.equal(patch.email, "laura@correo.mx");
    assert.equal(patch.emergencyContactName, "Pedro Méndez");
    assert.ok(!("fullName" in patch), "el nombre ya guardado se respeta");
  });

  it("titular + adulto + menor sin WhatsApp (hereda abordaje y emergencia del titular)", async () => {
    const { recorded } = installWorld();

    const res = await enroll({
      titular: {
        ...titular,
        emergencyContactName: "Pedro Méndez",
        emergencyContactPhone: "+522289990000",
      },
      companions: [
        {
          fullName: "Ana Ruiz",
          passengerType: "ADULT",
          birthDate: "1992-01-01",
          whatsapp: "+522281112233",
          boardingPoint: "Plaza Américas",
        },
        {
          fullName: "Leo Méndez",
          passengerType: "CHILD",
          birthDate: "2018-03-03",
          inheritTitularBoardingPoint: true,
          inheritTitularEmergencyContact: true,
        },
      ],
    });

    assert.equal(res.statusCode, 201);
    const data = res.json().data;
    assert.equal(data.totalPassengers, 3);
    assert.equal(data.totalPrice, 3000);
    assert.equal(data.requiredDeposit, 900);
    assert.equal(data.companions[0].boardingPoint, "p2");
    assert.equal(data.companions[1].boardingPoint, "p1");

    const passengers = recorded.inserts.find((i) => i.table === "booking_passengers")!
      .values as Record<string, unknown>[];
    assert.equal(passengers.length, 3);
    assert.deepEqual(
      passengers.map((p) => p.isTitular),
      [true, false, false],
    );
    const travelerInserts = recorded.inserts
      .filter((i) => i.table === "travelers")
      .map((i) => i.values as Record<string, unknown>);
    const child = travelerInserts.find((t) => t.fullName === "Leo Méndez")!;
    assert.equal(child.whatsappPhone, null);
    assert.equal(child.emergencyContactPhone, "+522289990000");
  });

  it("más lugares de los disponibles → 409 con availableSeats exacto y sin escribir", async () => {
    const { recorded } = installWorld({ occupied: 6 }); // quedan 2

    const res = await enroll({
      titular,
      companions: [
        {
          fullName: "Ana Ruiz",
          passengerType: "ADULT",
          birthDate: "1992-01-01",
          whatsapp: "+522281112233",
          boardingPoint: "p1",
        },
        {
          fullName: "Luis Ruiz",
          passengerType: "ADULT",
          birthDate: "1991-01-01",
          whatsapp: "+522281112244",
          boardingPoint: "p1",
        },
      ],
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, "CAPACITY_EXCEEDED");
    assert.equal(res.json().availableSeats, 2);
    assert.equal(res.json().error, "Capacidad excedida. Solo quedan 2 lugares disponibles.");
    assert.equal(recorded.inserts.length, 0);
  });

  it("concurrencia: con un solo lugar libre, dos inscripciones directas simultáneas → uno gana", async () => {
    const { world } = installWorld({ occupied: 7 }); // queda 1
    const other = enroll({
      titular: { ...titular, fullName: "Carlos Soto", whatsapp: "+522281000000" },
    });
    const direct = enroll({ titular });

    const [a, b] = await Promise.all([direct, other]);

    assert.deepEqual([a.statusCode, b.statusCode].sort(), [201, 409]);
    assert.equal(world.occupied, 8, "sin sobreventa");
  });

  it("alguien del grupo ya tiene lugar en el tour → 409 ALREADY_BOOKED", async () => {
    installWorld({
      travelers: [
        {
          id: "traveler-crm",
          agencyId: AGENCY_A,
          whatsappPhone: "+522281234567",
          deletedAt: null,
          fullName: "Laura Méndez",
        },
      ],
      inTour: [{ travelerId: "traveler-crm", traveler: { fullName: "Laura Méndez" } }],
    });

    const res = await enroll({ titular });

    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, "ALREADY_BOOKED");
    assert.match(res.json().error, /Laura Méndez/);
  });

  it("WhatsApp repetido dentro del grupo → 400", async () => {
    const { recorded } = installWorld();
    const res = await enroll({
      titular,
      companions: [
        {
          fullName: "Ana Ruiz",
          passengerType: "ADULT",
          birthDate: "1992-01-01",
          whatsapp: "+522281234567",
          boardingPoint: "p1",
        },
      ],
    });
    assert.equal(res.statusCode, 400);
    assert.equal(recorded.inserts.length, 0);
  });

  it("titular menor de edad → 400", async () => {
    installWorld();
    const res = await enroll({ titular: { ...titular, birthDate: "2015-01-01" } });
    assert.equal(res.statusCode, 400);
    assert.match(JSON.stringify(res.json()), /mayor de edad/);
  });

  it("titular existente con fecha guardada de menor → 400 (manda la fecha guardada)", async () => {
    installWorld({
      travelers: [
        {
          id: "t-1",
          agencyId: AGENCY_A,
          whatsappPhone: "+522281234567",
          deletedAt: null,
          fullName: "X",
          birthDate: "2015-01-01",
        },
      ],
    });
    const res = await enroll({ titular });
    assert.equal(res.statusCode, 400);
  });

  it("acompañante con tipo incoherente con su fecha, o adulto sin WhatsApp → 400", async () => {
    installWorld();
    const wrongType = await enroll({
      titular,
      companions: [
        {
          fullName: "Leo Méndez",
          passengerType: "ADULT",
          birthDate: "2018-03-03",
          whatsapp: "+522281112233",
          boardingPoint: "p1",
        },
      ],
    });
    const noPhone = await enroll({
      titular,
      companions: [
        {
          fullName: "Ana Ruiz",
          passengerType: "ADULT",
          birthDate: "1992-01-01",
          boardingPoint: "p1",
        },
      ],
    });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(noPhone.statusCode, 400);
  });

  it("emergencia igual al WhatsApp del titular → 400; punto de abordaje inexistente → 400", async () => {
    installWorld();
    const sameEmergency = await enroll({
      titular: { ...titular, emergencyContactName: "Yo", emergencyContactPhone: "+522281234567" },
    });
    const badPoint = await enroll({ titular: { ...titular, boardingPoint: "Otro lugar" } });
    assert.equal(sameEmergency.statusCode, 400);
    assert.equal(badPoint.statusCode, 400);
  });

  it("no acepta notas médicas ni datos extra de salud (se descartan)", async () => {
    const { recorded } = installWorld();
    const res = await enroll({ titular: { ...titular, medicalNotes: "diabetes" } });
    assert.equal(res.statusCode, 201);
    const traveler = recorded.inserts.find((i) => i.table === "travelers")!.values as Record<
      string,
      unknown
    >;
    assert.ok(!("medicalNotes" in traveler));
  });

  it("tour FINALIZADO o CANCELADO → 409 sin escribir", async () => {
    const finished = installWorld({ tour: { ...baseTour, departureDateTime: "2020-01-01" } });
    const res1 = await enroll({ titular });
    assert.equal(res1.statusCode, 409);
    assert.equal(finished.recorded.inserts.length, 0);
    mock.restoreAll();

    installWorld({ tour: { ...baseTour, cancelledAt: "2026-11-01T00:00:00Z" } });
    const res2 = await enroll({ titular });
    assert.equal(res2.statusCode, 409);
  });

  it("tour de otra agencia o inexistente → 404", async () => {
    installWorld();
    const res = await enroll({ titular }, TOUR_ID, AGENCY_B);
    assert.equal(res.statusCode, 404);
  });

  it("agencia en Modo Solo Lectura → 402 SUBSCRIPTION_READ_ONLY", async () => {
    const readOnlyApp = await createTestApp({ isAgencyReadOnly: async () => true });
    try {
      const { recorded } = installWorld();
      const res = await enroll({ titular }, TOUR_ID, AGENCY_A, readOnlyApp);
      assert.equal(res.statusCode, 402);
      assert.equal(res.json().code, "SUBSCRIPTION_READ_ONLY");
      assert.equal(recorded.inserts.length, 0);
    } finally {
      await readOnlyApp.close();
    }
  });

  it("sin sesión → 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/bookings/${TOUR_ID}/direct-enrollment`,
      payload: { titular },
    });
    assert.equal(res.statusCode, 401);
  });
});

describe("POST /api/bookings/:tourId/quick-booking (retirado)", () => {
  it("la ruta ya no existe → 404", async () => {
    const app = await createTestApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/bookings/${TOUR_ID}/quick-booking`,
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload: {},
      });
      assert.equal(res.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe("GET /api/travelers?tourId=", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("marca isEnrolledInTour solo con tourId; sin él no agrega el campo", async () => {
    const rows = [
      { id: "t-1", fullName: "Laura", whatsappPhone: "+522281234567" },
      { id: "t-2", fullName: "Pedro", whatsappPhone: "+522281234568" },
    ];
    // Orden de consultas: viajeros, estadísticas de viajes, inscritos en el tour, total.
    const run = async (url: string, results: unknown[]) => {
      let call = 0;
      mock.method(db, "select", (() => chain(results[call++])) as never);
      const res = await app.inject({
        method: "GET",
        url,
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });
      mock.restoreAll();
      return res;
    };

    const withTour = await run(`/api/travelers?tourId=${TOUR_ID}`, [
      rows,
      [],
      [{ travelerId: "t-2" }],
      [{ total: 2 }],
    ]);
    assert.equal(withTour.statusCode, 200);
    assert.deepEqual(
      withTour.json().data.map((t: { isEnrolledInTour: boolean }) => t.isEnrolledInTour),
      [false, true],
    );

    const without = await run("/api/travelers", [rows, [], [{ total: 2 }]]);
    assert.equal(without.statusCode, 200);
    assert.ok(!("isEnrolledInTour" in without.json().data[0]));

    const invalid = await app.inject({
      method: "GET",
      url: "/api/travelers?tourId=no-es-uuid",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });
    assert.equal(invalid.statusCode, 400);
  });
});
