import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { AGENCY_A, USER_A, chain, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

// El front muestra todo importe como "$1,000.00 MXN|USD" con la moneda real del tour:
// estas respuestas deben enviarla (antes asumían MXN en pantalla).

const TOUR_ID = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const TRAVELER_ID = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";

function magicToken(status: string, paymentStatus: string) {
  return {
    token: "tok",
    numberPassengers: 2,
    tour: {
      id: TOUR_ID,
      title: "Disney Orlando",
      departureDateTime: "2026-12-20",
      currency: "USD",
      price: 1200,
      depositPerPerson: 300,
      boardingPoints: [],
      agency: { id: AGENCY_A, name: "Viajes Xalapa", phone: "+522281234567", bankAccounts: [] },
    },
    booking: {
      id: "booking-1",
      status,
      paymentStatus,
      totalPrice: 2400,
      amountPaid: 0,
      passengers: [
        {
          isTitular: true,
          status: "ACTIVE",
          boardingPoint: null,
          traveler: { fullName: "Ana Torres" },
        },
      ],
      payments: [],
    },
  };
}

describe("Moneda del tour en las respuestas", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  for (const [label, status, paymentStatus, flowState] of [
    ["registro", "AWAITING_REGISTRATION", "PENDING", "PENDING_REGISTRATION"],
    ["instrucciones de pago", "PENDING", "PENDING", "PENDING_PAYMENT"],
  ] as const) {
    it(`Magic Link (${label}): tourInfo.currency`, async () => {
      mock.method(db.query.magicTokens, "findFirst", (async () =>
        magicToken(status, paymentStatus)) as never);

      const res = await app.inject({ method: "GET", url: "/api/magic-tokens/tok/validate" });

      assert.equal(res.statusCode, 200);
      assert.equal(res.json().flowState, flowState);
      assert.equal(res.json().data.tourInfo.currency, "USD");
    });
  }

  it("historial del viajero: moneda por viaje y LTV por divisa (sin mezclar MXN y USD)", async () => {
    mock.method(db.query.travelers, "findFirst", (async () => ({
      id: TRAVELER_ID,
      agencyId: AGENCY_A,
      fullName: "Ana Torres",
    })) as never);
    const row = (over: Record<string, unknown>) => ({
      id: crypto.randomUUID(),
      isTitular: true,
      passengerStatus: "ACTIVE",
      bookingStatus: "CONFIRMED",
      tourTitle: "Tour",
      departureDateTime: "2026-10-01",
      destinationType: "NATIONAL",
      ...over,
    });
    mock.method(db, "select", (() =>
      chain([
        row({ amountPaid: 6000, currency: "MXN" }),
        row({ amountPaid: 1500, currency: "USD" }),
        row({ amountPaid: 500, currency: "USD" }),
        row({ amountPaid: 999, currency: "USD", bookingStatus: "CANCELLED" }), // no suma
        row({ amountPaid: 700, currency: "MXN", isTitular: false }), // acompañante: no suma
      ])) as never);

    const res = await app.inject({
      method: "GET",
      url: `/api/travelers/${TRAVELER_ID}/history`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      body.history.map((h: { currency: string }) => h.currency),
      ["MXN", "USD", "USD", "USD", "MXN"],
    );
    assert.deepEqual(body.metrics.lifetimeValueByCurrency, { MXN: 6000, USD: 2000 });
    assert.deepEqual(Object.keys(body.metrics).sort(), ["lifetimeValueByCurrency", "totalTrips"]);
  });

  it("historial del viajero: cada viaje trae destinationType", async () => {
    mock.method(db.query.travelers, "findFirst", (async () => ({
      id: TRAVELER_ID,
      agencyId: AGENCY_A,
      fullName: "Ana Torres",
    })) as never);
    let projection: Record<string, unknown> = {};
    mock.method(db, "select", ((fields: Record<string, unknown>) => {
      projection = fields;
      return chain([
        {
          id: crypto.randomUUID(),
          isTitular: true,
          passengerStatus: "ACTIVE",
          bookingStatus: "CONFIRMED",
          amountPaid: 0,
          currency: "MXN",
          tourTitle: "Cancún",
          departureDateTime: "2026-10-01",
          returnDate: null,
          cancelledAt: null,
          destinationType: "INTERNATIONAL",
        },
      ]);
    }) as never);

    const res = await app.inject({
      method: "GET",
      url: `/api/travelers/${TRAVELER_ID}/history`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.ok("destinationType" in projection);
    assert.equal(res.json().history[0].destinationType, "INTERNATIONAL");
  });

  const mockTravelerList = (
    travelerRows: { id: string }[],
    statRows: Record<string, unknown>[],
  ) => {
    const projections: Record<string, unknown>[] = [];
    mock.method(db, "select", ((fields: Record<string, unknown>) => {
      projections.push(fields);
      if ("total" in fields) return chain([{ total: travelerRows.length }]);
      if ("travelerId" in fields) return chain(statRows);
      return chain(travelerRows);
    }) as never);
    return projections;
  };

  it("listado de viajeros: agrega los viajes en una sola consulta y devuelve los flags", async () => {
    const OTHER_ID = "00000000-0000-4000-8000-0000000000aa";
    const NONE_ID = "00000000-0000-4000-8000-0000000000bb";
    const projections = mockTravelerList(
      [
        { id: TRAVELER_ID, fullName: "Ana" } as never,
        { id: OTHER_ID, fullName: "Luis" } as never,
        { id: NONE_ID, fullName: "Sin viajes" } as never,
      ],
      [
        {
          travelerId: TRAVELER_ID,
          tripCount: 2,
          hasNationalTrips: true,
          hasInternationalTrips: true,
          nextTourName: "Egipto mágico",
          nextTourDate: "2027-03-27",
        },
        {
          travelerId: OTHER_ID,
          tripCount: 1,
          hasNationalTrips: true,
          hasInternationalTrips: false,
          nextTourName: null,
          nextTourDate: null,
        },
      ],
    );

    const res = await app.inject({
      method: "GET",
      url: "/api/travelers",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    // Una consulta de viajeros, una de estadísticas (no una subconsulta por fila) y el conteo.
    assert.equal(projections.length, 3);
    const statsProjection = projections.find((p) => "travelerId" in p) ?? {};
    for (const key of ["tripCount", "hasNationalTrips", "hasInternationalTrips", "nextTourName"]) {
      assert.ok(key in statsProjection, key);
    }
    const [both, nationalOnly, none] = res.json().data;
    assert.deepEqual(
      [both.tripCount, both.hasNationalTrips, both.hasInternationalTrips, both.nextTourName],
      [2, true, true, "Egipto mágico"],
    );
    assert.deepEqual(
      [nationalOnly.hasNationalTrips, nationalOnly.hasInternationalTrips],
      [true, false],
    );
    // Sin viajes vigentes: ceros y flags falsos, sin reventar ni omitir al viajero.
    assert.deepEqual(
      [none.tripCount, none.hasNationalTrips, none.hasInternationalTrips, none.nextTourName],
      [0, false, false, null],
    );
  });

  it("listado de viajeros: una página vacía no consulta las estadísticas", async () => {
    const projections = mockTravelerList([], []);
    const res = await app.inject({
      method: "GET",
      url: "/api/travelers",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().data, []);
    assert.equal(projections.filter((p) => "travelerId" in p).length, 0);
  });

  it("historial del viajero: estado temporal por viaje con el regreso y la cancelación", async () => {
    mock.method(db.query.travelers, "findFirst", (async () => ({
      id: TRAVELER_ID,
      agencyId: AGENCY_A,
      fullName: "Ana Torres",
    })) as never);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
    const shift = (days: number) => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const row = (over: Record<string, unknown>) => ({
      id: crypto.randomUUID(),
      isTitular: true,
      passengerStatus: "ACTIVE",
      bookingStatus: "CONFIRMED",
      amountPaid: 0,
      currency: "MXN",
      tourTitle: "Tour",
      destinationType: "NATIONAL",
      returnDate: null,
      cancelledAt: null,
      ...over,
    });
    mock.method(db, "select", (() =>
      chain([
        row({ departureDateTime: shift(1) }),
        // Salió hace 3 días y regresa mañana: sigue en curso (antes el front decía "Concluido").
        row({ departureDateTime: shift(-3), returnDate: shift(1) }),
        row({ departureDateTime: shift(-10), returnDate: shift(-8) }),
        row({ departureDateTime: shift(5), cancelledAt: "2026-11-14T10:00:00.000Z" }),
      ])) as never);

    const res = await app.inject({
      method: "GET",
      url: `/api/travelers/${TRAVELER_ID}/history`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      body.history.map((h: { temporalStatus: string }) => h.temporalStatus),
      ["PRÓXIMO", "EN CURSO", "FINALIZADO", "CANCELADO"],
    );
    assert.equal("cancelledAt" in body.history[0], false);
  });

  it("detalle del tour: incluye la moneda del tour", async () => {
    mock.method(db.query.tours, "findFirst", (async () => ({
      id: TOUR_ID,
      agencyId: AGENCY_A,
      title: "Disney Orlando",
      departureDateTime: "2026-12-20",
      currency: "USD",
      boardingPoints: [],
      vehicleId: null,
    })) as never);
    mock.method(db, "select", (() => chain([])) as never);

    const res = await app.inject({
      method: "GET",
      url: `/api/tours/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.currency, "USD");
  });
});
