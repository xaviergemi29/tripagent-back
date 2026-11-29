import { and, eq } from "drizzle-orm";
import { db, type DbTransaction } from "../../db/index.js";
import type { CreatePaymentBody } from "./payments.schema.js";
import { bookingCharges, bookings, payments } from "../../db/schema.js";
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from "../../shared/errors/domain-errors.js";
import { formatMoney } from "../../shared/utils/money.util.js";
import { BookingLedgerService } from "../bookings/booking-ledger.service.js";
import { lockBookingForUpdate } from "../bookings/booking-lock.util.js";
import { TOUR_TEMPORAL_STATUS } from "../../shared/constants/domain.constants.js";
import { getTourTemporalStatus } from "../../shared/utils/tour-status.util.js";
import { assertTourNotInAuditMode } from "../../shared/utils/tour-audit-mode.util.js";

export class PaymentService {
  static async registerPayment(
    bookingId: string,
    data: CreatePaymentBody,
    agencyId: string,
    createdByUserId: string,
  ) {
    return db.transaction(async (tx) => {
      // 0. Candado de la reserva (serializa abonos y reembolsos simultáneos) + pertenencia.
      await lockBookingForUpdate(tx, bookingId, agencyId);

      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, status: true },
        with: {
          tour: {
            columns: {
              cancelledAt: true,
              currency: true,
              departureDateTime: true,
              returnDate: true,
            },
          },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada o no pertenece a esta agencia");

      // Modo Auditoría (OBS-004): un tour FINALIZADO no admite abonos ni reembolsos. El CANCELADO
      // conserva su excepción (solo reembolsos), que se valida abajo.
      if (
        getTourTemporalStatus(
          booking.tour.departureDateTime,
          booking.tour.cancelledAt,
          booking.tour.returnDate,
        ) === TOUR_TEMPORAL_STATUS.FINISHED
      ) {
        assertTourNotInAuditMode(booking.tour);
      }

      // Moneda del movimiento = moneda del tour: un abono de un tour USD nunca se guarda como MXN.
      const tourCurrency = booking.tour.currency;
      if (data.currency !== tourCurrency) {
        throw new BusinessRuleError(
          `La moneda del movimiento (${data.currency}) no coincide con la del tour (${tourCurrency}).`,
        );
      }
      // Tours en USD (RB-PAG-004): se registran los pesos recibidos o devueltos y el tipo de cambio.
      BookingLedgerService.assertCollectedInPesos(tourCurrency, data);
      if (
        tourCurrency === "USD" &&
        data.collectedCurrency !== undefined &&
        data.collectedCurrency !== "MXN"
      ) {
        throw new BusinessRuleError(
          "En un tour en USD el monto recibido o devuelto se captura en pesos (MXN).",
        );
      }

      // Tour cancelado por la agencia (regla 18): Modo Auditoría con una excepción, los reembolsos.
      if (booking.tour.cancelledAt && data.type !== "REFUND") {
        throw new ConflictError(
          "El tour fue cancelado por la agencia: solo se pueden registrar reembolsos.",
        );
      }

      const ledger = await BookingLedgerService.load(tx, bookingId);

      // Devolución (libro contable, regla 18): solo con saldo a favor (pagado neto > obligación), en
      // una reserva activa o cancelada. En un tour cancelado por la agencia la obligación es $0 y todo
      // lo pagado es saldo a favor. Tope exacto: `refundableSurplus`. Un abono mal capturado se anula.
      if (data.type === "REFUND") {
        if (ledger.refundableSurplus <= 0) {
          throw new ConflictError(
            "Solo se registra un reembolso cuando la agencia cancela el tour o cuando la reserva tiene saldo a devolver. Para corregir un abono mal capturado, anúlalo.",
          );
        }
        if (data.amount > ledger.refundableSurplus + 0.005) {
          throw new BusinessRuleError(
            `El reembolso (${formatMoney(data.amount, tourCurrency)}) supera el saldo a reembolsar (${formatMoney(ledger.refundableSurplus, tourCurrency)}).`,
          );
        }
      }

      if (data.type === "PAYMENT") {
        // Una reserva cancelada no recibe abonos (decisión del usuario, 2026-11-17).
        if (booking.status === "CANCELLED") {
          throw new ConflictError("La reserva está cancelada: ya no se pueden registrar abonos.");
        }
        // Un abono nunca supera el saldo pendiente (decisión del usuario, 2026-11-17).
        if (data.amount > ledger.balance + 0.005) {
          throw new BusinessRuleError(
            `El abono no puede superar el saldo pendiente de ${formatMoney(
              Math.max(0, ledger.balance),
              tourCurrency,
            )}.`,
          );
        }
      }

      const newPayment = await BookingLedgerService.insertPayment(tx, {
        agencyId,
        bookingId,
        type: data.type,
        amount: data.amount,
        currency: data.currency,
        collectedAmount: data.collectedAmount,
        exchangeRate: data.exchangeRate,
        method: data.method,
        referenceInfo: data.referenceInfo,
        createdByUserId,
      });
      await tx
        .update(bookings)
        .set({ lastPaymentMethod: data.method, updatedAt: new Date().toISOString() })
        .where(eq(bookings.id, bookingId));

      // Caché de la reserva + estado derivado (al cubrir el anticipo pasa a CONFIRMED).
      return {
        payment: newPayment,
        bookingBalance: await PaymentService.readBalance(tx, bookingId),
      };
    });
  }

  /**
   * Anula un abono con un contra-asiento `VOID` ligado por `voidedPaymentId` (una sola anulación por
   * abono: validación + índice único parcial). En una reserva cancelada por el CLIENTE la retención
   * se ajusta a lo realmente abonado: se anulan sus cargos y, si queda dinero, se crea uno nuevo por
   * el pagado neto (decisión 7 del libro contable).
   */
  static async voidPayment(
    bookingId: string,
    paymentId: string,
    reason: string,
    agencyId: string,
    createdByUserId: string,
  ) {
    return db.transaction(async (tx) => {
      // 0. Candado de la reserva: dos anulaciones simultáneas del mismo abono se serializan.
      await lockBookingForUpdate(tx, bookingId, agencyId);

      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, status: true },
        with: {
          tour: {
            columns: {
              departureDateTime: true,
              returnDate: true,
              cancelledAt: true,
              currency: true,
            },
          },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada o no pertenece a esta agencia");
      // Modo Auditoría (OBS-004): no se anulan abonos de un tour FINALIZADO o CANCELADO.
      assertTourNotInAuditMode(booking.tour);

      const originalPayment = await tx.query.payments.findFirst({
        where: and(
          eq(payments.bookingId, bookingId),
          eq(payments.agencyId, agencyId),
          eq(payments.id, paymentId),
        ),
      });
      if (!originalPayment) {
        throw new NotFoundError("El abono no existe o no pertenece a esta reserva");
      }
      // Un reembolso o una anulación no se anulan (409).
      if (originalPayment.type !== "PAYMENT") {
        throw new ConflictError("Solo se pueden anular abonos directos");
      }
      const existingVoid = await tx.query.payments.findFirst({
        where: eq(payments.voidedPaymentId, originalPayment.id),
        columns: { id: true },
      });
      if (existingVoid) throw new ConflictError("Este abono ya fue anulado.");

      // Una anulación no puede dejar lo pagado en negativo: si ese dinero ya se devolvió con un
      // reembolso, anularlo lo descontaría dos veces.
      const ledger = await BookingLedgerService.load(tx, bookingId);
      const amount = Math.abs(Number(originalPayment.amount));
      const netPaidAfter = Math.round((ledger.netPaid - amount) * 100) / 100;
      if (netPaidAfter < -0.005) {
        throw new ConflictError(
          "No se puede anular: ese dinero ya se devolvió con un reembolso y lo pagado quedaría en negativo.",
        );
      }

      const [voidRecord] = await tx
        .insert(payments)
        .values({
          agencyId,
          bookingId,
          type: "VOID",
          voidedPaymentId: originalPayment.id,
          amount: -amount,
          currency: originalPayment.currency,
          // La auditoría de caja en pesos también se compensa, para que el corte cierre en cero.
          collectedAmount:
            originalPayment.collectedAmount !== null
              ? -Math.abs(Number(originalPayment.collectedAmount))
              : null,
          collectedCurrency: originalPayment.collectedCurrency,
          exchangeRate: originalPayment.exchangeRate,
          method: originalPayment.method,
          referenceInfo: `Anulación: ${reason}`,
          createdByUserId,
        })
        .returning();
      if (!voidRecord) throw new Error("Error al generar el registro de anulación");

      // Reserva cancelada por el cliente: la retención no puede quedar por encima de lo abonado.
      if (booking.status === "CANCELLED" && !booking.tour.cancelledAt) {
        const now = new Date().toISOString();
        const activeCharges = (
          await tx.query.bookingCharges.findMany({
            where: eq(bookingCharges.bookingId, bookingId),
            columns: { id: true, amount: true, voidedAt: true, collectedMxnEquivalent: true },
          })
        ).filter((charge) => !charge.voidedAt);
        for (const charge of activeCharges) {
          await tx
            .update(bookingCharges)
            .set({
              voidedAt: now,
              voidedByUserId: createdByUserId,
              voidedReason: `Ajuste por anulación de abono: ${reason}`.slice(0, 300),
            })
            .where(eq(bookingCharges.id, charge.id));
        }
        if (netPaidAfter > 0.005) {
          const previousTotal = activeCharges.reduce((sum, c) => sum + Number(c.amount), 0);
          const previousMxn = activeCharges.reduce(
            (sum, c) => sum + Number(c.collectedMxnEquivalent ?? 0),
            0,
          );
          // Tours USD: el equivalente en pesos se ajusta en la misma proporción que la retención.
          const mxnEquivalent =
            booking.tour.currency === "USD" && previousTotal > 0 && previousMxn > 0
              ? Math.round(((previousMxn * netPaidAfter) / previousTotal) * 100) / 100
              : null;
          await tx
            .insert(bookingCharges)
            .values({
              agencyId,
              bookingId,
              bookingPassengerId: null,
              type: "CANCELLATION_RETENTION",
              amount: netPaidAfter,
              collectedMxnEquivalent: mxnEquivalent,
              reason: "Retención ajustada por anulación de abono",
              createdByUserId,
            })
            .returning();
        }
      }

      return {
        voidRecord,
        bookingBalance: await PaymentService.readBalance(tx, bookingId),
      };
    });
  }

  /** Recalcula la caché de la reserva y devuelve el resumen que espera el front. */
  private static async readBalance(tx: DbTransaction, bookingId: string) {
    const ledger = await BookingLedgerService.recalculate(tx, bookingId);
    return {
      totalPrice: ledger.totalObligation,
      amountPaid: ledger.netPaid,
      remainingBalance: Math.max(0, ledger.balance),
      paymentStatus: ledger.paymentStatus,
    };
  }
}
