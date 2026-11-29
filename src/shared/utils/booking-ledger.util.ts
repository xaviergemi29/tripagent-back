import type { BOOKING_STATUS } from "../../db/schema.js";

/**
 * Libro contable de una reserva: ÚNICA ecuación del dinero (2026-11-24). La usan todas las
 * mutaciones (vía `BookingLedgerService.recalculate`), el Centro de Control y el Magic Link.
 *
 * - Obligación = lugares apartados × precio pactado (`unitPrice`) + cargos vigentes (retenciones).
 *   Una reserva CANCELLED ya no tiene lugares: su obligación son solo sus cargos.
 * - Caja: pagado neto = abonos vigentes (sin los anulados con un VOID) − devoluciones (REFUND).
 * - Saldo = obligación − pagado neto (> 0 por cobrar, < 0 saldo a favor que se devuelve con un REFUND).
 * `bookings.totalPrice` y `bookings.amountPaid` son la caché de `totalObligation` y `netPaid`.
 */

type BookingStatus = (typeof BOOKING_STATUS.enumValues)[number];

/** Movimiento del libro de pagos. `amount` con signo (REFUND y VOID negativos). */
export interface LedgerPayment {
  id: string;
  type: string;
  amount: number | string;
  voidedPaymentId?: string | null;
  /** Pesos recibidos o devueltos (tours USD), con el mismo signo que `amount`. */
  collectedAmount?: number | string | null;
}

/** Cargo de la reserva (`booking_charges`). Solo cuentan los no anulados. */
export interface LedgerCharge {
  amount: number | string;
  voidedAt: string | null;
  collectedMxnEquivalent?: number | string | null;
}

export interface BookingLedger {
  seats: number;
  unitPrice: number;
  baseActive: number;
  chargesTotal: number;
  totalObligation: number;
  /** Abonos vigentes (sin los anulados). */
  paymentsTotal: number;
  /** Devoluciones al cliente (en positivo). */
  refundsTotal: number;
  netPaid: number;
  balance: number;
  /** Saldo a favor del cliente: lo que falta devolver (−balance si es negativo). */
  refundableSurplus: number;
  /** Equivalentes en pesos (tours USD): cargos, abonos vigentes y devoluciones. */
  mxn: { chargesTotal: number; paymentsTotal: number; refundsTotal: number };
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Ids de los abonos que tienen su contra-asiento VOID. */
export const getVoidedPaymentIds = (payments: LedgerPayment[]): Set<string> =>
  new Set(
    payments
      .filter((payment) => payment.type === "VOID" && payment.voidedPaymentId)
      .map((payment) => String(payment.voidedPaymentId)),
  );

/** Abonos vigentes (PAYMENT sin anulación): lo único que ve el cliente en su historial. */
export const getValidPayments = <T extends LedgerPayment>(payments: T[]): T[] => {
  const voided = getVoidedPaymentIds(payments);
  return payments.filter((payment) => payment.type === "PAYMENT" && !voided.has(payment.id));
};

export function computeBookingLedger(input: {
  status: BookingStatus;
  /** Lugares apartados (`magicToken.numberPassengers`). */
  seats: number | null | undefined;
  unitPrice: number | string;
  charges: LedgerCharge[];
  payments: LedgerPayment[];
}): BookingLedger {
  const seats = input.status === "CANCELLED" ? 0 : Math.max(0, Number(input.seats) || 0);
  const unitPrice = Number(input.unitPrice) || 0;
  const activeCharges = input.charges.filter((charge) => !charge.voidedAt);
  const validPayments = getValidPayments(input.payments);
  const refunds = input.payments.filter((payment) => payment.type === "REFUND");

  const baseActive = round2(seats * unitPrice);
  const chargesTotal = round2(activeCharges.reduce((sum, c) => sum + Number(c.amount), 0));
  const totalObligation = round2(baseActive + chargesTotal);
  const paymentsTotal = round2(validPayments.reduce((sum, p) => sum + Number(p.amount), 0));
  const refundsTotal = round2(refunds.reduce((sum, p) => sum + Math.abs(Number(p.amount)), 0));
  const netPaid = round2(paymentsTotal - refundsTotal);
  const balance = round2(totalObligation - netPaid);

  return {
    seats,
    unitPrice,
    baseActive,
    chargesTotal,
    totalObligation,
    paymentsTotal,
    refundsTotal,
    netPaid,
    balance,
    refundableSurplus: balance < 0 ? -balance : 0,
    mxn: {
      chargesTotal: round2(
        activeCharges.reduce((sum, c) => sum + Number(c.collectedMxnEquivalent ?? 0), 0),
      ),
      paymentsTotal: round2(
        validPayments.reduce((sum, p) => sum + Number(p.collectedAmount ?? 0), 0),
      ),
      refundsTotal: round2(
        refunds.reduce((sum, p) => sum + Math.abs(Number(p.collectedAmount ?? 0)), 0),
      ),
    },
  };
}

export type RefundStatus = "NONE" | "PENDING" | "COMPLETED";

/**
 * Resumen de devoluciones de una reserva cancelada (Centro de Control y Magic Link): abonado vigente,
 * retenido (cargos), devuelto, por devolver y estado de la devolución.
 */
export const summarizeRefunds = (
  ledger: BookingLedger,
): {
  paidAmount: number;
  retainedAmount: number;
  refundedAmount: number;
  refundableAmount: number;
  refundStatus: RefundStatus;
} => ({
  paidAmount: ledger.paymentsTotal,
  retainedAmount: ledger.totalObligation,
  refundedAmount: ledger.refundsTotal,
  refundableAmount: ledger.refundableSurplus,
  refundStatus:
    ledger.refundableSurplus > 0 ? "PENDING" : ledger.refundsTotal > 0 ? "COMPLETED" : "NONE",
});
