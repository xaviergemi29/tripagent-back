import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { SQL } from "drizzle-orm";
import { db } from "../src/db/index.js";
import {
  STAFF_SHARE_TOKEN_LENGTH,
  STAFF_SHARE_UNAVAILABLE_MESSAGE,
  describeStaffShare,
  generateStaffShareToken,
  getStaffShareExpiresAt,
  isStaffShareExpired,
  buildBoardingKey,
  buildGroupKey,
} from "../src/shared/utils/staff-share.util.js";
import {
  AGENCY_A,
  AGENCY_B,
  USER_A,
  chain,
  createTestApp,
  rowMatches,
  sessionCookie,
  staffHeaders,
  type TestApp,
  seatCell,
} from "./helpers.js";

// Enlace de staff (regla 26, 2026-11-22): croquis y pasajeros de solo lectura para el coordinador.

const TOUR_ID = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
const VALID_TOKEN = "A".repeat(STAFF_SHARE_TOKEN_LENGTH);
const PIN = "4821";
const PHONE_MARIANA = "+522281111111";
const PHONE_DIEGO = "+522282222222";
const PHONE_ANA = "+522283333333";
const SECRET_WHATSAPP = "+522281234567";
const SECRET_EMAIL = "mariana.secreta@example.com";
const SECRET_EMERGENCY = "+522289999999";
const SECRET_MAGIC_TOKEN = "magic-token-no-publicar";

const SPRINTER_LAYOUT = [
  [{ type: "DRIVER" }, null, { type: "SEAT", label: "1", kind: "PASSENGER" }],
  [seatCell("2"), "AISLE", seatCell("3")],
  [seatCell("10"), "AISLE", seatCell("11")],
];

/** Fila del tour como la devolvería la consulta pública (con columnas de más para la prueba). */
const publicTourRow = (overrides: Record<string, unknown> = {}) => ({
  id: TOUR_ID,
  agencyId: AGENCY_A,
  staffShareToken: VALID_TOKEN,
  staffSharePin: PIN,
  currency: "MXN",
  deletedAt: null,
  cancelledAt: null,
  title: "Huasteca Potosina",
  price: 1000,
  depositPerPerson: 500,
  departureDateTime: "2099-03-10",
  returnDate: "2099-03-12",
  boardingPoints: [
    { id: "bp-1", location: "Plaza Xalapa", time: "06:00" },
    { id: "bp-2", location: "Las Ánimas", time: "06:30" },
  ],
  agency: {
    name: "Viajes Xalapa",
    logoPath: "/uploads/logos/a.png",
    isActive: true,
    deletedAt: null,
    subscriptionStatus: "active",
    trialEndsAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    subscriptionPeriodEndsAt: null,
  },
  vehicle: { name: "Sprinter 20", layoutMap: SPRINTER_LAYOUT },
  ...overrides,
});

const traveler = (fullName: string, whatsappPhone: string | null = SECRET_WHATSAPP) => ({
  fullName,
  whatsappPhone,
  // Columnas que la consulta NO pide: si llegaran, la proyección no debe publicarlas.
  email: SECRET_EMAIL,
  emergencyContactPhone: SECRET_EMERGENCY,
  birthDate: "1990-05-05",
});

const bookingRows = () => [
  {
    id: "booking-1",
    totalPrice: 2000,
    amountPaid: 1000, // anticipo $500 × 2 cubierto
    magicToken: { numberPassengers: 2, token: SECRET_MAGIC_TOKEN },
    traveler: traveler("Mariana Ruiz", PHONE_MARIANA),
    passengers: [
      {
        id: "bp-row-mariana",
        travelerId: "trav-mariana",
        boardedAt: null,
        isTitular: true,
        seatLabel: "10",
        boardingPoint: "bp-1",
        passengerType: "ADULT",
        traveler: traveler("Mariana Ruiz", PHONE_MARIANA),
      },
      {
        id: "bp-row-diego",
        travelerId: "trav-diego",
        boardedAt: "2099-03-10T12:05:00.000Z",
        isTitular: false,
        seatLabel: "2",
        boardingPoint: "Las Ánimas (06:30)",
        passengerType: "CHILD",
        traveler: traveler("Diego Ruiz", PHONE_DIEGO),
      },
    ],
  },
  {
    id: "booking-2",
    totalPrice: 1000,
    amountPaid: 0, // anticipo sin cubrir
    magicToken: { numberPassengers: 1, token: SECRET_MAGIC_TOKEN },
    traveler: traveler("Ana Beltrán", PHONE_ANA),
    passengers: [
      {
        id: "bp-row-ana",
        travelerId: "trav-ana",
        boardedAt: null,
        isTitular: true,
        seatLabel: null,
        boardingPoint: null,
        passengerType: "ADULT",
        traveler: traveler("Ana Beltrán", null),
      },
    ],
  },
];

/**
 * Simula la consulta pública evaluando el WHERE real (token, sin borrar, sin cancelar). Consultas:
 * 1.ª bloqueos de staff, 2.ª habitaciones del hospedaje y 3.ª sus asignaciones (por defecto, sin
 * hotel).
 */
function mockPublicQueries(
  tourRow: Record<string, unknown> | null = publicTourRow(),
  lodging: { rooms: Record<string, unknown>[]; assignments: Record<string, unknown>[] } = {
    rooms: [],
    assignments: [],
  },
) {
  const findFirst = mock.method(db.query.tours, "findFirst", (async (args: { where: SQL }) =>
    tourRow && rowMatches(args.where, tourRow) ? tourRow : undefined) as never);
  const selectResults = [
    [{ seatLabel: "3" }, { seatLabel: "11" }],
    lodging.rooms,
    lodging.assignments,
  ];
  let selectCalls = 0;
  mock.method(db, "select", (() => chain(selectResults[selectCalls++] ?? [])) as never);
  mock.method(db.query.bookings, "findMany", (async () => bookingRows()) as never);
  return { findFirst };
}

describe("getStaffShareExpiresAt: 24 h después del último día del tour (CDMX)", () => {
  it("con regreso: fin del día siguiente al regreso en CDMX (UTC−6)", () => {
    assert.equal(
      getStaffShareExpiresAt("2026-12-10", "2026-12-12").toISOString(),
      "2026-12-14T05:59:59.999Z",
    );
  });

  it("sin regreso (viaje de un día): fin del día siguiente a la salida", () => {
    assert.equal(
      getStaffShareExpiresAt("2026-12-10", null).toISOString(),
      "2026-12-12T05:59:59.999Z",
    );
  });

  it("regreso anterior a la salida: se ignora y cuenta la salida", () => {
    assert.equal(
      getStaffShareExpiresAt("2026-12-10", "2026-12-01").toISOString(),
      "2026-12-12T05:59:59.999Z",
    );
  });

  it("cruza de mes y de año", () => {
    assert.equal(
      getStaffShareExpiresAt("2026-12-30", "2026-12-31").toISOString(),
      "2027-01-02T05:59:59.999Z",
    );
  });

  it("borde de medianoche en CDMX: vigente a las 23:59:59.999 y vencido 1 ms después", () => {
    const expiresAt = getStaffShareExpiresAt("2026-12-10", null);
    assert.equal(isStaffShareExpired(expiresAt, new Date("2026-12-12T05:59:59.999Z")), false);
    assert.equal(isStaffShareExpired(expiresAt, new Date("2026-12-12T06:00:00.000Z")), true);
  });

  it("describeStaffShare: null sin token; con token, vencimiento e isExpired", () => {
    const tour = {
      staffShareToken: null,
      staffSharePin: "0042",
      departureDateTime: "2026-12-10",
      returnDate: null,
    };
    assert.equal(describeStaffShare(tour), null);
    assert.deepEqual(
      describeStaffShare(
        { ...tour, staffShareToken: VALID_TOKEN },
        new Date("2026-12-13T00:00:00.000Z"),
      ),
      {
        pin: "0042",
        token: VALID_TOKEN,
        expiresAt: "2026-12-12T05:59:59.999Z",
        isExpired: true,
      },
    );
  });

  it("el token es base64url de 32 caracteres y distinto en cada llamada", () => {
    const first = generateStaffShareToken();
    assert.match(first, /^[A-Za-z0-9_-]{32}$/);
    assert.notEqual(first, generateStaffShareToken());
  });
});

describe("Enlace de staff: endpoints autenticados", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  /** Transacción falsa: el SELECT … FOR UPDATE devuelve `tourRow` y se registra cada UPDATE. */
  function mockTransaction(tourRow: Record<string, unknown> | undefined) {
    const updates: Record<string, unknown>[] = [];
    const tx = {
      select: () => chain(tourRow ? [tourRow] : []),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values);
          return chain(undefined);
        },
      }),
    };
    mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
    return { updates };
  }

  const upcomingTour = { departureDateTime: "2099-03-10", returnDate: null, cancelledAt: null };

  const createShare = (agencyId = AGENCY_A) =>
    app.inject({
      method: "POST",
      url: `/api/tours/${TOUR_ID}/staff-share`,
      cookies: sessionCookie(app, agencyId, USER_A),
    });

  it("POST crea el token, guarda al autor y responde { data: { token, expiresAt } }", async () => {
    const { updates } = mockTransaction(upcomingTour);

    const res = await createShare();

    assert.equal(res.statusCode, 200);
    const { data } = res.json();
    assert.match(data.token, /^[A-Za-z0-9_-]{32}$/);
    assert.match(data.pin, /^\d{4}$/);
    assert.equal(updates[0]?.staffSharePin, data.pin);
    assert.equal(data.expiresAt, "2099-03-12T05:59:59.999Z");
    assert.equal(updates[0]?.staffShareToken, data.token);
    assert.equal(updates[0]?.staffShareTokenCreatedByUserId, USER_A);
    assert.equal(updates[0]?.updatedByUserId, USER_A);
  });

  it("regenerar cambia el token y el anterior responde 404 en la ruta pública", async () => {
    const { updates } = mockTransaction(upcomingTour);
    const { token: first, pin: firstPin } = (await createShare()).json().data as {
      token: string;
      pin: string;
    };
    const { token: second, pin: secondPin } = (await createShare()).json().data as {
      token: string;
      pin: string;
    };
    assert.notEqual(first, second);
    assert.equal(updates.length, 2);

    // La base solo conserva el último token.
    mockPublicQueries(publicTourRow({ staffShareToken: second, staffSharePin: secondPin }));
    const oldRes = await app.inject({ method: "GET", url: `/api/public/staff-share/${first}` });
    const newRes = await app.inject({ method: "GET", url: `/api/public/staff-share/${second}` });
    assert.equal(oldRes.statusCode, 404);
    assert.equal(oldRes.json().error, STAFF_SHARE_UNAVAILABLE_MESSAGE);
    assert.equal(newRes.statusCode, 200);

    // Un acceso emitido con el enlace y el PIN anteriores deja de valer (401), también si solo
    // cambió el PIN (la base conserva el último).
    const stale = await app.inject({
      method: "GET",
      url: `/api/public/staff-share/${second}`,
      headers: staffHeaders(second, firstPin === secondPin ? "0000" : firstPin),
    });
    assert.equal(stale.statusCode, 401);
    assert.equal(stale.json().code, "STAFF_TOKEN_INVALID");
    const fresh = await app.inject({
      method: "GET",
      url: `/api/public/staff-share/${second}`,
      headers: staffHeaders(second, secondPin),
    });
    assert.equal(fresh.statusCode, 200);
    assert.equal(fresh.json().data.requiresPin, false);
  });

  it("POST de un tour ajeno o inexistente → 404 sin escribir", async () => {
    const { updates } = mockTransaction(undefined);

    const res = await createShare(AGENCY_B);

    assert.equal(res.statusCode, 404);
    assert.equal(updates.length, 0);
  });

  it("POST en Modo Auditoría (FINALIZADO o CANCELADO) → 409 sin escribir", async () => {
    for (const tour of [
      { departureDateTime: "2020-01-01", returnDate: null, cancelledAt: null },
      { ...upcomingTour, cancelledAt: "2026-11-20T10:00:00.000Z" },
    ]) {
      const { updates } = mockTransaction(tour);
      const res = await createShare();
      assert.equal(res.statusCode, 409);
      assert.equal(updates.length, 0);
      mock.restoreAll();
    }
  });

  it("DELETE desactiva el enlace (token = null) y responde { data: { token: null } }", async () => {
    const sets: Record<string, unknown>[] = [];
    mock.method(db, "update", (() => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return chain([{ id: TOUR_ID }]);
      },
    })) as never);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/tours/${TOUR_ID}/staff-share`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { data: { token: null } });
    assert.equal(sets[0]?.staffShareToken, null);
    assert.equal(sets[0]?.staffSharePin, null);
  });

  it("DELETE de un tour ajeno → 404", async () => {
    mock.method(db, "update", (() => ({ set: () => chain([]) })) as never);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/tours/${TOUR_ID}/staff-share`,
      cookies: sessionCookie(app, AGENCY_B, USER_A),
    });

    assert.equal(res.statusCode, 404);
  });

  it("sin sesión → 401", async () => {
    const res = await app.inject({ method: "POST", url: `/api/tours/${TOUR_ID}/staff-share` });
    assert.equal(res.statusCode, 401);
  });

  it("dashboard: staffShare null sin token y { token, pin, expiresAt, isExpired } con token", async () => {
    const tour = {
      id: TOUR_ID,
      agencyId: AGENCY_A,
      title: "Huasteca Potosina",
      price: 1000,
      depositPerPerson: 0,
      maxCapacity: 20,
      staffCapacity: 1,
      currency: "MXN",
      transportModality: "TRANSPORT_INCLUDED",
      departureDateTime: "2099-03-10",
      returnDate: null,
      cancelledAt: null,
      staffShareToken: null as string | null,
      staffSharePin: null as string | null,
      vehicle: null,
      agency: { name: "Viajes Xalapa" },
    };
    mock.method(db.query.tours, "findFirst", (async () => tour) as never);
    mock.method(db.query.bookings, "findMany", (async () => []) as never);
    const getDashboard = () =>
      app.inject({
        method: "GET",
        url: `/api/dashboards/${TOUR_ID}`,
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });

    assert.equal((await getDashboard()).json().staffShare, null);

    tour.staffShareToken = VALID_TOKEN;
    tour.staffSharePin = PIN;
    const body = (await getDashboard()).json();
    assert.deepEqual(body.staffShare, {
      token: VALID_TOKEN,
      pin: PIN,
      expiresAt: "2099-03-12T05:59:59.999Z",
      isExpired: false,
    });
    // La forma del dashboard no cambia: sigue sin envoltorio `data`.
    assert.equal(body.id, TOUR_ID);
  });
});

describe("Enlace de staff: Modo Solo Lectura por suscripción", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp({ isAgencyReadOnly: async () => true });
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("POST y DELETE → 402 SUBSCRIPTION_READ_ONLY sin llegar al servicio", async () => {
    const transaction = mock.method(db, "transaction", (async () => {
      throw new Error("no debería llamarse");
    }) as never);
    for (const method of ["POST", "DELETE"] as const) {
      const res = await app.inject({
        method,
        url: `/api/tours/${TOUR_ID}/staff-share`,
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });
      assert.equal(res.statusCode, 402);
      assert.equal(res.json().code, "SUBSCRIPTION_READ_ONLY");
    }
    assert.equal(transaction.mock.callCount(), 0);
  });

  it("la ruta pública sigue funcionando (es una consulta)", async () => {
    mockPublicQueries();
    const res = await app.inject({
      method: "GET",
      url: `/api/public/staff-share/${VALID_TOKEN}`,
      headers: staffHeaders(VALID_TOKEN, PIN),
    });
    assert.equal(res.statusCode, 200);
  });
});

describe("Enlace de staff: ruta pública", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getPublic = (token: string, headers: Record<string, string> = staffHeaders(token, PIN)) =>
    app.inject({ method: "GET", url: `/api/public/staff-share/${token}`, headers });

  it("responde la forma exacta: asientos en orden natural, códigos P1..Pn y derecho a asiento", async () => {
    mockPublicQueries();

    const res = await getPublic(VALID_TOKEN);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      data: {
        requiresPin: false,
        tour: {
          id: TOUR_ID,
          title: "Huasteca Potosina",
          departureDate: "2099-03-10",
          returnDate: "2099-03-12",
          temporalStatus: "PRÓXIMO",
        },
        agency: { name: "Viajes Xalapa", logoPath: "/uploads/logos/a.png" },
        expiresAt: "2099-03-14T05:59:59.999Z",
        vehicle: {
          name: "Sprinter 20",
          layoutMap: SPRINTER_LAYOUT,
          capacity: { total: 5, passenger: 5 },
        },
        blockedSeats: ["3", "11"],
        boardingPoints: [
          { code: "P1", location: "Plaza Xalapa", time: "06:00" },
          { code: "P2", location: "Las Ánimas", time: "06:30" },
        ],
        canMarkBoarding: true,
        hasMinors: true,
        passengers: [
          {
            boardingKey: buildBoardingKey(VALID_TOKEN, "bp-row-diego"),
            groupKey: buildGroupKey(VALID_TOKEN, "booking-1"),
            phone: PHONE_DIEGO,
            holderPhone: PHONE_MARIANA,
            currency: "MXN",
            bookingBalance: 1000,
            seatLabel: "2",
            fullName: "Diego Ruiz",
            holderName: "Mariana Ruiz",
            passengerType: "CHILD",
            isTitular: false,
            boardingPointCode: "P2",
            seatRightStatus: "CONFIRMED",
            rooms: [],
            boardedAt: "2099-03-10T12:05:00.000Z",
            isMinor: true,
          },
          {
            boardingKey: buildBoardingKey(VALID_TOKEN, "bp-row-mariana"),
            groupKey: buildGroupKey(VALID_TOKEN, "booking-1"),
            phone: PHONE_MARIANA,
            holderPhone: PHONE_MARIANA,
            currency: "MXN",
            bookingBalance: 1000,
            seatLabel: "10",
            fullName: "Mariana Ruiz",
            holderName: "Mariana Ruiz",
            passengerType: "ADULT",
            isTitular: true,
            boardingPointCode: "P1",
            seatRightStatus: "CONFIRMED",
            rooms: [],
            boardedAt: null,
            isMinor: false,
          },
          {
            boardingKey: buildBoardingKey(VALID_TOKEN, "bp-row-ana"),
            groupKey: buildGroupKey(VALID_TOKEN, "booking-2"),
            phone: null,
            holderPhone: PHONE_ANA,
            currency: "MXN",
            bookingBalance: 1000,
            seatLabel: null,
            fullName: "Ana Beltrán",
            holderName: "Ana Beltrán",
            passengerType: "ADULT",
            isTitular: true,
            boardingPointCode: null,
            seatRightStatus: "PENDING_DEPOSIT",
            rooms: [],
            boardedAt: null,
            isMinor: false,
          },
        ],
      },
    });
  });

  it("cabeceras: Cache-Control no-store y X-Robots-Tag noindex (también en el 404)", async () => {
    mockPublicQueries();
    for (const token of [VALID_TOKEN, "B".repeat(STAFF_SHARE_TOKEN_LENGTH)]) {
      const res = await getPublic(token);
      assert.equal(res.headers["cache-control"], "no-store");
      assert.match(String(res.headers["x-robots-tag"]), /noindex/);
    }
  });

  it("privacidad (LFPDPPP): con PIN solo teléfonos y saldo; sin correos, nacimiento, emergencia ni ids", async () => {
    mockPublicQueries(publicTourRow(), {
      rooms: [
        {
          roomId: "room-secret-id",
          hotelId: "hotel-secret-id",
          hotelName: "Hotel Sierra",
          roomNumber: null,
          matrimonialBeds: 0,
          singleBeds: 3,
        },
      ],
      assignments: [{ roomId: "room-secret-id", bookingPassengerId: "bp-row-mariana" }],
    });

    const res = await getPublic(VALID_TOKEN);
    const raw = res.body;

    const keys = new Set<string>();
    const collectKeys = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(collectKeys);
      if (value && typeof value === "object") {
        for (const [key, nested] of Object.entries(value)) {
          keys.add(key);
          collectKeys(nested);
        }
      }
    };
    collectKeys(res.json());
    // La habitación sale con sus camas, sin ids internos (regla 26).
    const mariana = res
      .json()
      .data.passengers.find((p: { fullName: string }) => p.fullName === "Mariana Ruiz");
    assert.deepEqual(mariana.rooms, [
      {
        hotelName: "Hotel Sierra",
        roomNumber: null,
        matrimonialBeds: 0,
        singleBeds: 3,
        typeIndex: 1,
      },
    ]);

    const forbidden = [
      "agencyId",
      "travelerId",
      "bookingId",
      "bookingPassengerId",
      "roomId",
      "hotelId",
      "boardedByUserId",
      "price",
      "totalPrice",
      "amountPaid",
      "balance",
      "depositPerPerson",
      "requiredDeposit",
      "whatsapp",
      "whatsappPhone",
      "email",
      "emergencyContactName",
      "emergencyContactPhone",
      "birthDate",
      "magicToken",
      "staffShareToken",
      "staffSharePin",
      "pin",
    ];
    for (const key of forbidden) assert.equal(keys.has(key), false, `no debe incluir "${key}"`);
    for (const secret of [
      SECRET_WHATSAPP,
      SECRET_EMAIL,
      SECRET_EMERGENCY,
      SECRET_MAGIC_TOKEN,
      "1990-05-05",
      "booking-1",
      "bp-row-mariana",
      "trav-mariana",
      "room-secret-id",
      "hotel-secret-id",
      AGENCY_A,
      VALID_TOKEN,
      `"${PIN}"`,
    ]) {
      assert.equal(raw.includes(secret), false, `no debe incluir ${secret}`);
    }
  });

  it("404 con el mismo mensaje: inexistente, vencido, cancelado, borrado y agencia suspendida", async () => {
    const cases: [string, Record<string, unknown> | null][] = [
      ["inexistente", null],
      ["vencido", publicTourRow({ departureDateTime: "2020-01-01", returnDate: null })],
      ["cancelado", publicTourRow({ cancelledAt: "2026-11-20T10:00:00.000Z" })],
      ["borrado", publicTourRow({ deletedAt: "2026-11-20T10:00:00.000Z" })],
      [
        "agencia suspendida",
        publicTourRow({
          agency: { name: "X", logoPath: null, isActive: false, deletedAt: null },
        }),
      ],
    ];
    for (const [label, row] of cases) {
      mockPublicQueries(row);
      const res = await getPublic(VALID_TOKEN);
      assert.equal(res.statusCode, 404, label);
      assert.deepEqual(res.json(), { error: STAFF_SHARE_UNAVAILABLE_MESSAGE }, label);
      mock.restoreAll();
    }
  });

  it("formato inválido → el mismo 404, sin consultar la base", async () => {
    const { findFirst } = mockPublicQueries();
    for (const token of ["corto", `${"A".repeat(31)}*`, "A".repeat(33)]) {
      const res = await getPublic(encodeURIComponent(token));
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), { error: STAFF_SHARE_UNAVAILABLE_MESSAGE });
    }
    assert.equal(findFirst.mock.callCount(), 0);
  });

  it("límite de intentos: la ruta declara 120 cada 10 minutos por IP del visitante", async () => {
    const { RATE_LIMITS } = await import("../src/shared/security/rate-limits.js");
    assert.equal(RATE_LIMITS.staffShare.max, 120);
    assert.equal(RATE_LIMITS.staffShare.timeWindow, 10 * 60 * 1000);
    assert.equal(typeof RATE_LIMITS.staffShare.keyGenerator, "function");
  });
});

describe("Enlace de staff: PIN y acceso del coordinador", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  // Cada llamada usa una IP distinta para no consumir el límite de intentos de las demás pruebas.
  let nextIp = 1;
  const verify = (pin: unknown, token = VALID_TOKEN, remoteAddress = `10.1.0.${nextIp++}`) =>
    app.inject({
      method: "POST",
      remoteAddress,
      url: `/api/public/staff-share/${token}/verify-pin`,
      payload: { pin },
    });
  const get = (headers?: Record<string, string>, token = VALID_TOKEN) =>
    app.inject({ method: "GET", url: `/api/public/staff-share/${token}`, headers });

  it("verify-pin correcto: 200 con staffAccessToken (48 h) que abre la vista completa", async () => {
    mockPublicQueries();
    const res = await verify(PIN);

    assert.equal(res.statusCode, 200);
    const { staffAccessToken, expiresAt } = res.json().data as {
      staffAccessToken: string;
      expiresAt: string;
    };
    const hours = (new Date(expiresAt).getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 47.9 && hours <= 48);
    assert.equal(res.headers["cache-control"], "no-store");

    const view = await get({ "x-staff-token": staffAccessToken });
    assert.equal(view.statusCode, 200);
    assert.equal(view.json().data.requiresPin, false);
  });

  it("verify-pin incorrecto → 401 STAFF_PIN_MISMATCH; un enlace sin PIN nunca verifica", async () => {
    mockPublicQueries();
    const res = await verify("0000");
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), {
      error: "El PIN no es correcto. Verifica los 4 dígitos con la agencia.",
      code: "STAFF_PIN_MISMATCH",
    });

    mock.restoreAll();
    mockPublicQueries(publicTourRow({ staffSharePin: null }));
    assert.equal((await verify("0000")).statusCode, 401);
  });

  it("verify-pin con cuerpo inválido → 400 sin consultar", async () => {
    const { findFirst } = mockPublicQueries();
    for (const pin of ["123", "12345", "abcd", 1234, undefined]) {
      assert.equal((await verify(pin)).statusCode, 400, String(pin));
    }
    assert.equal(findFirst.mock.callCount(), 0);
  });

  it("verify-pin con enlace inexistente, vencido, cancelado, borrado o agencia suspendida → 404 único", async () => {
    const cases: (Record<string, unknown> | null)[] = [
      null,
      publicTourRow({ departureDateTime: "2020-01-01", returnDate: null }),
      publicTourRow({ cancelledAt: "2026-11-20T10:00:00.000Z" }),
      publicTourRow({ deletedAt: "2026-11-20T10:00:00.000Z" }),
      publicTourRow({ agency: { ...publicTourRow().agency, isActive: false } }),
    ];
    for (const row of cases) {
      mockPublicQueries(row);
      const res = await verify(PIN);
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), { error: STAFF_SHARE_UNAVAILABLE_MESSAGE });
      mock.restoreAll();
    }
    mockPublicQueries();
    assert.equal((await verify(PIN, "corto")).statusCode, 404);
  });

  it("verify-pin: límite de 10 intentos cada 10 minutos por IP + token", async () => {
    const { RATE_LIMITS } = await import("../src/shared/security/rate-limits.js");
    assert.equal(RATE_LIMITS.verifyStaffPin.max, 10);
    assert.equal(RATE_LIMITS.verifyStaffPin.timeWindow, 10 * 60 * 1000);

    mockPublicQueries();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push(
        (await verify("0000", "R".repeat(STAFF_SHARE_TOKEN_LENGTH), "10.9.9.9")).statusCode,
      );
    }
    // Sin tour en la base simulada para ese token: 404 las primeras 10 y 429 la 11.ª.
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(404));
    assert.equal(statuses[10], 429);
  });

  it("GET sin X-Staff-Token: solo la puerta del PIN, sin pasajeros ni datos personales", async () => {
    const { findFirst } = mockPublicQueries();
    const res = await get();

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      data: {
        requiresPin: true,
        agency: { name: "Viajes Xalapa", logoPath: "/uploads/logos/a.png" },
        tour: {
          id: TOUR_ID,
          title: "Huasteca Potosina",
          departureDate: "2099-03-10",
          returnDate: "2099-03-12",
          temporalStatus: "PRÓXIMO",
        },
        expiresAt: "2099-03-14T05:59:59.999Z",
      },
    });
    for (const secret of [PHONE_MARIANA, "Mariana", "booking-1", PIN]) {
      assert.equal(res.body.includes(secret), false, secret);
    }
    assert.equal(findFirst.mock.callCount(), 1);
  });

  it("GET sin X-Staff-Token con enlace inválido → 404 (antes que cualquier 401)", async () => {
    mockPublicQueries(null);
    assert.equal((await get()).statusCode, 404);
    assert.equal((await get({ "x-staff-token": "x.y" })).statusCode, 404);
  });

  it("GET con X-Staff-Token inválido, mal formado o de otro enlace → 401 STAFF_TOKEN_INVALID", async () => {
    mockPublicQueries();
    const headers = [
      { "x-staff-token": "basura" },
      { "x-staff-token": "a.b.c" },
      staffHeaders(VALID_TOKEN, "0000"),
      staffHeaders("C".repeat(STAFF_SHARE_TOKEN_LENGTH), PIN),
    ];
    for (const header of headers) {
      const res = await get(header);
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), {
        error: "Tu acceso expiró o el enlace fue actualizado. Ingresa el PIN nuevamente.",
        code: "STAFF_TOKEN_INVALID",
      });
    }
  });

  it("X-Staff-Token vencido (más de 48 h) → 401", async () => {
    mockPublicQueries();
    const { createStaffAccessToken } = await import("../src/shared/security/staff-access-token.js");
    const old = createStaffAccessToken(VALID_TOKEN, PIN, Date.now() - 49 * 3_600_000);
    const res = await get({ "x-staff-token": old.staffAccessToken });
    assert.equal(res.statusCode, 401);
  });

  it("un enlace anterior al PIN (sin PIN guardado) rechaza cualquier acceso", async () => {
    mockPublicQueries(publicTourRow({ staffSharePin: null }));
    const res = await get(staffHeaders(VALID_TOKEN, PIN));
    assert.equal(res.statusCode, 401);
  });

  it("GET con acceso válido: phone, holderPhone, groupKey, currency y bookingBalance", async () => {
    mockPublicQueries();
    const res = await get(staffHeaders(VALID_TOKEN, PIN));

    assert.equal(res.statusCode, 200);
    const passengers = res.json().data.passengers as Record<string, unknown>[];
    const byName = (name: string) => passengers.find((p) => p.fullName === name);
    assert.equal(byName("Diego Ruiz")?.phone, PHONE_DIEGO);
    assert.equal(byName("Diego Ruiz")?.holderPhone, PHONE_MARIANA);
    assert.equal(byName("Ana Beltrán")?.phone, null);
    assert.equal(byName("Ana Beltrán")?.holderPhone, PHONE_ANA);
    for (const p of passengers) {
      assert.equal(p.currency, "MXN");
      assert.equal(p.bookingBalance, 1000);
    }
    // Mismo grupo → misma clave opaca; otra reserva → otra; sin UUIDs ni ids crudos.
    assert.equal(byName("Diego Ruiz")?.groupKey, byName("Mariana Ruiz")?.groupKey);
    assert.notEqual(byName("Ana Beltrán")?.groupKey, byName("Mariana Ruiz")?.groupKey);
    assert.match(String(byName("Ana Beltrán")?.groupKey), /^[A-Za-z0-9_-]{22}$/);

    // Ausencia estricta de datos que el coordinador no debe ver.
    for (const secret of [
      SECRET_EMAIL,
      SECRET_EMERGENCY,
      SECRET_MAGIC_TOKEN,
      "1990-05-05",
      "booking-1",
      "booking-2",
      "trav-mariana",
      "bp-row-mariana",
      "email",
      "birthDate",
      "emergencyContact",
    ]) {
      assert.equal(res.body.includes(secret), false, secret);
    }
  });

  it("GET /boarding y PATCH /boarding exigen el acceso; con acceso válido el PATCH escribe", async () => {
    mockPublicQueries();
    const boarding = `/api/public/staff-share/${VALID_TOKEN}/boarding`;
    const key = buildBoardingKey(VALID_TOKEN, "bp-row-mariana");

    for (const request of [
      { method: "GET", url: boarding },
      { method: "PATCH", url: `${boarding}/${key}`, payload: { boarded: true } },
    ] as const) {
      const res = await app.inject(request);
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().code, "STAFF_TOKEN_INVALID");
    }

    const list = await app.inject({
      method: "GET",
      url: boarding,
      headers: staffHeaders(VALID_TOKEN, PIN),
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().data.passengers.length, 3);

    const updates: Record<string, unknown>[] = [];
    mock.method(db, "update", (() => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return {
          where: () => ({
            returning: async () => [
              {
                bookingPassengerId: "bp-row-mariana",
                travelerId: "t",
                boardedAt: "2099-03-10T12:00:00.000Z",
              },
            ],
          }),
        };
      },
    })) as never);
    const ok = await app.inject({
      method: "PATCH",
      url: `${boarding}/${key}`,
      payload: { boarded: true },
      headers: staffHeaders(VALID_TOKEN, PIN),
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(updates.length, 1);
  });
});
