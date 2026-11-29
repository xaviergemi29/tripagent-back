import { eq } from "drizzle-orm";
import type { DbTransaction } from "../../db/index.js";
import { bookingCharges, bookings, payments, PAYMENT_METHOD } from "../../db/schema.js";
import { BusinessRuleError, NotFoundError } from "../../shared/errors/domain-errors.js";
import {
  computeBookingLedger,
  type BookingLedger,
} from "../../shared/utils/booking-ledger.util.js";
import { derivePaymentStatus, type PaymentStatus } from "../../shared/utils/payment-status.util.js";
import { formatMoney } from "../../shared/utils/money.util.js";
import { BookingStatusService } from "./booking-status.service.js";
import type { CancellationResolutionBody } from "./booking.schema.js";

type PaymentMethod = (typeof PAYMENT_METHOD.enumValues)[number];

const CENT_TOLERANCE = 0.005;
const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Libro contable de la reserva (ecuación única en `computeBookingLedger`). Toda mutación que cambia
 * lugares, cargos o pagos termina con `recalculate`, que reescribe la caché (`totalPrice`,
 * `amountPaid`, `paymentStatus`) y el estado derivado (`syncStatus`). Quien llama ya bloqueó la
 * reserva (`lockBookingForUpdate`) y revisó el Modo Auditoría.
 */
export class BookingLedgerService {
  /** Lee el libro de la reserva dentro de la transacción (sin escribir). */
  static async load(tx: DbTransaction, bookingId: string): Promise<BookingLedger> {
    const booking = await tx.query.bookings.findFirst({
      where: eq(bookings.id, bookingId),
      columns: { status: true, unitPrice: true },
      with: { magicToken: { columns: { numberPassengers: true } } },
    });
    if (!booking) throw new NotFoundError("Reserva no encontrada");

    const charges = await tx.query.bookingCharges.findMany({
      where: eq(bookingCharges.bookingId, bookingId),
      columns: { amount: true, voidedAt: true, collectedMxnEquivalent: true },
    });
    const ledgerPayments = await tx.query.payments.findMany({
      where: eq(payments.bookingId, bookingId),
      columns: { id: true, type: true, amount: true, voidedPaymentId: true, collectedAmount: true },
    });

    return computeBookingLedger({
      status: booking.status,
      seats: booking.magicToken?.numberPassengers,
      unitPrice: booking.unitPrice,
      charges,
      payments: ledgerPayments,
    });
  }

  /**
   * Recalcula y guarda la caché de la reserva y su estado derivado. Devuelve el libro final con el
   * estado de pago guardado.
   */
  static async recalculate(
    tx: DbTransaction,
    bookingId: string,
  ): Promise<BookingLedger & { paymentStatus: PaymentStatus }> {
    const ledger = await BookingLedgerService.load(tx, bookingId);
    const paymentStatus = derivePaymentStatus({
      amountPaid: ledger.netPaid,
      totalPrice: ledger.totalObligation,
      hasRefund: ledger.refundsTotal > 0,
    });
    await tx
      .update(bookings)
      .set({
        totalPrice: ledger.totalObligation,
        amountPaid: ledger.netPaid,
        paymentStatus,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(bookings.id, bookingId));
    await BookingStatusService.syncStatus(tx, bookingId);
    return { ...ledger, paymentStatus };
  }

  /**
   * Tours en USD (RB-PAG-004): todo movimiento de caja registra los pesos y el tipo de cambio.
   * Regla compartida por los pagos y por la devolución dentro de una cancelación.
   */
  static assertCollectedInPesos(
    tourCurrency: string,
    data: { collectedAmount?: number | undefined; exchangeRate?: number | undefined },
  ): void {
    if (tourCurrency !== "USD") return;
    if (data.collectedAmount === undefined || data.exchangeRate === undefined) {
      throw new BusinessRuleError(
        "En un tour en USD indica el monto en pesos (MXN) y el tipo de cambio aplicado.",
      );
    }
  }

  /** Inserta un abono o una devolución en el libro de pagos (montos de entrada en positivo). */
  static async insertPayment(
    tx: DbTransaction,
    data: {
      agencyId: string;
      bookingId: string;
      type: "PAYMENT" | "REFUND";
      amount: number;
      currency: "MXN" | "USD";
      collectedAmount: number | undefined;
      exchangeRate: number | undefined;
      method: PaymentMethod;
      referenceInfo: string | undefined;
      createdByUserId: string;
    },
  ) {
    const sign = data.type === "REFUND" ? -1 : 1;
    const [payment] = await tx
      .insert(payments)
      .values({
        agencyId: data.agencyId,
        bookingId: data.bookingId,
        type: data.type,
        amount: sign * Math.abs(data.amount),
        currency: data.currency,
        collectedAmount:
          data.collectedAmount !== undefined ? sign * Math.abs(data.collectedAmount) : null,
        collectedCurrency: data.collectedAmount !== undefined ? "MXN" : null,
        exchangeRate: data.exchangeRate ?? null,
        method: data.method,
        referenceInfo: data.referenceInfo,
        createdByUserId: data.createdByUserId,
      })
      .returning();
    if (!payment) throw new Error("No se pudo registrar el movimiento de caja");
    return payment;
  }

  /**
   * Valida la resolución del dinero al cancelar lugares, ANTES de escribir:
   * - "disponible" = lo pagado neto que aún no está retenido (pagado neto − cargos vigentes);
   * - con dinero disponible, `resolutionType` es obligatorio; sin él, no hay retención ni devolución;
   * - retención + devolución ≤ min(disponible, precio pactado × lugares que salen);
   * - cancelación total (`mustSettleAll`): retención + devolución = disponible (cierra en $0);
   * - tour USD: equivalente en pesos de la retención y pesos + tipo de cambio de la devolución.
   */
  static assertResolution(input: {
    ledger: BookingLedger;
    resolution: CancellationResolutionBody;
    leavingSeats: number;
    mustSettleAll: boolean;
    currency: string;
  }): void {
    const { ledger, resolution, currency } = input;
    const available = round2(Math.max(0, ledger.netPaid - ledger.chargesTotal));
    const retention = resolution.retentionAmount ?? 0;
    const refund = resolution.refund?.amount ?? 0;
    const resolved = round2(retention + refund);

    if (available <= CENT_TOLERANCE) {
      if (resolved > 0) {
        throw new BusinessRuleError(
          "La reserva no tiene dinero abonado disponible: no hay retención ni devolución que registrar.",
        );
      }
      return;
    }
    if (!resolution.resolutionType) {
      throw new BusinessRuleError(
        `Indica qué hacer con lo abonado (${formatMoney(available, currency)}): transferirlo a la reserva, retenerlo o devolverlo.`,
      );
    }

    if (input.mustSettleAll) {
      if (Math.abs(resolved - available) > CENT_TOLERANCE) {
        throw new BusinessRuleError(
          `En una cancelación total, la retención más la devolución (${formatMoney(resolved, currency)}) debe ser igual a lo abonado disponible (${formatMoney(available, currency)}).`,
        );
      }
    } else {
      const cap = round2(Math.min(available, ledger.unitPrice * input.leavingSeats));
      if (resolved > cap + CENT_TOLERANCE) {
        throw new BusinessRuleError(
          `La retención más la devolución (${formatMoney(resolved, currency)}) no puede superar ${formatMoney(cap, currency)} (lo abonado disponible o el precio del lugar, lo menor).`,
        );
      }
    }

    if (currency === "USD" && retention > 0 && resolution.retentionMxnEquivalent === undefined) {
      throw new BusinessRuleError(
        "En un tour en USD indica el equivalente en pesos (MXN) de la retención.",
      );
    }
    if (resolution.refund) BookingLedgerService.assertCollectedInPesos(currency, resolution.refund);
  }

  /** Registra la retención (cargo) y la devolución (REFUND) ya validadas con `assertResolution`. */
  static async writeResolution(
    tx: DbTransaction,
    input: {
      agencyId: string;
      bookingId: string;
      bookingPassengerId: string | null;
      currency: "MXN" | "USD";
      resolution: CancellationResolutionBody;
      userId: string;
    },
  ): Promise<{
    charge: { id: string; amount: number } | null;
    refund: { id: string; amount: number } | null;
  }> {
    const { resolution } = input;
    let charge: { id: string; amount: number } | null = null;
    let refund: { id: string; amount: number } | null = null;

    if ((resolution.retentionAmount ?? 0) > 0) {
      const [inserted] = await tx
        .insert(bookingCharges)
        .values({
          agencyId: input.agencyId,
          bookingId: input.bookingId,
          bookingPassengerId: input.bookingPassengerId,
          type: "CANCELLATION_RETENTION",
          amount: resolution.retentionAmount ?? 0,
          collectedMxnEquivalent:
            input.currency === "USD" ? (resolution.retentionMxnEquivalent ?? null) : null,
          reason: resolution.reason || null,
          createdByUserId: input.userId,
        })
        .returning();
      if (!inserted) throw new Error("No se pudo registrar la retención");
      charge = { id: inserted.id, amount: Number(inserted.amount) };
    }

    if (resolution.refund) {
      const inserted = await BookingLedgerService.insertPayment(tx, {
        agencyId: input.agencyId,
        bookingId: input.bookingId,
        type: "REFUND",
        amount: resolution.refund.amount,
        currency: input.currency,
        collectedAmount: input.currency === "USD" ? resolution.refund.collectedAmount : undefined,
        exchangeRate: input.currency === "USD" ? resolution.refund.exchangeRate : undefined,
        method: resolution.refund.method,
        referenceInfo: resolution.refund.referenceInfo,
        createdByUserId: input.userId,
      });
      refund = { id: inserted.id, amount: Math.abs(Number(inserted.amount)) };
    }

    return { charge, refund };
  }
}
