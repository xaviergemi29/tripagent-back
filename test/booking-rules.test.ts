import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateBookingStatus,
  getExpectedGroupSize,
  getRequiredDeposit,
  getSellableCapacity,
  isDepositCovered,
  sumOccupiedSeats,
  type BookingStatus,
} from "../src/shared/utils/booking-rules.util.js";
import { computeBookingLedger } from "../src/shared/utils/booking-ledger.util.js";

const status = (
  currentStatus: BookingStatus,
  totalPaid: number,
  requiredDeposit: number,
  isFormComplete = currentStatus !== "AWAITING_REGISTRATION",
) => calculateBookingStatus({ currentStatus, totalPaid, requiredDeposit, isFormComplete });

// Decisiones del PM (2026-11-11): derecho a asiento y confirmación con el anticipo cubierto.
describe("Reglas de anticipo y confirmación (booking-rules.util)", () => {
  it("anticipo requerido = anticipo por persona × lugares apartados", () => {
    assert.equal(getRequiredDeposit(500, 3), 1500);
    assert.equal(getRequiredDeposit(0, 3), 0);
  });

  it("tamaño de grupo: lugares del Magic Link; sin token, total / precio", () => {
    assert.equal(getExpectedGroupSize(3, 4500, 1500), 3);
    assert.equal(getExpectedGroupSize(null, 4500, 1500), 3);
    assert.equal(getExpectedGroupSize(undefined, 0, 1500), 1);
  });

  it("un abono de $50 no cubre un anticipo de $500; $500 exactos sí", () => {
    assert.equal(isDepositCovered(50, 500), false);
    assert.equal(isDepositCovered(500, 500), true);
    assert.equal(isDepositCovered(800, 500), true);
  });

  it("anticipo $0 (regla literal): se cubre sin pagos", () => {
    assert.equal(isDepositCovered(0, 0), true);
  });

  it("formulario lleno (PENDING) + anticipo cubierto → CONFIRMED", () => {
    assert.equal(status("PENDING", 1500, 1500), "CONFIRMED");
  });

  it("estado derivado: CONFIRMED vuelve a PENDING si deja de cubrir el anticipo", () => {
    assert.equal(status("CONFIRMED", 1000, 1500), "PENDING");
  });

  it("sin formulario (AWAITING_REGISTRATION) no se confirma aunque esté pagado", () => {
    assert.equal(status("AWAITING_REGISTRATION", 99999, 1500), "AWAITING_REGISTRATION");
  });

  it("formulario recién completado: sale de AWAITING_REGISTRATION según el anticipo", () => {
    assert.equal(status("AWAITING_REGISTRATION", 0, 1500, true), "PENDING");
    assert.equal(status("AWAITING_REGISTRATION", 1500, 1500, true), "CONFIRMED");
  });

  it("anticipo $0: se confirma al completar el formulario, sin pagos", () => {
    assert.equal(status("AWAITING_REGISTRATION", 0, 0, false), "AWAITING_REGISTRATION");
    assert.equal(status("AWAITING_REGISTRATION", 0, 0, true), "CONFIRMED");
  });

  it("CANCELLED nunca cambia por pagos", () => {
    assert.equal(status("CANCELLED", 99999, 0), "CANCELLED");
  });
});

// RB-RES-008: la asistencia vive en el pasajero (`boardedAt`), no en la reserva. No existe NO_SHOW.
describe("Ausencia al abordar no cambia la reserva (sin NO_SHOW)", () => {
  it("grupo de 3 con 2 abordados y 1 ausente: la reserva CONFIRMED conserva su estado", () => {
    // calculateBookingStatus no recibe el abordaje: la ausencia de un pasajero no es una entrada.
    assert.equal(status("CONFIRMED", 1500, 1500), "CONFIRMED");
    assert.equal(status("CONFIRMED", 4500, 1500), "CONFIRMED");
  });

  it("cobro en puerta: con saldo pendiente y sin abordar, total, pagado y estado quedan intactos", () => {
    const ledger = computeBookingLedger({
      status: "CONFIRMED",
      seats: 3,
      unitPrice: 1500,
      charges: [],
      payments: [{ id: "p1", type: "PAYMENT", amount: 1500, voidedPaymentId: null }],
    });
    assert.equal(ledger.totalObligation, 4500);
    assert.equal(ledger.netPaid, 1500);
    assert.equal(ledger.balance, 3000);
    // El tour pasa a FINALIZADO y el viajero no llega: ningún recálculo cambia el estado.
    assert.equal(status("CONFIRMED", ledger.netPaid, 1500), "CONFIRMED");
    assert.equal(status("PENDING", 0, 1500), "PENDING");
  });
});

// Decisión del PM: cupo = capacidad vendible; ocupación = todas las reservas no canceladas.
describe("Reglas de cupo (booking-rules.util)", () => {
  it("capacidad vendible = total − staff (nunca negativa)", () => {
    assert.equal(getSellableCapacity(20, 2), 18);
    assert.equal(getSellableCapacity(20, 0), 20);
    assert.equal(getSellableCapacity(5, 9), 0);
  });

  it("ocupados suma personas (lugares apartados), no reservas", () => {
    const rows = [
      { totalPrice: 4000, numberPassengers: 4 },
      { totalPrice: 3000, numberPassengers: null }, // sin token: 3000 / 1000 = 3
      { totalPrice: 1000, numberPassengers: 1 },
    ];
    assert.equal(sumOccupiedSeats(rows, 1000), 8);
    assert.equal(sumOccupiedSeats([], 1000), 0);
  });
});

// Libro contable de la reserva (2026-11-24): ecuación única.
describe("computeBookingLedger (ecuación única del libro contable)", () => {
  const payment = (id: string, amount: number, type = "PAYMENT", voidedPaymentId?: string) => ({
    id,
    type,
    amount,
    voidedPaymentId: voidedPaymentId ?? null,
  });

  it("obligación = lugares × precio pactado + cargos vigentes; caja = abonos vigentes − devoluciones", () => {
    const ledger = computeBookingLedger({
      status: "PENDING",
      seats: 1,
      unitPrice: 100,
      charges: [
        { amount: 30, voidedAt: null },
        { amount: 99, voidedAt: "2026-11-24T10:00:00.000Z" },
      ],
      payments: [payment("p1", 200), payment("r1", -70, "REFUND")],
    });
    assert.equal(ledger.baseActive, 100);
    assert.equal(ledger.chargesTotal, 30);
    assert.equal(ledger.totalObligation, 130);
    assert.equal(ledger.paymentsTotal, 200);
    assert.equal(ledger.refundsTotal, 70);
    assert.equal(ledger.netPaid, 130);
    assert.equal(ledger.balance, 0);
    assert.equal(ledger.refundableSurplus, 0);
  });

  it("un abono anulado (VOID) no cuenta; saldo negativo = saldo a favor", () => {
    const ledger = computeBookingLedger({
      status: "CONFIRMED",
      seats: 1,
      unitPrice: 100,
      charges: [],
      payments: [payment("p1", 150), payment("p2", 50), payment("v1", -50, "VOID", "p2")],
    });
    assert.equal(ledger.paymentsTotal, 150);
    assert.equal(ledger.netPaid, 150);
    assert.equal(ledger.balance, -50);
    assert.equal(ledger.refundableSurplus, 50);
  });

  it("una reserva CANCELLED ya no tiene lugares: su obligación son solo sus cargos", () => {
    const ledger = computeBookingLedger({
      status: "CANCELLED",
      seats: 3,
      unitPrice: 100,
      charges: [{ amount: 40, voidedAt: null }],
      payments: [payment("p1", 100), payment("r1", -60, "REFUND")],
    });
    assert.equal(ledger.seats, 0);
    assert.equal(ledger.totalObligation, 40);
    assert.equal(ledger.balance, 0);
  });
});
