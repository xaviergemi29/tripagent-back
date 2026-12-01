import { eq, and, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { BookingLedgerService } from "../bookings/booking-ledger.service.js";
import { LodgingService } from "../lodging/lodging.service.js";
import { lockBookingForUpdate } from "../bookings/booking-lock.util.js";
import { assertTourNotInAuditMode } from "../../shared/utils/tour-audit-mode.util.js";
import { ConflictError, NotFoundError } from "../../shared/errors/domain-errors.js";
import { bookings, bookingPassengers, magicTokens } from "../../db/schema.js";
import type { CancellationResolutionBody } from "../bookings/booking.schema.js";

export class BookingPassengerService {
  /**
   * Baja de un acompañante con resolución del dinero (libro contable): el lugar sale de la ecuación
   * (`numberPassengers − 1`), y lo abonado se transfiere a la reserva, se retiene (cargo) o se
   * devuelve (REFUND en el momento), combinables. Tope: retención + devolución ≤ min(abonado
   * disponible, precio pactado del lugar).
   */
  static async cancelPassenger(
    bookingId: string,
    travelerId: string,
    resolution: CancellationResolutionBody,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      await lockBookingForUpdate(tx, bookingId, agencyId);

      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, status: true },
        with: {
          tour: {
            columns: {
              currency: true,
              departureDateTime: true,
              returnDate: true,
              cancelledAt: true,
            },
          },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada");
      // Modo Auditoría (OBS-004): un tour FINALIZADO o CANCELADO no admite bajas.
      assertTourNotInAuditMode(booking.tour);
      if (booking.status === "CANCELLED") {
        throw new ConflictError("La reserva ya está cancelada por completo");
      }

      // El pasajero debe pertenecer a la reserva (404) y seguir activo (409 si ya se dio de baja).
      const passengerRows = await tx.query.bookingPassengers.findMany({
        where: and(
          eq(bookingPassengers.bookingId, bookingId),
          eq(bookingPassengers.travelerId, travelerId),
        ),
      });
      const targetPassenger = passengerRows.find((row) => row.status === "ACTIVE");
      if (!targetPassenger) {
        if (passengerRows.length > 0) throw new ConflictError("Este pasajero ya fue dado de baja.");
        throw new NotFoundError("El pasajero no pertenece a esta reserva.");
      }
      // El titular es el responsable financiero: primero se promueve a otro adulto o se cancela todo.
      if (targetPassenger.isTitular) {
        throw new ConflictError(
          "No se puede dar de baja al titular: promueve a otro adulto como titular o cancela la reserva completa.",
        );
      }
      const activePassengers = await tx.query.bookingPassengers.findMany({
        where: and(
          eq(bookingPassengers.bookingId, bookingId),
          eq(bookingPassengers.status, "ACTIVE"),
        ),
        columns: { id: true },
      });
      if (activePassengers.length <= 1) {
        throw new ConflictError(
          "Es el último pasajero activo. Usa la función de Cancelación Total.",
        );
      }

      // Validación del dinero ANTES de escribir.
      const ledgerBefore = await BookingLedgerService.load(tx, bookingId);
      BookingLedgerService.assertResolution({
        ledger: ledgerBefore,
        resolution,
        leavingSeats: 1,
        mustSettleAll: false,
        currency: booking.tour.currency,
      });

      const now = new Date().toISOString();
      await tx
        .update(bookingPassengers)
        .set({
          status: "CANCELLED",
          seatLabel: null,
          cancelledAt: now,
          cancelledByUserId: userId,
          updatedAt: now,
        })
        .where(eq(bookingPassengers.id, targetPassenger.id));
      // Sin lugar en el tour, tampoco conserva cama de hospedaje (OBS-046).
      await LodgingService.releaseAssignmentsForPassengers(tx, agencyId, [targetPassenger.id]);
      await tx
        .update(magicTokens)
        .set({ numberPassengers: sql`${magicTokens.numberPassengers} - 1` })
        .where(eq(magicTokens.bookingId, bookingId));

      const { charge, refund } = await BookingLedgerService.writeResolution(tx, {
        agencyId,
        bookingId,
        bookingPassengerId: targetPassenger.id,
        currency: booking.tour.currency,
        resolution,
        userId,
      });
      // Grupo más chico = menor anticipo requerido: el estado PENDING ⇄ CONFIRMED se recalcula.
      const ledger = await BookingLedgerService.recalculate(tx, bookingId);

      return {
        message: "Pasajero cancelado exitosamente.",
        freedSeats: 1,
        financialSummary: {
          baseActive: ledger.baseActive,
          chargesTotal: ledger.chargesTotal,
          totalObligation: ledger.totalObligation,
          netPaid: ledger.netPaid,
          balance: ledger.balance,
          refundableSurplus: ledger.refundableSurplus,
          charge,
          refund,
        },
      };
    });
  }
}
