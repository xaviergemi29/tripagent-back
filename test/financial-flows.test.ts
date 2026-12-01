import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AGENCY_A,
  AGENCY_B,
  USER_A,
  createTestApp,
  sessionCookie,
  type TestApp,
} from "./helpers.js";
import { createFakeLedgerDb, type FakeStore } from "./fake-ledger-db.js";
import { sumOccupiedSeats } from "../src/shared/utils/booking-rules.util.js";
import { derivePaymentStatus } from "../src/shared/utils/payment-status.util.js";

/**
 * Flujos de dinero y de grupo de punta a punta (ruta → servicio → "base" en memoria), 2026-11-17:
 * 1. Abono · 2. Anulación de un abono · 3. Cancelación de la reserva · 4. Baja de un acompañante.
 * Cada caso revisa la reserva, sus pasajeros, el libro de pagos y los lugares ocupados, y que un
 * rechazo no escriba nada (ni deje actualizaciones parciales).
 *
 * Escenario base: tour de $1,000 por persona con anticipo de $300 por persona. Reserva de 3 lugares
 * ($3,000; anticipo requerido $900) con titular (asiento 1) y dos acompañantes (asiento 2 y sin
 * asiento), formulario lleno (PENDING) y sin pagos.
 */

const TOUR = randomUUID();
const BOOKING = randomUUID();
const OTHER_BOOKING = randomUUID();
const TITULAR = randomUUID();
const COMPANION_1 = randomUUID();
const COMPANION_2 = randomUUID();
const OTHER_TITULAR = randomUUID();

interface ScenarioOptions {
  /** Lugares apartados (magicToken.numberPassengers). */
  seats?: number;
  /** Acompañantes registrados (activos) además del titular. */
  companions?: string[];
  /** Abonos previos (positivos) o reembolsos (negativos, type REFUND). */
  ledger?: { amount: number; type?: "PAYMENT" | "REFUND"; referenceInfo?: string }[];
  status?: string;
  totalPrice?: number;
  tourCancelled?: boolean;
  /** Precio pactado por lugar guardado en la reserva. */
  unitPrice?: number;
  /** Precio ACTUAL del tour (puede haber cambiado después de apartar). */
  tourPrice?: number;
  /** Anticipo por persona del tour (por defecto $300). */
  depositPerPerson?: number;
  /** Moneda del tour (por defecto MXN). */
  tourCurrency?: "MXN" | "USD";
  /** Datos del primer acompañante (promoción de titular). */
  companionPhone?: string;
  companionType?: "ADULT" | "CHILD";
  companionBirthDate?: string | null;
}

function scenario({
  seats = 3,
  companions = [COMPANION_1, COMPANION_2],
  ledger = [],
  status = "PENDING",
  unitPrice = 1000,
  totalPrice = unitPrice * seats,
  tourCancelled = false,
  tourPrice = 1000,
  depositPerPerson = 300,
  tourCurrency = "MXN",
  companionPhone = "+522282222222",
  companionType = "ADULT",
  companionBirthDate = null,
}: ScenarioOptions = {}) {
  const payments = ledger.map((entry) => ({
    id: randomUUID(),
    agencyId: AGENCY_A,
    bookingId: BOOKING,
    amount: entry.amount,
    type: entry.type ?? "PAYMENT",
    method: "TRANSFER",
    currency: "MXN",
    referenceInfo: entry.referenceInfo ?? null,
  }));
  const amountPaid = payments.reduce((sum, p) => sum + p.amount, 0);
  const passenger = (travelerId: string, isTitular: boolean, seatLabel: string | null) => ({
    id: randomUUID(),
    bookingId: BOOKING,
    travelerId,
    isTitular,
    status: "ACTIVE",
    seatLabel,
    passengerType: travelerId === COMPANION_1 ? companionType : "ADULT",
    // Datos del viajero que lee la promoción de titular (la base simulada no tiene `travelers`).
    whatsappPhone: travelerId === COMPANION_1 ? companionPhone : "+522281111111",
    birthDate: travelerId === COMPANION_1 ? companionBirthDate : null,
  });

  const store: FakeStore = {
    tours: [
      {
        id: TOUR,
        agencyId: AGENCY_A,
        price: tourPrice,
        depositPerPerson,
        currency: tourCurrency,
        cancelledAt: tourCancelled ? "2026-11-14T10:00:00.000Z" : null,
      },
    ],
    bookings: [
      {
        id: BOOKING,
        agencyId: AGENCY_A,
        tourId: TOUR,
        travelerId: TITULAR,
        status,
        paymentStatus: derivePaymentStatus({ amountPaid, totalPrice }),
        totalPrice,
        unitPrice,
        amountPaid,
        deletedAt: null,
      },
      // Otra reserva del mismo tour: ninguna operación debe tocarla.
      {
        id: OTHER_BOOKING,
        agencyId: AGENCY_A,
        tourId: TOUR,
        travelerId: OTHER_TITULAR,
        status: "CONFIRMED",
        paymentStatus: "PAID",
        totalPrice: 1000,
        unitPrice: 1000,
        amountPaid: 1000,
        deletedAt: null,
      },
    ],
    bookingPassengers: [
      passenger(TITULAR, true, "1"),
      ...companions.map((id, index) => passenger(id, false, index === 0 ? "2" : null)),
      { ...passenger(OTHER_TITULAR, true, "9"), bookingId: OTHER_BOOKING },
    ],
    magicTokens: [
      { id: randomUUID(), bookingId: BOOKING, numberPassengers: seats, token: "tok-original" },
      { id: randomUUID(), bookingId: OTHER_BOOKING, numberPassengers: 1 },
    ],
    payments,
  };
  return createFakeLedgerDb(store);
}

/** Escenario del libro contable: tour de $100 con anticipo de $50, titular + 1 acompañante. */
const small = (options: ScenarioOptions = {}) =>
  scenario({
    seats: 2,
    companions: [COMPANION_1],
    unitPrice: 100,
    tourPrice: 100,
    depositPerPerson: 50,
    ...options,
  });

/** Lugares ocupados del tour con la misma regla que el cupo (regla 12): reservas no canceladas. */
function occupiedSeats(fake: ReturnType<typeof scenario>): number {
  const rows = fake.store.bookings
    .filter((b) => b.status !== "CANCELLED" && !b.deletedAt)
    .map((b) => ({
      totalPrice: Number(b.totalPrice),
      numberPassengers: fake.token(String(b.id))?.numberPassengers as number,
    }));
  return sumOccupiedSeats(rows, 1000);
}

/** Copia de lo que nunca debe cambiar al operar sobre BOOKING. */
function snapshotOtherBooking(fake: ReturnType<typeof scenario>) {
  return structuredClone({
    booking: fake.booking(OTHER_BOOKING),
    passenger: fake.passenger(OTHER_BOOKING, OTHER_TITULAR),
    token: fake.token(OTHER_BOOKING),
  });
}

describe("Flujos financieros y de grupo (de punta a punta)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const cookies = () => sessionCookie(app, AGENCY_A, USER_A);

  const pay = (amount: number, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST",
      url: `/api/payments/${BOOKING}/payments`,
      cookies: cookies(),
      payload: { amount, method: "TRANSFER", currency: "MXN", ...extra },
    });

  const voidPayment = (paymentId: string) =>
    app.inject({
      method: "POST",
      url: `/api/payments/${BOOKING}/payments/${paymentId}/void`,
      cookies: cookies(),
      payload: { reason: "Error de captura" },
    });

  const cancelFull = (payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/api/bookings/${BOOKING}/cancel-full`,
      cookies: cookies(),
      payload,
    });

  const drop = (travelerId: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "PATCH",
      url: `/api/bookingPassengers/${BOOKING}/passengers/${travelerId}/cancel`,
      cookies: cookies(),
      payload,
    });

  const promote = (travelerId: string) =>
    app.inject({
      method: "PATCH",
      url: `/api/bookings/${BOOKING}/titular`,
      cookies: cookies(),
      payload: { travelerId },
    });

  const voidCharge = (chargeId: string) =>
    app.inject({
      method: "POST",
      url: `/api/bookings/${BOOKING}/charges/${chargeId}/void`,
      cookies: cookies(),
      payload: { reason: "Captura equivocada" },
    });

  const refundBody = (amount: number, extra: Record<string, unknown> = {}) => ({
    amount,
    method: "TRANSFER",
    ...extra,
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("1. Abono", () => {
    it("registra el movimiento y actualiza pagado, saldo y estado de pago (PARTIAL)", async () => {
      const fake = scenario();
      const res = await pay(500);

      assert.equal(res.statusCode, 201);
      const ledger = fake.paymentsOf(BOOKING);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0]!.amount, 500);
      assert.equal(ledger[0]!.type, "PAYMENT");
      assert.equal(fake.booking(BOOKING).amountPaid, 500);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PARTIAL");
      assert.deepEqual(res.json().data.bookingBalance, {
        totalPrice: 3000,
        amountPaid: 500,
        remainingBalance: 2500,
        paymentStatus: "PARTIAL",
      });
      // Abajo del anticipo requerido ($900): la reserva sigue PENDING.
      assert.equal(fake.booking(BOOKING).status, "PENDING");
    });

    it("al cubrir el anticipo la reserva pasa a CONFIRMED; al liquidar, PAID con saldo $0", async () => {
      const fake = scenario();
      await pay(500);
      await pay(400);
      assert.equal(fake.booking(BOOKING).status, "CONFIRMED");
      assert.equal(fake.booking(BOOKING).paymentStatus, "PARTIAL");

      const res = await pay(2100);
      assert.equal(fake.booking(BOOKING).amountPaid, 3000);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PAID");
      assert.equal(res.json().data.bookingBalance.remainingBalance, 0);
      assert.equal(fake.paymentsOf(BOOKING).length, 3);
    });

    it("no toca a los pasajeros, sus asientos, el tamaño del grupo ni otras reservas", async () => {
      const fake = scenario();
      const passengersBefore = structuredClone(
        fake.store.bookingPassengers.filter((p) => p.bookingId === BOOKING),
      );
      const other = snapshotOtherBooking(fake);
      const occupiedBefore = occupiedSeats(fake);

      await pay(900);

      assert.deepEqual(
        fake.store.bookingPassengers.filter((p) => p.bookingId === BOOKING),
        passengersBefore,
      );
      assert.equal(fake.token(BOOKING).numberPassengers, 3);
      assert.equal(occupiedSeats(fake), occupiedBefore);
      assert.deepEqual(snapshotOtherBooking(fake), other);
    });

    it("monto 0 o negativo → 400 sin escribir", async () => {
      const fake = scenario();
      for (const amount of [0, -100]) {
        const res = await pay(amount);
        assert.equal(res.statusCode, 400);
      }
      assert.equal(fake.writes.length, 0);
      assert.equal(fake.booking(BOOKING).amountPaid, 0);
    });

    it("reserva de otra agencia → 404 sin escribir", async () => {
      const fake = scenario();
      const res = await app.inject({
        method: "POST",
        url: `/api/payments/${BOOKING}/payments`,
        cookies: sessionCookie(app, AGENCY_B, USER_A),
        payload: { amount: 500, method: "TRANSFER" },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(fake.writes.length, 0);
    });

    it("tour cancelado por la agencia → abono 409 sin escribir", async () => {
      const fake = scenario({ tourCancelled: true, status: "CANCELLED", totalPrice: 0 });
      const res = await pay(500);
      assert.equal(res.statusCode, 409);
      assert.equal(fake.writes.length, 0);
    });

    it("reembolso en un tour que la agencia no canceló → 409 sin escribir", async () => {
      const fake = scenario({ ledger: [{ amount: 900 }] });
      const res = await pay(100, { type: "REFUND" });
      assert.equal(res.statusCode, 409);
      assert.equal(fake.writes.length, 0);
      assert.equal(fake.booking(BOOKING).amountPaid, 900);
    });

    it("abono mayor al saldo pendiente → 400 con el saldo en el mensaje, sin escribir", async () => {
      // Le faltan $500 y se teclea $5,000 (decisión del usuario, 2026-11-17: antes se aceptaba).
      const fake = scenario({ ledger: [{ amount: 2500 }] });
      const res = await pay(5000);
      assert.equal(res.statusCode, 400);
      assert.equal(
        res.json().error,
        "El abono no puede superar el saldo pendiente de $500.00 MXN.",
      );
      assert.equal(fake.writes.length, 0);
      assert.equal(fake.booking(BOOKING).amountPaid, 2500);
    });

    it("abono exactamente igual al saldo pendiente → se acepta y liquida", async () => {
      const fake = scenario({ ledger: [{ amount: 2500 }] });
      const res = await pay(500);
      assert.equal(res.statusCode, 201);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PAID");
    });

    it("reserva ya liquidada: cualquier abono → 400 (saldo pendiente $0.00)", async () => {
      const fake = scenario({ ledger: [{ amount: 3000 }] });
      const res = await pay(1);
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /saldo pendiente de \$0\.00 MXN/);
      assert.equal(fake.writes.length, 0);
    });

    it("type VOID no se captura por el endpoint de abonos → 400 sin escribir", async () => {
      const fake = scenario();
      const res = await pay(100, { type: "VOID" });
      assert.equal(res.statusCode, 400);
      assert.equal(fake.writes.length, 0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("1b. Tours en USD (RB-PAG-004)", () => {
    const usd = (extra: Record<string, unknown> = {}) =>
      pay(259.07, {
        currency: "USD",
        collectedAmount: 5000,
        collectedCurrency: "MXN",
        exchangeRate: 19.3,
        ...extra,
      });

    it("guarda exactamente los USD, los pesos y el tipo de cambio enviados (sin recalcular)", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      // Ajuste manual de centavos: 5,000 / 19.30 = 259.07, pero la agencia acreditó 260.00.
      const res = await usd({ amount: 260 });

      assert.equal(res.statusCode, 201);
      const [entry] = fake.paymentsOf(BOOKING);
      assert.equal(entry!.amount, 260);
      assert.equal(entry!.currency, "USD");
      assert.equal(entry!.collectedAmount, 5000);
      assert.equal(entry!.collectedCurrency, "MXN");
      assert.equal(entry!.exchangeRate, 19.3);
      assert.equal(fake.booking(BOOKING).amountPaid, 260);
    });

    it("sin moneda de lo cobrado, la guarda como MXN", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      const res = await usd({ collectedCurrency: undefined });
      assert.equal(res.statusCode, 201);
      assert.equal(fake.paymentsOf(BOOKING)[0]!.collectedCurrency, "MXN");
    });

    it("400 sin los pesos o sin el tipo de cambio, sin escribir", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      for (const missing of ["collectedAmount", "exchangeRate"]) {
        const res = await usd({ [missing]: undefined });
        assert.equal(res.statusCode, 400, missing);
        assert.match(res.json().error, /monto en pesos \(MXN\) y el tipo de cambio/);
      }
      assert.equal(fake.paymentsOf(BOOKING).length, 0);
    });

    it("400 si lo cobrado no está en pesos", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      const res = await usd({ collectedCurrency: "USD" });
      assert.equal(res.statusCode, 400);
      assert.equal(fake.paymentsOf(BOOKING).length, 0);
    });

    it("400 con más de 4 decimales en el tipo de cambio o más de 2 en los pesos", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      assert.equal((await usd({ exchangeRate: 19.35401 })).statusCode, 400);
      assert.equal((await usd({ collectedAmount: 5000.555 })).statusCode, 400);
      assert.equal((await usd({ exchangeRate: 19.354 })).statusCode, 201);
      assert.equal(fake.paymentsOf(BOOKING).length, 1);
    });

    it("400 si la moneda del movimiento no es la del tour (en ambos sentidos)", async () => {
      const usdTour = scenario({ tourCurrency: "USD" });
      const res = await usd({ currency: "MXN" });
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /no coincide con la del tour \(USD\)/);
      assert.equal(usdTour.paymentsOf(BOOKING).length, 0);

      const mxnTour = scenario();
      const res2 = await pay(500, { currency: "USD" });
      assert.equal(res2.statusCode, 400);
      assert.equal(mxnTour.paymentsOf(BOOKING).length, 0);
    });

    it("el tope del saldo pendiente se aplica a los USD finales", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      const res = await usd({ amount: 3000.01, collectedAmount: 57900.19 });
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /saldo pendiente de \$3,000\.00 USD/);
      assert.equal(fake.paymentsOf(BOOKING).length, 0);
    });

    it("un tour en MXN sigue igual: sin pesos ni tipo de cambio", async () => {
      const fake = scenario();
      const res = await pay(500);
      assert.equal(res.statusCode, 201);
      const [entry] = fake.paymentsOf(BOOKING);
      assert.equal(entry!.collectedAmount, null);
      assert.equal(entry!.collectedCurrency, null);
      assert.equal(entry!.exchangeRate, null);
    });
  });

  describe("1c. Referencia del abono (MXN y USD)", () => {
    it("MXN: guarda la referencia capturada, cualquier método (también efectivo)", async () => {
      const fake = scenario();
      await pay(500, { referenceInfo: "SPEI 123456" });
      await pay(100, { method: "CASH", referenceInfo: "Recibo 42" });
      const [transfer, cash] = fake.paymentsOf(BOOKING);
      assert.equal(transfer!.referenceInfo, "SPEI 123456");
      assert.equal(cash!.referenceInfo, "Recibo 42");
    });

    it("USD: guarda la referencia junto con pesos y tipo de cambio", async () => {
      const fake = scenario({ tourCurrency: "USD" });
      const res = await pay(259.07, {
        currency: "USD",
        collectedAmount: 5000,
        exchangeRate: 19.3,
        referenceInfo: "  SPEI USD-77  ",
      });
      assert.equal(res.statusCode, 201);
      assert.equal(fake.paymentsOf(BOOKING)[0]!.referenceInfo, "SPEI USD-77");
    });

    it("reembolso (MXN y USD): la referencia SPEI se guarda en el egreso", async () => {
      for (const tourCurrency of ["MXN", "USD"] as const) {
        const fake = scenario({ tourCurrency, ledger: [{ amount: 3000 }] });
        // Saldo a devolver $1,000: la baja transfiere lo abonado a la reserva ($2,000).
        await drop(COMPANION_1, { resolutionType: "TRANSFER_TO_BOOKING" });
        const extra =
          tourCurrency === "USD"
            ? { currency: "USD", collectedAmount: 1930, exchangeRate: 19.3 }
            : {};
        const res = await pay(100, { type: "REFUND", referenceInfo: "SPEI DEV-1", ...extra });
        assert.equal(res.statusCode, 201, tourCurrency);
        const refund = fake.paymentsOf(BOOKING).find((p) => p.type === "REFUND");
        assert.equal(refund!.referenceInfo, "SPEI DEV-1");
        assert.equal(refund!.amount, -100);
      }
    });
  });

  describe("2. Anulación de un abono (contra-asiento VOID)", () => {
    it("crea un VOID ligado al abono, recalcula pagado y estado, y la reserva vuelve a PENDING", async () => {
      const fake = scenario();
      await pay(500);
      await pay(400);
      assert.equal(fake.booking(BOOKING).status, "CONFIRMED");
      const second = fake.paymentsOf(BOOKING)[1]!;

      const res = await voidPayment(String(second.id));

      assert.equal(res.statusCode, 200);
      const ledger = fake.paymentsOf(BOOKING);
      assert.equal(ledger.length, 3);
      const voidEntry = ledger[2]!;
      assert.equal(voidEntry.type, "VOID");
      assert.equal(voidEntry.voidedPaymentId, second.id);
      assert.equal(voidEntry.amount, -400);
      assert.ok(!String(voidEntry.referenceInfo).includes("(Ref:"));
      // El abono original no se borra ni se modifica (libro de solo inserción).
      assert.equal(ledger[1]!.amount, 400);
      assert.equal(fake.booking(BOOKING).amountPaid, 500);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PARTIAL");
      assert.equal(fake.booking(BOOKING).status, "PENDING");
    });

    it("anular dos veces el mismo abono → 409 sin un segundo contra-asiento", async () => {
      const fake = scenario({ ledger: [{ amount: 500 }] });
      const [payment] = fake.paymentsOf(BOOKING);
      assert.equal((await voidPayment(String(payment!.id))).statusCode, 200);
      const writesAfterFirst = fake.writes.length;

      const res = await voidPayment(String(payment!.id));

      assert.equal(res.statusCode, 409);
      assert.equal(fake.paymentsOf(BOOKING).length, 2);
      assert.equal(fake.booking(BOOKING).amountPaid, 0);
      assert.equal(fake.writes.length, writesAfterFirst);
    });

    it("anular el único abono deja pagado $0 y estado PENDING", async () => {
      const fake = scenario({ ledger: [{ amount: 900 }], status: "CONFIRMED" });
      const res = await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      assert.equal(res.statusCode, 200);
      assert.equal(fake.booking(BOOKING).amountPaid, 0);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PENDING");
      assert.equal(fake.booking(BOOKING).status, "PENDING");
    });

    it("un VOID o un reembolso no se anulan → 409 sin escribir", async () => {
      const fake = scenario({ ledger: [{ amount: 500 }] });
      await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      const writesBefore = fake.writes.length;
      const res = await voidPayment(String(fake.paymentsOf(BOOKING)[1]!.id));
      assert.equal(res.statusCode, 409);
      assert.equal(fake.writes.length, writesBefore);
    });

    it("abono inexistente → 404 sin escribir", async () => {
      const fake = scenario({ ledger: [{ amount: 500 }] });
      const res = await voidPayment(randomUUID());
      assert.equal(res.statusCode, 404);
      assert.equal(fake.writes.length, 0);
    });

    it("no toca a los pasajeros ni a otras reservas; el total de una reserva activa no cambia", async () => {
      const fake = scenario({ ledger: [{ amount: 900 }] });
      const passengersBefore = structuredClone(
        fake.store.bookingPassengers.filter((p) => p.bookingId === BOOKING),
      );
      const other = snapshotOtherBooking(fake);
      await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      assert.deepEqual(
        fake.store.bookingPassengers.filter((p) => p.bookingId === BOOKING),
        passengersBefore,
      );
      assert.deepEqual(snapshotOtherBooking(fake), other);
      assert.equal(fake.booking(BOOKING).totalPrice, 3000);
    });

    it("tour cancelado: no se anula ningún abono → 409 (Modo Auditoría) sin escribir", async () => {
      const fake = scenario({
        tourCancelled: true,
        status: "CANCELLED",
        totalPrice: 0,
        ledger: [{ amount: 1000 }, { amount: -1000, type: "REFUND", referenceInfo: "SPEI 123" }],
      });
      const res = await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      assert.equal(res.statusCode, 409);
      assert.match(res.json().error, /solo consulta/);
      assert.equal(fake.writes.length, 0);
    });

    it("anular un abono ya devuelto dejaría lo pagado en negativo → 409 sin escribir", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await drop(COMPANION_1, { resolutionType: "REFUND", refund: refundBody(100) });
      const writesBefore = fake.writes.length;
      const res = await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      assert.equal(res.statusCode, 409);
      assert.equal(fake.writes.length, writesBefore);
    });

    it("cancelada por el cliente: se anula la retención y se crea una nueva por lo realmente abonado", async () => {
      // $1,000 SPEI + $500 en efectivo que nunca llegó; cancela con retención de todo ($1,500).
      const fake = scenario({
        ledger: [{ amount: 1000, referenceInfo: "SPEI 4821" }, { amount: 500 }],
        status: "CONFIRMED",
      });
      assert.equal(
        (await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 1500 })).statusCode,
        200,
      );
      const res = await voidPayment(String(fake.paymentsOf(BOOKING)[1]!.id));

      assert.equal(res.statusCode, 200);
      const charges = fake.chargesOf(BOOKING);
      assert.equal(charges.length, 2);
      assert.ok(charges[0]!.voidedAt, "la retención original queda anulada");
      assert.equal(charges[1]!.amount, 1000);
      assert.equal(charges[1]!.voidedAt, undefined);
      const booking = fake.booking(BOOKING);
      assert.equal(booking.amountPaid, 1000);
      assert.equal(booking.totalPrice, 1000);
      assert.equal(booking.paymentStatus, "PAID");
      assert.equal(booking.status, "CANCELLED");
      assert.equal(res.json().data.bookingBalance.remainingBalance, 0);
    });

    it("cancelada por el cliente: anular todo deja la retención anulada y sin cargo nuevo", async () => {
      const fake = scenario({ ledger: [{ amount: 500 }] });
      await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 500 });
      await voidPayment(String(fake.paymentsOf(BOOKING)[0]!.id));
      assert.equal(fake.chargesOf(BOOKING).length, 1);
      assert.ok(fake.chargesOf(BOOKING)[0]!.voidedAt);
      assert.equal(fake.booking(BOOKING).totalPrice, 0);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PENDING");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("3. Casos de aceptación del libro contable (tour $100, anticipo $50)", () => {
    it("1. baja sin pagos → total $100, saldo $100, anticipo $50", async () => {
      const fake = small();
      const res = await drop(COMPANION_1);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().data.financialSummary, {
        baseActive: 100,
        chargesTotal: 0,
        totalObligation: 100,
        netPaid: 0,
        balance: 100,
        refundableSurplus: 0,
        charge: null,
        refund: null,
      });
      assert.equal(fake.booking(BOOKING).totalPrice, 100);
      assert.equal(fake.token(BOOKING).numberPassengers, 1);
      assert.equal(fake.passenger(BOOKING, COMPANION_1).status, "CANCELLED");
      assert.equal(fake.passenger(BOOKING, COMPANION_1).seatLabel, null);
      assert.equal(fake.booking(BOOKING).status, "PENDING"); // anticipo requerido 50 × 1
    });

    it("2A. pagados $100, TRANSFER → total $100, saldo $0, PAID", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const res = await drop(COMPANION_1, { resolutionType: "TRANSFER_TO_BOOKING" });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().data.financialSummary.balance, 0);
      assert.equal(fake.booking(BOOKING).totalPrice, 100);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PAID");
      assert.equal(fake.chargesOf(BOOKING).length, 0);
    });

    it("2B. pagados $100, RETAIN $50 → cargo $50, total $150, saldo $50", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const res = await drop(COMPANION_1, {
        resolutionType: "RETAIN_PENALTY",
        retentionAmount: 50,
        reason: "Cancelación tardía",
      });
      assert.equal(res.statusCode, 200);
      const summary = res.json().data.financialSummary;
      assert.equal(summary.chargesTotal, 50);
      assert.equal(summary.totalObligation, 150);
      assert.equal(summary.balance, 50);
      assert.equal(summary.charge.amount, 50);
      const [charge] = fake.chargesOf(BOOKING);
      assert.equal(charge!.type, "CANCELLATION_RETENTION");
      assert.equal(charge!.bookingPassengerId, fake.passenger(BOOKING, COMPANION_1).id);
      assert.equal(charge!.reason, "Cancelación tardía");
      assert.equal(charge!.createdByUserId, USER_A);
      assert.equal(charge!.collectedMxnEquivalent, null);
      assert.equal(fake.booking(BOOKING).totalPrice, 150);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PARTIAL");
    });

    it("3. pagados $100, REFUND $50 → REFUND −$50, pagado neto $50, saldo $50", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const res = await drop(COMPANION_1, {
        resolutionType: "REFUND",
        refund: refundBody(50, { referenceInfo: "SPEI 99" }),
      });
      assert.equal(res.statusCode, 200);
      const refund = fake.paymentsOf(BOOKING).find((p) => p.type === "REFUND")!;
      assert.equal(refund.amount, -50);
      assert.equal(refund.referenceInfo, "SPEI 99");
      assert.equal(res.json().data.financialSummary.refund.amount, 50);
      assert.equal(fake.booking(BOOKING).amountPaid, 50);
      assert.equal(res.json().data.financialSummary.balance, 50);
    });

    it("4. pagados $200, retención $30 + devolución $70 → total $130, saldo $0", async () => {
      const fake = small({ ledger: [{ amount: 200 }] });
      const res = await drop(COMPANION_1, {
        resolutionType: "RETAIN_PENALTY",
        retentionAmount: 30,
        refund: refundBody(70),
      });
      assert.equal(res.statusCode, 200);
      assert.equal(fake.booking(BOOKING).totalPrice, 130);
      assert.equal(fake.booking(BOOKING).amountPaid, 130);
      assert.equal(res.json().data.financialSummary.balance, 0);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PAID");
    });

    it("4b. devolución después: saldo −$70 y luego $0 con «Registrar devolución»", async () => {
      const fake = small({ ledger: [{ amount: 200 }] });
      const res = await drop(COMPANION_1, {
        resolutionType: "RETAIN_PENALTY",
        retentionAmount: 30,
      });
      assert.equal(res.json().data.financialSummary.balance, -70);
      assert.equal(res.json().data.financialSummary.refundableSurplus, 70);
      // Tope exacto: un centavo más → 400.
      assert.equal((await pay(70.01, { type: "REFUND" })).statusCode, 400);
      assert.equal((await pay(70, { type: "REFUND" })).statusCode, 201);
      assert.equal(fake.booking(BOOKING).amountPaid, 130);
      assert.equal(fake.booking(BOOKING).totalPrice, 130);
      // Sin saldo a favor ya no hay reembolso.
      assert.equal((await pay(1, { type: "REFUND" })).statusCode, 409);
    });

    it("5. baja del titular → 409; tras promover a María, baja de Leo con resolución", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      assert.equal(
        (await drop(TITULAR, { resolutionType: "TRANSFER_TO_BOOKING" })).statusCode,
        409,
      );

      const promoted = await promote(COMPANION_1);
      assert.equal(promoted.statusCode, 200);
      assert.equal(fake.passenger(BOOKING, COMPANION_1).isTitular, true);
      assert.equal(fake.passenger(BOOKING, TITULAR).isTitular, false);
      assert.equal(fake.booking(BOOKING).travelerId, COMPANION_1);

      const res = await drop(TITULAR, { resolutionType: "RETAIN_PENALTY", retentionAmount: 50 });
      assert.equal(res.statusCode, 200);
      assert.equal(fake.booking(BOOKING).totalPrice, 150);
      assert.equal(fake.passenger(BOOKING, TITULAR).status, "CANCELLED");
    });

    it("6A. cancel-full con retención $100 → base $0, cargo $100, saldo $0, CANCELLED", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const res = await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 100 });
      assert.equal(res.statusCode, 200);
      const summary = res.json().data.financialSummary;
      assert.equal(summary.baseActive, 0);
      assert.equal(summary.chargesTotal, 100);
      assert.equal(summary.balance, 0);
      const booking = fake.booking(BOOKING);
      assert.equal(booking.status, "CANCELLED");
      assert.equal(booking.totalPrice, 100);
      assert.equal(booking.paymentStatus, "PAID");
      assert.equal(fake.chargesOf(BOOKING)[0]!.bookingPassengerId, null);
      for (const travelerId of [TITULAR, COMPANION_1]) {
        assert.equal(fake.passenger(BOOKING, travelerId).status, "CANCELLED");
        assert.equal(fake.passenger(BOOKING, travelerId).seatLabel, null);
      }
    });

    it("6B. cancel-full con retención $40 + devolución $60 → saldo $0", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const res = await cancelFull({
        resolutionType: "RETAIN_PENALTY",
        retentionAmount: 40,
        refund: refundBody(60),
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().data.financialSummary.balance, 0);
      assert.equal(fake.booking(BOOKING).totalPrice, 40);
      assert.equal(fake.booking(BOOKING).amountPaid, 40);
    });

    it("8. USD: retención de 50 USD con equivalente $1,000 MXN → total 150, saldo 50", async () => {
      const fake = small({ ledger: [{ amount: 100 }], tourCurrency: "USD" });
      const res = await drop(COMPANION_1, {
        resolutionType: "RETAIN_PENALTY",
        retentionAmount: 50,
        retentionMxnEquivalent: 1000,
      });
      assert.equal(res.statusCode, 200);
      const [charge] = fake.chargesOf(BOOKING);
      assert.equal(charge!.amount, 50);
      assert.equal(charge!.collectedMxnEquivalent, 1000);
      assert.equal(fake.booking(BOOKING).totalPrice, 150);
      assert.equal(res.json().data.financialSummary.balance, 50);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("4. Resolución: validaciones (sin escribir)", () => {
    const rejects = async (
      fake: ReturnType<typeof scenario>,
      res: { statusCode: number; json: () => { error: string } },
      status: number,
      message?: RegExp,
    ) => {
      assert.equal(res.statusCode, status);
      if (message) assert.match(res.json().error, message);
      assert.equal(fake.writes.length, 0);
    };

    it("con dinero abonado, `resolutionType` es obligatorio → 400", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await rejects(fake, await drop(COMPANION_1), 400, /Indica qué hacer con lo abonado/);
      await rejects(fake, await cancelFull({}), 400, /Indica qué hacer con lo abonado/);
    });

    it("sin pagos no hay retención ni devolución → 400", async () => {
      const fake = small();
      await rejects(
        fake,
        await drop(COMPANION_1, { resolutionType: "RETAIN_PENALTY", retentionAmount: 10 }),
        400,
        /no tiene dinero abonado disponible/,
      );
    });

    it("tope de la baja: retención + devolución ≤ min(abonado, precio del lugar) → 400", async () => {
      // Abonado $200 y lugar de $100: el tope es $100.
      const fake = small({ ledger: [{ amount: 200 }] });
      await rejects(
        fake,
        await drop(COMPANION_1, {
          resolutionType: "RETAIN_PENALTY",
          retentionAmount: 60,
          refund: refundBody(41),
        }),
        400,
        /no puede superar \$100\.00 MXN/,
      );
      // Abonado $30: el tope es $30.
      const fake2 = small({ ledger: [{ amount: 30 }] });
      await rejects(
        fake2,
        await drop(COMPANION_1, { resolutionType: "RETAIN_PENALTY", retentionAmount: 31 }),
        400,
        /no puede superar \$30\.00 MXN/,
      );
    });

    it("cancel-full: retención + devolución debe ser igual a lo abonado → 400", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await rejects(
        fake,
        await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 40 }),
        400,
        /debe ser igual a lo abonado disponible \(\$100\.00 MXN\)/,
      );
      await rejects(
        fake,
        await cancelFull({ resolutionType: "TRANSFER_TO_BOOKING" }),
        400,
        /debe ser igual/,
      );
    });

    it("USD: sin equivalente en pesos de la retención o sin pesos de la devolución → 400", async () => {
      const fake = small({ ledger: [{ amount: 100 }], tourCurrency: "USD" });
      await rejects(
        fake,
        await drop(COMPANION_1, { resolutionType: "RETAIN_PENALTY", retentionAmount: 50 }),
        400,
        /equivalente en pesos/,
      );
      await rejects(
        fake,
        await drop(COMPANION_1, { resolutionType: "REFUND", refund: refundBody(50) }),
        400,
        /monto en pesos \(MXN\) y el tipo de cambio/,
      );
      const ok = await drop(COMPANION_1, {
        resolutionType: "REFUND",
        refund: refundBody(50, { collectedAmount: 965, exchangeRate: 19.3 }),
      });
      assert.equal(ok.statusCode, 200);
      const refund = fake.paymentsOf(BOOKING).find((p) => p.type === "REFUND")!;
      assert.equal(refund.collectedAmount, -965);
      assert.equal(refund.exchangeRate, 19.3);
    });

    it("`penaltyAmount` ya no existe: se ignora y, con abonos, exige resolución", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await rejects(fake, await drop(COMPANION_1, { penaltyAmount: 50 }), 400);
    });

    it("409: titular, último activo, pasajero ya dado de baja, reserva ya cancelada", async () => {
      const fake = small();
      await rejects(fake, await drop(TITULAR), 409, /titular/);
      assert.equal((await drop(COMPANION_1)).statusCode, 200);
      const writes = fake.writes.length;
      assert.equal((await drop(COMPANION_1)).statusCode, 409); // ya dado de baja
      const lone = await drop(TITULAR);
      assert.equal(lone.statusCode, 409); // titular (y último activo)
      assert.equal((await cancelFull({})).statusCode, 200);
      assert.equal((await cancelFull({})).statusCode, 409); // ya cancelada
      assert.equal(fake.writes.length > writes, true);
    });

    it("pasajero de otra reserva → 404; reserva de otra agencia → 404", async () => {
      const fake = small();
      await rejects(fake, await drop(OTHER_TITULAR), 404);
      const res = await app.inject({
        method: "PATCH",
        url: `/api/bookings/${BOOKING}/cancel-full`,
        cookies: sessionCookie(app, AGENCY_B, USER_A),
        payload: {},
      });
      await rejects(fake, res, 404);
    });

    it("Modo Auditoría (tour cancelado): baja, cancel-full, promoción y anular cargo → 409", async () => {
      const fake = small({ tourCancelled: true });
      await rejects(fake, await drop(COMPANION_1), 409, /solo consulta/);
      await rejects(fake, await cancelFull({}), 409, /solo consulta/);
      await rejects(fake, await promote(COMPANION_1), 409, /solo consulta/);
      await rejects(fake, await voidCharge(randomUUID()), 409, /solo consulta/);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("5. Anular un cargo", () => {
    it("anula la retención y recalcula la obligación; 409 al repetir", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await drop(COMPANION_1, { resolutionType: "RETAIN_PENALTY", retentionAmount: 50 });
      const [charge] = fake.chargesOf(BOOKING);

      const res = await voidCharge(String(charge!.id));
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().data.chargeId, charge!.id);
      assert.equal(res.json().data.financialSummary.totalObligation, 100);
      assert.equal(res.json().data.financialSummary.balance, 0);
      const stored = fake.chargesOf(BOOKING)[0]!;
      assert.ok(stored.voidedAt);
      assert.equal(stored.voidedByUserId, USER_A);
      assert.equal(stored.voidedReason, "Captura equivocada");
      assert.equal(fake.booking(BOOKING).totalPrice, 100);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PAID");

      const writes = fake.writes.length;
      assert.equal((await voidCharge(String(charge!.id))).statusCode, 409);
      assert.equal(fake.writes.length, writes);
    });

    it("cargo inexistente o de otra agencia → 404 sin escribir", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await drop(COMPANION_1, { resolutionType: "RETAIN_PENALTY", retentionAmount: 50 });
      const writes = fake.writes.length;
      assert.equal((await voidCharge(randomUUID())).statusCode, 404);
      const res = await app.inject({
        method: "POST",
        url: `/api/bookings/${BOOKING}/charges/${fake.chargesOf(BOOKING)[0]!.id}/void`,
        cookies: sessionCookie(app, AGENCY_B, USER_A),
        payload: { reason: "Captura equivocada" },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(fake.writes.length, writes);
    });

    it("reserva cancelada por el cliente: anular la retención deja saldo a favor y se devuelve", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 100 });
      await voidCharge(String(fake.chargesOf(BOOKING)[0]!.id));
      assert.equal(fake.booking(BOOKING).totalPrice, 0);
      assert.equal((await pay(100, { type: "REFUND" })).statusCode, 201);
      assert.equal(fake.booking(BOOKING).amountPaid, 0);
      assert.equal(fake.booking(BOOKING).paymentStatus, "REFUNDED");
    });

    it("motivo obligatorio → 400", async () => {
      small();
      const res = await app.inject({
        method: "POST",
        url: `/api/bookings/${BOOKING}/charges/${randomUUID()}/void`,
        cookies: cookies(),
        payload: {},
      });
      assert.equal(res.statusCode, 400);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("6. Promoción de titular", () => {
    it("intercambia el titular sin tocar el dinero; WhatsApp distinto → regenera el token", async () => {
      const fake = small({ ledger: [{ amount: 100 }] });
      const tokenBefore = fake.token(BOOKING).token;
      const res = await promote(COMPANION_1);
      assert.equal(res.statusCode, 200);
      const data = res.json().data;
      assert.equal(data.tokenRegenerated, true);
      assert.notEqual(fake.token(BOOKING).token, tokenBefore);
      assert.equal(data.magicToken, fake.token(BOOKING).token);
      assert.deepEqual(data.transferredPassenger, {
        previousTravelerId: TITULAR,
        newTravelerId: COMPANION_1,
        role: "TITULAR",
      });
      assert.equal(data.totalPrice, 200);
      assert.equal(data.amountPaid, 100);
      assert.equal(fake.chargesOf(BOOKING).length, 0);
      assert.equal(fake.paymentsOf(BOOKING).length, 1);
    });

    it("mismo WhatsApp → conserva el token", async () => {
      const fake = small({ companionPhone: "+522281111111" });
      const tokenBefore = fake.token(BOOKING).token;
      const res = await promote(COMPANION_1);
      assert.equal(res.json().data.tokenRegenerated, false);
      assert.equal(fake.token(BOOKING).token, tokenBefore);
    });

    it("menor (CHILD o menos de 18 años) → 400 sin escribir", async () => {
      const child = small({ companionType: "CHILD" });
      const res = await promote(COMPANION_1);
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /mayor de edad/);
      assert.equal(child.writes.length, 0);

      const teen = small({ companionBirthDate: "2015-01-01" });
      assert.equal((await promote(COMPANION_1)).statusCode, 400);
      assert.equal(teen.writes.length, 0);
    });

    it("pasajero ajeno a la reserva → 404; reserva de otra agencia → 404; ya titular → 409", async () => {
      const fake = small();
      assert.equal((await promote(OTHER_TITULAR)).statusCode, 404);
      const res = await app.inject({
        method: "PATCH",
        url: `/api/bookings/${BOOKING}/titular`,
        cookies: sessionCookie(app, AGENCY_B, USER_A),
        payload: { travelerId: COMPANION_1 },
      });
      assert.equal(res.statusCode, 404);
      assert.equal((await promote(TITULAR)).statusCode, 409);
      assert.equal(fake.writes.length, 0);
    });

    it("reserva cancelada → 409", async () => {
      const fake = small({ status: "CANCELLED" });
      assert.equal((await promote(COMPANION_1)).statusCode, 409);
      assert.equal(fake.writes.length, 0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe("7. Grupo: cancelación, lugares y otras reservas", () => {
    it("cancel-full sin pagos: total $0, PENDING, libera lugares y no toca otras reservas", async () => {
      const fake = scenario();
      const other = snapshotOtherBooking(fake);
      assert.equal(occupiedSeats(fake), 4);
      const res = await cancelFull({});
      assert.equal(res.statusCode, 200);
      assert.equal(fake.booking(BOOKING).totalPrice, 0);
      assert.equal(fake.booking(BOOKING).paymentStatus, "PENDING");
      assert.equal(occupiedSeats(fake), 1);
      assert.deepEqual(snapshotOtherBooking(fake), other);
    });

    it("cancelada: no recibe abonos (409) ni bajas (409)", async () => {
      const fake = scenario({ status: "CANCELLED", totalPrice: 0 });
      assert.equal((await pay(100)).statusCode, 409);
      assert.equal((await drop(COMPANION_1)).statusCode, 409);
      assert.equal(fake.writes.length, 0);
    });

    it("la baja usa el precio pactado aunque el precio del tour haya cambiado", async () => {
      const fake = scenario({ tourPrice: 1500 });
      await drop(COMPANION_1);
      assert.equal(fake.booking(BOOKING).totalPrice, 2000);
    });

    it("con un lugar sin registrar descuenta el precio de UN lugar", async () => {
      const fake = scenario({ seats: 3, companions: [COMPANION_1] });
      await drop(COMPANION_1);
      assert.equal(fake.booking(BOOKING).totalPrice, 2000);
      assert.equal(fake.token(BOOKING).numberPassengers, 2);
    });

    it("dos bajas seguidas: cada una descuenta un lugar ($3,000 → $2,000 → $1,000)", async () => {
      const fake = scenario();
      await drop(COMPANION_1);
      await drop(COMPANION_2);
      assert.equal(fake.booking(BOOKING).totalPrice, 1000);
      assert.equal(fake.token(BOOKING).numberPassengers, 1);
    });

    it("grupo más chico baja el anticipo requerido: pasa a CONFIRMED", async () => {
      // Anticipo $300 × 3 = $900; con $600 abonados, tras la baja (anticipo $600) se confirma.
      const fake = scenario({ ledger: [{ amount: 600 }] });
      assert.equal(fake.booking(BOOKING).status, "PENDING");
      await drop(COMPANION_1, { resolutionType: "TRANSFER_TO_BOOKING" });
      assert.equal(fake.booking(BOOKING).status, "CONFIRMED");
      assert.equal(fake.booking(BOOKING).totalPrice, 2000);
    });
  });

  describe("Auditoría de la cancelación y camas de hospedaje (OBS-046)", () => {
    /** Escenario small con una cama por pasajero y una cama de la otra reserva. */
    function withBeds() {
      const fake = small({ ledger: [{ amount: 100 }] });
      const bed = (bookingId: string, travelerId: string, slotIndex: number) => ({
        id: randomUUID(),
        agencyId: AGENCY_A,
        bookingPassengerId: fake.passenger(bookingId, travelerId).id,
        slotIndex,
      });
      const beds = {
        titular: bed(BOOKING, TITULAR, 1),
        companion: bed(BOOKING, COMPANION_1, 2),
        other: bed(OTHER_BOOKING, OTHER_TITULAR, 3),
      };
      fake.store.tourHotelRoomAssignments.push(...Object.values(beds));
      const remaining = () => fake.store.tourHotelRoomAssignments.map((row) => row.id);
      return { fake, beds, remaining };
    }

    it("cancel-full: guarda quién y cuándo cancela y libera las camas de todos sus pasajeros", async () => {
      const { fake, beds, remaining } = withBeds();
      const res = await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 100 });
      assert.equal(res.statusCode, 200);
      const booking = fake.booking(BOOKING);
      assert.equal(booking.cancelledByUserId, USER_A);
      assert.equal(typeof booking.cancelledAt, "string");
      // Solo queda la cama de la otra reserva.
      assert.deepEqual(remaining(), [beds.other.id]);
      assert.equal(fake.booking(OTHER_BOOKING).cancelledAt, undefined);
    });

    it("cancel-full rechazado (409, ya cancelada): no libera camas ni deja constancia", async () => {
      const { fake, remaining } = withBeds();
      fake.booking(BOOKING).status = "CANCELLED";
      const res = await cancelFull({ resolutionType: "RETAIN_PENALTY", retentionAmount: 100 });
      assert.equal(res.statusCode, 409);
      assert.equal(remaining().length, 3);
      assert.equal(fake.booking(BOOKING).cancelledAt, undefined);
    });

    it("baja de acompañante: guarda cancelledAt/By y libera solo su cama", async () => {
      const { fake, beds, remaining } = withBeds();
      const res = await drop(COMPANION_1, { resolutionType: "TRANSFER_TO_BOOKING" });
      assert.equal(res.statusCode, 200);
      const passenger = fake.passenger(BOOKING, COMPANION_1);
      assert.equal(passenger.status, "CANCELLED");
      assert.equal(passenger.cancelledByUserId, USER_A);
      assert.equal(typeof passenger.cancelledAt, "string");
      assert.deepEqual(remaining(), [beds.titular.id, beds.other.id]);
      // El titular no se tocó.
      assert.equal(fake.passenger(BOOKING, TITULAR).cancelledAt, undefined);
    });

    it("baja rechazada (titular → 409): conserva las camas", async () => {
      const { fake, remaining } = withBeds();
      const res = await drop(TITULAR, { resolutionType: "TRANSFER_TO_BOOKING" });
      assert.equal(res.statusCode, 409);
      assert.equal(remaining().length, 3);
      assert.equal(fake.passenger(BOOKING, TITULAR).cancelledAt, undefined);
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────
describe("derivePaymentStatus (regla única del estado de pago)", () => {
  const cases: [string, Parameters<typeof derivePaymentStatus>[0], string][] = [
    ["sin dinero", { amountPaid: 0, totalPrice: 3000 }, "PENDING"],
    ["total $0 sin dinero (cancelada sin retención)", { amountPaid: 0, totalPrice: 0 }, "PENDING"],
    ["abono parcial", { amountPaid: 500, totalPrice: 3000 }, "PARTIAL"],
    ["liquidada", { amountPaid: 3000, totalPrice: 3000 }, "PAID"],
    ["pagado de más", { amountPaid: 3200, totalPrice: 3000 }, "PAID"],
    ["dinero con total $0", { amountPaid: 500, totalPrice: 0 }, "PAID"],
    ["devuelto a $0", { amountPaid: 0, totalPrice: 0, hasRefund: true }, "REFUNDED"],
    ["devolución parcial", { amountPaid: 600, totalPrice: 0, hasRefund: true }, "PAID"],
    ["importes numeric como texto", { amountPaid: "999.999", totalPrice: "1000.00" }, "PAID"],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name} → ${expected}`, () => assert.equal(derivePaymentStatus(input), expected));
  }
});
