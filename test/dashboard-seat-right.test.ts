import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { AGENCY_A, USER_A, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

const TOUR_ID = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0";

const tourWithDeposit = (depositPerPerson: number) => ({
  id: TOUR_ID,
  agencyId: AGENCY_A,
  title: "Huasteca Potosina",
  price: 1000,
  depositPerPerson,
  maxCapacity: 20,
  staffCapacity: 2,
  currency: "MXN",
  transportModality: "TRANSPORT_INCLUDED",
  departureDateTime: "2026-12-15",
  vehicle: null,
  agency: { name: "Viajes Xalapa" },
});

/** Reserva de 2 lugares ($2,000) con lo pagado indicado. */
const bookingPaid = (id: string, amountPaid: number) => ({
  id,
  status: "PENDING",
  paymentStatus: amountPaid > 0 ? "PARTIAL" : "PENDING",
  totalPrice: 2000,
  unitPrice: 1000,
  amountPaid,
  createdAt: "2026-11-10T15:00:00.000Z",
  magicToken: { numberPassengers: 2, token: `tok-${id}` },
  payments: [],
  passengers: [
    {
      isTitular: true,
      status: "ACTIVE",
      seatLabel: null,
      boardingPoint: null,
      traveler: {
        id: `trav-${id}`,
        fullName: `Titular ${id}`,
        whatsappPhone: "+522281234567",
        emergencyContactPhone: "+522287654321",
      },
    },
  ],
});

/**
 * El dashboard consulta dos veces las reservas: primero las activas y después las canceladas (para
 * los reembolsos). Este mock responde en ese orden.
 */
function mockBookings(active: unknown[], cancelled: unknown[] = []) {
  let call = 0;
  mock.method(db.query.bookings, "findMany", (async () =>
    call++ === 0 ? active : cancelled) as never);
}

describe("Centro de Control: derecho a asiento por anticipo cubierto", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getDashboard = () =>
    app.inject({
      method: "GET",
      url: `/api/dashboards/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

  it("anticipo $500/persona × 2: $50 no da derecho; $1,000 sí; métrica logística cuenta solo al segundo", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    mockBookings([bookingPaid("b1", 50), bookingPaid("b2", 1000)]);

    const res = await getDashboard();
    const [low, covered] = res.json().travelers;

    assert.equal(res.statusCode, 200);
    assert.equal(low.requiredDeposit, 1000);
    assert.equal(low.hasSeatRight, false);
    assert.equal(covered.hasSeatRight, true);
    assert.equal(res.json().metrics.logistics.total, 2); // solo el grupo b2 (2 lugares)
    // Fecha del apartado para la antigüedad "Apartado hace N h sin pago" (regla 13).
    assert.equal(low.bookedAt, "2026-11-10T15:00:00.000Z");
  });

  it("expone maxCapacity (capacidad total) junto a staffCapacity en la raíz", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    mockBookings([bookingPaid("b1", 0)]);

    const body = (await getDashboard()).json();

    assert.equal(body.maxCapacity, 20);
    assert.equal(body.staffCapacity, 2);
  });

  it("anticipo $0 (regla literal): derecho a asiento sin pagos", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(0)) as never);
    mockBookings([bookingPaid("b1", 0)]);

    const res = await getDashboard();

    assert.equal(res.json().travelers[0].hasSeatRight, true);
  });

  it("ocupación = personas de todas las reservas activas (pagadas o no) / capacidad vendible", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    mockBookings([
      { ...bookingPaid("b1", 0), status: "AWAITING_REGISTRATION" }, // sin pago ni formulario
      bookingPaid("b2", 1000),
    ]);

    const { metrics } = (await getDashboard()).json();

    assert.deepEqual(metrics.occupancy, { max: 18, current: 4 }); // 20 − 2 de staff; 2 + 2
    assert.equal(metrics.revenue.projected, 18 * 1000);
  });

  it("comprobante del operador: cada pasajero trae su punto de abordaje resuelto (ubicación y hora)", async () => {
    const tour = {
      ...tourWithDeposit(0),
      boardingPoints: [{ id: "bp-1", location: "Plaza", time: "06:00" }],
    };
    const booking = bookingPaid("b1", 0);
    booking.passengers[0]!.boardingPoint = "bp-1" as never;
    booking.passengers.push({
      isTitular: false,
      status: "ACTIVE",
      seatLabel: null,
      boardingPoint: "Desconocido" as never,
      traveler: {
        id: "trav-c1",
        fullName: "Acompañante",
        whatsappPhone: "+522281112222",
        emergencyContactPhone: "+522283334444",
      },
    });
    mock.method(db.query.tours, "findFirst", (async () => tour) as never);
    mockBookings([booking]);

    const [titular] = (await getDashboard()).json().travelers;

    assert.deepEqual(titular.boardingPointDetails, { location: "Plaza", time: "06:00" });
    assert.equal(titular.companions[0].boardingPointDetails, null);
  });

  it("isMinor por acompañante: CHILD o < 18 por fecha; sin fecha cuenta como adulto (sin enviar la fecha)", async () => {
    const booking = bookingPaid("b1", 0);
    const companion = (id: string, passengerType: string, birthDate: string | null) => ({
      isTitular: false,
      status: "ACTIVE",
      seatLabel: null,
      boardingPoint: null,
      passengerType,
      traveler: { id, fullName: id, whatsappPhone: null, birthDate },
    });
    booking.passengers.push(
      companion("adulto-sin-fecha", "ADULT", null) as never,
      companion("adulto-mayor", "ADULT", "1990-01-01") as never,
      companion("adulto-marcado-menor", "ADULT", "2015-01-01") as never,
      companion("nino", "CHILD", null) as never,
    );
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(0)) as never);
    mockBookings([booking]);

    const [titular] = (await getDashboard()).json().travelers;

    assert.deepEqual(
      titular.companions.map((c: { id: string; isMinor: boolean }) => [c.id, c.isMinor]),
      [
        ["adulto-sin-fecha", false],
        ["adulto-mayor", false],
        ["adulto-marcado-menor", true],
        ["nino", true],
      ],
    );
    assert.ok(!JSON.stringify(titular.companions).includes("birthDate"));
  });
});

describe("Centro de Control: retenciones por bajas y saldo a devolver (FLUJO-RES-004)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getDashboard = () =>
    app.inject({
      method: "GET",
      url: `/api/dashboards/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

  const ledgerPayment = (id: string, type: string, amount: number, extra = {}) => ({
    id,
    type,
    amount,
    voidedPaymentId: null,
    method: "TRANSFER",
    createdAt: "2026-11-20T10:00:00.000Z",
    referenceInfo: null,
    createdByUser: { fullName: "Operador" },
    collectedCurrency: null,
    collectedAmount: null,
    exchangeRate: null,
    ...extra,
  });

  it("cada titular trae el libro (`ledger`), `retainedPenaltyTotal` y `refundableSurplus`", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    // A: 2 lugares a $1,000, una baja con $250 retenidos (cargo) y $3,000 abonados.
    // B: 2 lugares sin bajas, $500 abonados.
    mockBookings([
      {
        ...bookingPaid("a", 3000),
        totalPrice: 2250,
        paymentStatus: "PAID",
        payments: [ledgerPayment("pa", "PAYMENT", 3000)],
        charges: [
          {
            id: "ch-1",
            type: "CANCELLATION_RETENTION",
            amount: 250,
            collectedMxnEquivalent: null,
            reason: "Baja tardía",
            createdAt: "2026-11-21T10:00:00.000Z",
            voidedAt: null,
            createdByUser: { fullName: "Operador" },
            bookingPassenger: { id: "bp-x", traveler: { fullName: "Pedro" } },
          },
        ],
      },
      { ...bookingPaid("b", 500), payments: [ledgerPayment("pb", "PAYMENT", 500)] },
    ]);

    const body = (await getDashboard()).json();
    const [a, b] = body.travelers;
    assert.equal(a.retainedPenaltyTotal, 250);
    assert.equal(a.refundableSurplus, 750);
    assert.equal(a.balance, 0);
    assert.deepEqual(a.ledger, {
      seats: 2,
      unitPrice: 1000,
      baseActive: 2000,
      charges: [
        {
          id: "ch-1",
          type: "CANCELLATION_RETENTION",
          amount: 250,
          mxnEquivalent: null,
          reason: "Baja tardía",
          passengerName: "Pedro",
          createdAt: "2026-11-21T10:00:00.000Z",
          createdBy: "Operador",
          voidedAt: null,
        },
      ],
      chargesTotal: 250,
      totalObligation: 2250,
      netPaid: 3000,
      balance: -750,
      refundableSurplus: 750,
    });
    assert.equal(b.retainedPenaltyTotal, 0);
    assert.equal(b.refundableSurplus, 0);
    assert.equal(b.ledger.balance, 1500);
    // Corte de caja del tour: obligaciones separadas de la caja.
    assert.deepEqual(body.metrics.cashSummary, {
      seatObligations: 4000,
      retentionCharges: 250,
      paymentsIn: 3500,
      refundsOut: 0,
      netCollected: 3500,
      mxn: null,
    });
  });

  it("anulaciones: `type: VOID` + `voidedPaymentId`; el abono anulado no cuenta en caja", async () => {
    mock.method(db.query.tours, "findFirst", (async () => ({
      ...tourWithDeposit(500),
      currency: "USD",
    })) as never);
    const mxn = (collectedAmount: number) => ({
      collectedCurrency: "MXN",
      collectedAmount,
      exchangeRate: 19.3,
    });
    mockBookings([
      {
        ...bookingPaid("a", 500),
        payments: [
          ledgerPayment("v1", "VOID", -200, { voidedPaymentId: "p2", ...mxn(-3860) }),
          ledgerPayment("p2", "PAYMENT", 200, mxn(3860)),
          ledgerPayment("p1", "PAYMENT", 500, mxn(9650)),
        ],
        charges: [],
      },
    ]);

    const body = (await getDashboard()).json();
    const [a] = body.travelers;
    const voidRow = a.payments.find((p: { id: string }) => p.id === "v1");
    assert.equal(voidRow.type, "VOID");
    assert.equal(voidRow.voidedPaymentId, "p2");
    assert.equal(a.ledger.netPaid, 500);
    assert.equal(body.metrics.cashSummary.paymentsIn, 500);
    assert.deepEqual(body.metrics.cashSummary.mxn, {
      retentionCharges: 0,
      paymentsIn: 9650,
      refundsOut: 0,
      netCollected: 9650,
    });
  });

  it("la referencia capturada llega en el abono correcto (MXN y USD)", async () => {
    const payment = (id: string, referenceInfo: string | null, extra = {}) => ({
      id,
      amount: 100,
      method: "CASH",
      type: "PAYMENT",
      createdAt: `2026-11-2${id.length}T10:00:00.000Z`,
      referenceInfo,
      createdByUser: { fullName: "Operador" },
      collectedCurrency: null,
      collectedAmount: null,
      exchangeRate: null,
      ...extra,
    });
    for (const currency of ["MXN", "USD"] as const) {
      const usdExtra =
        currency === "USD"
          ? { collectedCurrency: "MXN", collectedAmount: 1930, exchangeRate: 19.3 }
          : {};
      mock.method(db.query.tours, "findFirst", (async () => ({
        ...tourWithDeposit(0),
        currency,
      })) as never);
      mockBookings([
        {
          ...bookingPaid("r", 200),
          payments: [payment("p1", "Recibo 42", usdExtra), payment("p22", null, usdExtra)],
        },
      ]);
      const [row] = (await getDashboard()).json().travelers;
      const byId = new Map(
        row.payments.map((p: { id: string; referenceInfo: string | null }) => [
          p.id,
          p.referenceInfo,
        ]),
      );
      assert.equal(byId.get("p1"), "Recibo 42", currency);
      assert.equal(byId.get("p22"), null, currency);
      mock.restoreAll();
    }
  });
});

describe("Centro de Control: tour cancelado y reembolsos (decisión del PM, 2026-11-14)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getDashboard = () =>
    app.inject({
      method: "GET",
      url: `/api/dashboards/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

  const cancelledBooking = (
    id: string,
    amountPaid: number,
    payments: { type: string; amount: number; referenceInfo?: string | null }[],
    totalPrice = 0,
  ) => ({
    ...bookingPaid(id, amountPaid),
    status: "CANCELLED",
    totalPrice,
    traveler: { id: `trav-${id}`, fullName: `Titular ${id}`, whatsappPhone: "+522281234567" },
    payments: payments.map((payment, i) => ({
      id: `pay-${id}-${i}`,
      method: "TRANSFER",
      createdAt: "2026-11-10T15:00:00.000Z",
      referenceInfo: null,
      collectedCurrency: null,
      collectedAmount: null,
      exchangeRate: null,
      createdByUser: null,
      ...payment,
    })),
  });

  it("tour cancelado: trae el motivo y la nota interna, y la lista de reembolsos", async () => {
    mock.method(db.query.tours, "findFirst", (async () => ({
      ...tourWithDeposit(500),
      cancelledAt: "2026-11-14T10:00:00.000Z",
      cancellationReason: "WEATHER",
      cancellationNote: "Pronóstico de tormenta",
    })) as never);
    mockBookings(
      [],
      [
        // Pagó $2,000 y aún no se le devuelve nada.
        cancelledBooking("b1", 2000, [{ type: "PAYMENT", amount: 2000 }]),
        // Pagó $1,500 y ya se le devolvió todo (SPEI con referencia, no es una anulación).
        cancelledBooking("b2", 0, [
          { type: "PAYMENT", amount: 1500 },
          { type: "REFUND", amount: -1500, referenceInfo: "SPEI devolución por clima Ref: 98123" },
        ]),
        // Apartó sin pagar: no aparece en reembolsos.
        cancelledBooking("b3", 0, []),
      ],
    );

    const body = (await getDashboard()).json();

    assert.equal(body.temporalStatus, "CANCELADO");
    assert.deepEqual(body.cancellation, {
      cancelledAt: "2026-11-14T10:00:00.000Z",
      reason: "WEATHER",
      note: "Pronóstico de tormenta",
    });
    assert.deepEqual(
      body.refunds.map((r: Record<string, unknown>) => [
        r.fullName,
        r.paidAmount,
        r.refundedAmount,
        r.refundableAmount,
        r.refundStatus,
      ]),
      [
        ["Titular b1", 2000, 0, 2000, "PENDING"],
        ["Titular b2", 1500, 1500, 0, "COMPLETED"],
      ],
    );
    assert.equal(body.travelers.length, 0);
  });

  it("cancelación del cliente (tour no cancelado): no hay reembolsos, la agencia retiene lo abonado", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    const findMany = mock.method(db.query.bookings, "findMany", (async () => []) as never);

    const body = (await getDashboard()).json();

    assert.deepEqual(body.refunds, []);
    assert.equal(findMany.mock.callCount(), 1); // ni siquiera consulta las canceladas
  });

  it("una anulación (VOID) no cuenta como devolución al cliente", async () => {
    mock.method(db.query.tours, "findFirst", (async () => ({
      ...tourWithDeposit(500),
      cancelledAt: "2026-11-14T10:00:00.000Z",
      cancellationReason: "WEATHER",
      cancellationNote: null,
    })) as never);
    const booking = cancelledBooking("b1", 1000, [
      { type: "PAYMENT", amount: 1000 },
      { type: "PAYMENT", amount: 300 },
      { type: "VOID", amount: -300, referenceInfo: "Anulación: Error de captura" },
    ]);
    Object.assign(booking.payments[2]!, { voidedPaymentId: booking.payments[1]!.id });
    mockBookings([], [booking]);

    const [refund] = (await getDashboard()).json().refunds;

    assert.equal(refund.paidAmount, 1000);
    assert.equal(refund.refundedAmount, 0);
    assert.equal(refund.refundableAmount, 1000);
  });
});

describe("Centro de Control: reservas canceladas por el cliente (filtro «Canceladas»)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getDashboard = () =>
    app.inject({
      method: "GET",
      url: `/api/dashboards/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

  /** Reserva de 2 lugares cancelada por el cliente con "Sin Devolución" ($1,500 retenidos). */
  const clientCancelled = () => {
    const booking = bookingPaid("bc", 1500);
    return {
      ...booking,
      status: "CANCELLED",
      paymentStatus: "PAID",
      totalPrice: 1500,
      payments: [
        {
          id: "p1",
          type: "PAYMENT",
          method: "CASH",
          amount: 1500,
          createdAt: "2026-11-11T00:00:00.000Z",
        },
      ],
      passengers: booking.passengers.map((p) => ({ ...p, status: "CANCELLED" })),
    };
  };

  it("van aparte (`cancelledTravelers`) y no cuentan para ocupación, asientos ni ingresos", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    mockBookings([bookingPaid("b1", 1000), clientCancelled()]);

    const body = (await getDashboard()).json();

    assert.deepEqual(
      body.travelers.map((t: { bookingId: string }) => t.bookingId),
      ["b1"],
    );
    assert.equal(body.cancelledTravelers.length, 1);
    const [cancelled] = body.cancelledTravelers;
    assert.equal(cancelled.bookingId, "bc");
    assert.equal(cancelled.bookingStatus, "CANCELLED");
    assert.equal(cancelled.hasSeatRight, false);
    assert.equal(cancelled.paidAmount, 1500);
    assert.equal(cancelled.balance, 0);
    assert.equal(cancelled.payments.length, 1); // para poder anular un abono mal capturado
    assert.equal(body.metrics.occupancy.current, 2); // solo b1
    assert.equal(body.metrics.logistics.total, 2);
    assert.equal(body.metrics.revenue.collected, 1000);
  });

  it("si la agencia canceló el tour, sus canceladas van en `refunds`, no aquí", async () => {
    mock.method(db.query.tours, "findFirst", (async () => ({
      ...tourWithDeposit(500),
      cancelledAt: "2026-11-14T10:00:00.000Z",
      cancellationReason: "WEATHER",
      cancellationNote: null,
    })) as never);
    mockBookings([clientCancelled()], []);

    const body = (await getDashboard()).json();
    assert.deepEqual(body.cancelledTravelers, []);
  });
});

describe("Centro de Control: `formStatus` se deriva de la reserva, no del viajero", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const getDashboard = () =>
    app.inject({
      method: "GET",
      url: `/api/dashboards/${TOUR_ID}`,
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

  /** Acompañante activo sin contacto de emergencia guardado en el CRM. */
  const companionWithoutEmergency = (bookingId: string) => ({
    isTitular: false,
    status: "ACTIVE",
    seatLabel: null,
    boardingPoint: null,
    traveler: {
      id: `comp-${bookingId}`,
      fullName: `Acompañante ${bookingId}`,
      whatsappPhone: null,
      emergencyContactPhone: null,
    },
  });

  it("cliente frecuente (con contacto de emergencia) que vuelve a apartar → PENDING", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    mockBookings([
      { ...bookingPaid("b1", 0), status: "AWAITING_REGISTRATION", privacyNoticeAcceptedAt: null },
    ]);

    const body = (await getDashboard()).json();
    const [titular] = body.travelers;
    assert.equal(titular.formStatus, "PENDING");
  });

  for (const status of ["PENDING", "CONFIRMED"] as const) {
    it(`reserva ${status} con titular y acompañante sin contacto de emergencia → COMPLETED`, async () => {
      mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
      const booking = bookingPaid("b1", status === "CONFIRMED" ? 1000 : 0);
      mockBookings([
        {
          ...booking,
          status,
          privacyNoticeAcceptedAt: "2026-11-20T10:00:00.000Z",
          passengers: [
            {
              ...booking.passengers[0],
              traveler: { ...booking.passengers[0]!.traveler, emergencyContactPhone: null },
            },
            companionWithoutEmergency("b1"),
          ],
        },
      ]);

      const body = (await getDashboard()).json();
      const [titular] = body.travelers;
      assert.equal(titular.formStatus, "COMPLETED");
      assert.equal(titular.companions.length, 1);
      assert.equal(titular.companions[0].formStatus, "COMPLETED");
    });
  }

  it("reserva cancelada por el cliente: registrada si aceptó el aviso de privacidad", async () => {
    mock.method(db.query.tours, "findFirst", (async () => tourWithDeposit(500)) as never);
    const cancelled = (id: string, privacyNoticeAcceptedAt: string | null) => {
      const booking = bookingPaid(id, 0);
      return {
        ...booking,
        status: "CANCELLED",
        privacyNoticeAcceptedAt,
        passengers: booking.passengers.map((p) => ({ ...p, status: "CANCELLED" })),
      };
    };
    mockBookings([cancelled("bc1", "2026-11-20T10:00:00.000Z"), cancelled("bc2", null)]);

    const body = (await getDashboard()).json();
    const byId = new Map(
      body.cancelledTravelers.map((t: { bookingId: string; formStatus: string }) => [
        t.bookingId,
        t.formStatus,
      ]),
    );
    assert.equal(byId.get("bc1"), "COMPLETED");
    assert.equal(byId.get("bc2"), "PENDING");
  });
});
