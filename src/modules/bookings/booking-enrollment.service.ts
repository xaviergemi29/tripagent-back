import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { db, type DbTransaction } from "../../db/index.js";
import { bookingPassengers, bookings, magicTokens, tours, travelers } from "../../db/schema.js";
import type { CountryCode } from "libphonenumber-js";
import { BookingCapacityService } from "./booking-capacity.service.js";
import { BookingLedgerService } from "./booking-ledger.service.js";
import { generateGroupReference, generateMagicToken } from "./booking.service.js";
import type { DirectEnrollmentBody } from "./booking.schema.js";
import { CONFLICT_CODE } from "../../shared/constants/domain.constants.js";
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from "../../shared/errors/domain-errors.js";
import {
  ADULT_AGE,
  MINOR_HOLDER_ERROR,
  hasReachedAge,
} from "../../shared/utils/mexico-date.util.js";
import { assertTourNotInAuditMode } from "../../shared/utils/tour-audit-mode.util.js";
import { findBoardingPoint } from "../../shared/utils/boarding-point.util.js";
import { fillEmptyTravelerFields } from "../../shared/utils/traveler-merge.util.js";
import { getRequiredDeposit } from "../../shared/utils/booking-rules.util.js";

interface PersonInput {
  fullName: string;
  whatsapp?: string | undefined;
  whatsappCountry?: CountryCode | null | undefined;
  email?: string | null | undefined;
  birthDate: string;
  emergencyContactName?: string | undefined;
  emergencyContactPhone?: string | undefined;
  emergencyContactCountry?: CountryCode | null | undefined;
}

/**
 * Inscripción directa del operador (Centro de Control): registra al titular y a sus acompañantes
 * con los datos completos, sin pasar por el Magic Link de registro. Nace como una reserva ya
 * registrada (`PENDING`, o `CONFIRMED` si el anticipo es $0) y conserva el Magic Link para
 * consultar saldo y pase de abordaje. No genera avisos in-app (regla 23: solo acciones del viajero).
 */
export class BookingEnrollmentService {
  static async enroll(
    tourId: string,
    data: DirectEnrollmentBody,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      const tour = await tx.query.tours.findFirst({
        where: and(eq(tours.id, tourId), eq(tours.agencyId, agencyId), isNull(tours.deletedAt)),
        columns: {
          id: true,
          agencyId: true,
          price: true,
          currency: true,
          depositPerPerson: true,
          boardingPoints: true,
          departureDateTime: true,
          returnDate: true,
          cancelledAt: true,
        },
      });
      if (!tour) throw new NotFoundError("Tour no encontrado");
      assertTourNotInAuditMode(tour);

      const { titular, companions } = data;
      const totalSeats = 1 + companions.length;

      // Cupo atómico: bloquea la fila del tour hasta el commit (orden fijo tour → reserva).
      const { availableSeats } = await BookingCapacityService.assertSeatsAvailable(
        tx,
        tour.id,
        totalSeats,
      );

      const resolvePoint = (value: string | undefined): string | null => {
        if (tour.boardingPoints.length === 0) return value ?? null;
        if (!value) {
          throw new BusinessRuleError("Debes seleccionar el punto de abordaje");
        }
        const point = findBoardingPoint(value, tour.boardingPoints);
        if (!point) {
          throw new BusinessRuleError(`El punto de abordaje "${value}" no existe en este tour`);
        }
        return point.id;
      };
      const titularPoint = resolvePoint(titular.boardingPoint);
      const companionPoints = companions.map((c) =>
        c.inheritTitularBoardingPoint ? titularPoint : resolvePoint(c.boardingPoint),
      );

      const titularId = await BookingEnrollmentService.resolveTraveler(tx, agencyId, titular, true);
      const companionIds: string[] = [];
      for (const companion of companions) {
        const emergency = companion.inheritTitularEmergencyContact ? titular : companion;
        companionIds.push(
          await BookingEnrollmentService.resolveTraveler(
            tx,
            agencyId,
            {
              ...companion,
              emergencyContactName: emergency.emergencyContactName,
              emergencyContactPhone: emergency.emergencyContactPhone,
              emergencyContactCountry: emergency.emergencyContactCountry,
            },
            false,
          ),
        );
      }

      const allIds = [titularId, ...companionIds];
      if (new Set(allIds).size !== allIds.length) {
        throw new BusinessRuleError("Un mismo viajero aparece más de una vez en el grupo");
      }

      // Nadie del grupo puede tener ya un lugar vigente en este tour.
      const alreadyInTour = await tx.query.bookingPassengers.findMany({
        where: and(
          inArray(bookingPassengers.travelerId, allIds),
          eq(bookingPassengers.status, "ACTIVE"),
          inArray(
            bookingPassengers.bookingId,
            tx
              .select({ id: bookings.id })
              .from(bookings)
              .where(
                and(
                  eq(bookings.tourId, tour.id),
                  ne(bookings.status, "CANCELLED"),
                  isNull(bookings.deletedAt),
                ),
              ),
          ),
        ),
        columns: { travelerId: true },
        with: { traveler: { columns: { fullName: true } } },
      });
      if (alreadyInTour.length > 0) {
        const names = alreadyInTour.map((p) => p.traveler.fullName).join(", ");
        throw new ConflictError(
          `Ya cuenta con un lugar en este tour: ${names}.`,
          CONFLICT_CODE.ALREADY_BOOKED,
        );
      }

      const unitPrice = Number(tour.price);
      const [booking] = await tx
        .insert(bookings)
        .values({
          agencyId,
          tourId: tour.id,
          travelerId: titularId,
          groupReference: generateGroupReference(),
          totalPrice: unitPrice * totalSeats,
          unitPrice,
          amountPaid: 0,
          // Registro completo: el estado definitivo (PENDING / CONFIRMED) lo deriva `recalculate`.
          status: "PENDING",
          paymentStatus: "PENDING",
        })
        .returning({ id: bookings.id, groupReference: bookings.groupReference });
      if (!booking) throw new Error("No se pudo crear la reserva");

      await tx.insert(bookingPassengers).values([
        {
          bookingId: booking.id,
          travelerId: titularId,
          isTitular: true,
          passengerType: "ADULT" as const,
          boardingPoint: titularPoint,
        },
        ...companions.map((companion, index) => ({
          bookingId: booking.id,
          travelerId: companionIds[index] as string,
          isTitular: false,
          passengerType: companion.passengerType,
          boardingPoint: companionPoints[index] ?? null,
        })),
      ]);

      const token = generateMagicToken();
      // expiresAt es obligatorio en la BD, pero el enlace NO vence (decisión del PM): no se valida.
      const expires = new Date();
      expires.setHours(expires.getHours() + 48);
      await tx.insert(magicTokens).values({
        agencyId,
        tourId: tour.id,
        bookingId: booking.id,
        token,
        numberPassengers: totalSeats,
        currentUses: 1,
        expiresAt: expires.toISOString(),
        createdByUserId: userId,
      });

      const ledger = await BookingLedgerService.recalculate(tx, booking.id);
      const created = await tx.query.bookings.findFirst({
        where: eq(bookings.id, booking.id),
        columns: { status: true, paymentStatus: true },
      });

      return {
        bookingId: booking.id,
        groupReference: booking.groupReference,
        status: created?.status ?? "PENDING",
        paymentStatus: ledger.paymentStatus,
        totalPassengers: totalSeats,
        totalPrice: ledger.totalObligation,
        requiredDeposit: getRequiredDeposit(Number(tour.depositPerPerson), totalSeats),
        currency: tour.currency,
        token,
        availableSeats: availableSeats - totalSeats,
        titular: {
          travelerId: titularId,
          fullName: titular.fullName,
          boardingPoint: titularPoint,
        },
        companions: companions.map((companion, index) => ({
          travelerId: companionIds[index] as string,
          fullName: companion.fullName,
          passengerType: companion.passengerType,
          boardingPoint: companionPoints[index] ?? null,
        })),
      };
    });
  }

  /**
   * Find-or-create por (agencia, WhatsApp) entre los viajeros vigentes. Uno existente solo
   * completa sus campos vacíos (regla 3); sin WhatsApp (menores) siempre se crea uno nuevo.
   */
  private static async resolveTraveler(
    tx: DbTransaction,
    agencyId: string,
    person: PersonInput,
    isTitular: boolean,
  ): Promise<string> {
    const existing = person.whatsapp
      ? await tx.query.travelers.findFirst({
          where: and(
            eq(travelers.agencyId, agencyId),
            eq(travelers.whatsappPhone, person.whatsapp),
            isNull(travelers.deletedAt),
          ),
        })
      : undefined;

    if (existing) {
      // Con un viajero ya guardado manda su fecha de nacimiento (el titular nunca es menor).
      if (isTitular) {
        const effectiveBirthDate = existing.birthDate || person.birthDate;
        if (!hasReachedAge(effectiveBirthDate, ADULT_AGE)) {
          throw new BusinessRuleError(MINOR_HOLDER_ERROR);
        }
      }
      const patch = fillEmptyTravelerFields(existing, person);
      if (Object.keys(patch).length > 0) {
        await tx
          .update(travelers)
          .set({ ...patch, updatedAt: new Date().toISOString() })
          .where(eq(travelers.id, existing.id));
      }
      return existing.id;
    }

    const [created] = await tx
      .insert(travelers)
      .values({
        agencyId,
        fullName: person.fullName,
        whatsappPhone: person.whatsapp ?? null,
        whatsappCountry: person.whatsapp ? (person.whatsappCountry ?? null) : null,
        email: person.email ?? null,
        // NOT NULL: cadena vacía mientras el viajero no tenga contacto de emergencia.
        emergencyContactName: person.emergencyContactName ?? "",
        emergencyContactPhone: person.emergencyContactPhone ?? "",
        emergencyContactCountry: person.emergencyContactPhone
          ? (person.emergencyContactCountry ?? null)
          : null,
        birthDate: person.birthDate,
      })
      .returning({ id: travelers.id });
    if (!created) throw new Error("No se pudo crear el viajero");
    return created.id;
  }
}
