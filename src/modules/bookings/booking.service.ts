import {
  ADULT_AGE,
  MINOR_HOLDER_ERROR,
  hasReachedAge,
} from "../../shared/utils/mexico-date.util.js";
import { and, count, eq, inArray, isNull, ne } from "drizzle-orm";
import { db, type DbTransaction } from "../../db/index.js";
import type {
  CancellationResolutionBody,
  PublicRegisterBody,
  CreatePublicPreBookingBody,
  CreateReservationBookingBody,
  TransferPassengerBody,
} from "./booking.schema.js";
import {
  bookingCharges,
  bookingPassengers,
  bookings,
  magicTokens,
  tours,
  travelers,
} from "../../db/schema.js";
import nodeCrypto from "node:crypto";
import { BookingStatusService } from "./booking-status.service.js";
import { BookingCapacityService } from "./booking-capacity.service.js";
import { NotificationService } from "../notifications/notifications.service.js";
import { lockBookingForUpdate } from "./booking-lock.util.js";
import {
  PUBLIC_BOOKINGS_PAUSED_MESSAGE,
  isAgencyReadOnly,
} from "../../shared/utils/subscription.util.js";
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/domain-errors.js";
import {
  HOLDER_PHONE_MISMATCH_CODE,
  HOLDER_PHONE_MISMATCH_MESSAGE,
} from "../../shared/security/holder-access-token.js";
import { getTourTemporalStatus } from "../../shared/utils/tour-status.util.js";
import { assertTourNotInAuditMode } from "../../shared/utils/tour-audit-mode.util.js";
import { BookingLedgerService } from "./booking-ledger.service.js";
import { LodgingService } from "../lodging/lodging.service.js";
import {
  confirmLegacyPhone,
  fillEmptyTravelerFields,
} from "../../shared/utils/traveler-merge.util.js";
import { isSamePhone, phoneLookupCandidates } from "../../shared/utils/phone.util.js";
import type { CountryCode } from "libphonenumber-js";
import {
  CONFLICT_CODE,
  NOTIFICATION_TYPE,
  PASSENGER_ROLE,
  TOUR_TEMPORAL_STATUS,
} from "../../shared/constants/domain.constants.js";

/**
 * Referencia legible del grupo (`GRP-XXXXXXXX`). Usa el generador criptográfico (antes
 * `Math.random`, predecible); no es un secreto, pero así no se pueden adivinar ni repetir en serie.
 */
const generateGroupReference = (length = 8): string => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let result = "";
  for (let i = 0; i < length; i++) result += chars.charAt(nodeCrypto.randomInt(chars.length));
  return `GRP-${result}`;
};

/** Token del Magic Link: 128 bits aleatorios (UUID v4 sin guiones). */
const generateMagicToken = (): string => nodeCrypto.randomUUID().replace(/-/g, "");

/** Datos mínimos para apartar lugares (apartado rápido del operador o pre-reserva del folleto). */
interface ReserveSeatsInput {
  fullName: string;
  /** E.164 (el schema ya lo normalizó). */
  whatsapp: string;
  /** País del número; `null`/`undefined` = sin confirmar (cliente anterior al selector de lada). */
  whatsappCountry: CountryCode | null | undefined;
  email: string | null;
  numberPassengers: number;
  /** Operador que hizo el apartado rápido; `null` en la pre-reserva pública del folleto. */
  createdByUserId: string | null;
}

export class BookingService {
  /**
   * Registro del grupo desde el Magic Link (`POST /bookings/public/register`). El tenant sale del
   * token, nunca del cliente. El schema exige `privacyNoticeAccepted: true` (regla 19).
   */
  static async processGroupBooking(data: PublicRegisterBody) {
    // `privacyNoticeAccepted` siempre es `true` (z.literal): no se guarda tal cual, sino su fecha.
    const { token, privacyNoticeAccepted: _accepted, ...payload } = data;

    return db.transaction(async (tx) => {
      // 1. Validar el Token de Seguridad
      const magicToken = await tx.query.magicTokens.findFirst({
        where: eq(magicTokens.token, token),
      });

      if (!magicToken?.bookingId) throw new NotFoundError("Token inválido o no encontrado");
      const bookingId = magicToken.bookingId;

      const totalRequestedPassengers = 1 + (payload.hasCompanions ? payload.companions.length : 0);
      if (totalRequestedPassengers > magicToken.numberPassengers) {
        throw new BusinessRuleError(
          `Violación de integridad: Has intentado registrar ${totalRequestedPassengers} pasajeros, pero tu reserva solo ampara ${magicToken.numberPassengers} lugares.`,
        );
      }

      const agencyId = magicToken.agencyId;

      // 2. Encontrar el Tour
      const tour = await tx.query.tours.findFirst({
        where: eq(tours.id, magicToken.tourId),
        with: {
          agency: {
            columns: { name: true, phone: true },
            with: {
              bankAccounts: {
                columns: {
                  bankName: true,
                  accountHolder: true,
                  clabeNumber: true,
                  cardNumber: true,
                },
                orderBy: (account, { asc }) => [asc(account.position), asc(account.id)],
              },
            },
          },
        },
      });
      if (!tour) throw new NotFoundError("Tour no encontrado");

      // 🚀 FIX 2: Obtener la reserva directamente desde el token (Evita fallos si hubo typos en el celular)
      const existingBooking = await tx.query.bookings.findFirst({
        where: eq(bookings.id, bookingId),
      });

      if (!existingBooking || existingBooking.status === "CANCELLED") {
        throw new NotFoundError("Reserva no encontrada o previamente cancelada.");
      }

      // Seguridad: el formulario solo se llena una vez. El Magic Link no vence, así que sin este
      // candado quien tuviera el enlace podría reenviar el registro en cualquier momento (incluso
      // pagado) para reasignar al titular, sobrescribir datos de otro cliente de la agencia
      // (find-or-update por teléfono) o agregar acompañantes por encima de los lugares apartados.
      // Los cambios posteriores los hace el operador (transferir, agregar o liberar lugares).
      if (existingBooking.status !== "AWAITING_REGISTRATION") {
        throw new ConflictError(
          "Esta reserva ya fue registrada. Si necesitas cambiar algún dato, contacta a tu agencia.",
        );
      }

      // El WhatsApp del titular es el que se verificó con `X-Holder-Token` (decisión del usuario,
      // 2026-11-29): el token liga la reserva, y el número enviado debe ser el del titular guardado.
      const verifiedHolder = await tx.query.travelers.findFirst({
        where: and(eq(travelers.id, existingBooking.travelerId), eq(travelers.agencyId, agencyId)),
        columns: { whatsappPhone: true },
      });
      if (!isSamePhone(payload.mainClient.whatsappPhone, verifiedHolder?.whatsappPhone)) {
        throw new ForbiddenError(HOLDER_PHONE_MISMATCH_MESSAGE, HOLDER_PHONE_MISMATCH_CODE);
      }

      // 3. Enriquecer al Titular (Find-or-Update)
      let mainTravelerId: string;
      // Mismo criterio que el índice único (agencia, WhatsApp) de viajeros NO borrados: antes un
      // viajero dado de baja podía quedar como titular de la reserva (invisible en el CRM).
      const existingTitular = await tx.query.travelers.findFirst({
        where: and(
          eq(travelers.agencyId, agencyId),
          // E.164 y, mientras convivan, los 10 dígitos anteriores del mismo número.
          inArray(travelers.whatsappPhone, phoneLookupCandidates(payload.mainClient.whatsappPhone)),
          isNull(travelers.deletedAt),
        ),
      });

      // Un menor nunca es titular (2026-11-23). Con un viajero ya registrado manda su fecha guardada
      // (regla 3: no se sobrescribe), así que se revisa la fecha efectiva, no solo la enviada.
      const holderBirthDate = existingTitular?.birthDate || payload.mainClient.birthDate;
      if (holderBirthDate && !hasReachedAge(holderBirthDate, ADULT_AGE)) {
        throw new BusinessRuleError(MINOR_HOLDER_ERROR);
      }

      if (existingTitular) {
        // Solo se completan los campos vacíos del perfil (decisión del PM, 2026-11-14) y, si el
        // número era anterior al selector de lada, se confirma con el país que eligió el cliente.
        const patch = {
          ...fillEmptyTravelerFields(existingTitular, payload.mainClient),
          ...confirmLegacyPhone(existingTitular, payload.mainClient),
        };
        if (Object.keys(patch).length > 0) {
          await tx
            .update(travelers)
            .set({ ...patch, updatedAt: new Date().toISOString() })
            .where(eq(travelers.id, existingTitular.id));
        }
        mainTravelerId = existingTitular.id;
      } else {
        const [newMain] = await tx
          .insert(travelers)
          .values({ agencyId, ...payload.mainClient })
          .returning({ id: travelers.id });
        if (!newMain) throw new Error("No se pudo crear el viajero");
        mainTravelerId = newMain.id;
      }

      await tx
        .update(bookings)
        .set({
          travelerId: mainTravelerId,
          // Constancia de la aceptación del aviso de privacidad (LFPDPPP).
          privacyNoticeAcceptedAt: new Date().toISOString(),
        })
        .where(eq(bookings.id, existingBooking.id));

      // Aseguramos el punto de abordaje del titular en el manifiesto
      await tx
        .update(bookingPassengers)
        .set({
          travelerId: mainTravelerId,
          boardingPoint: payload.mainClient.boardingPoint,
          passengerType: "ADULT",
        })
        .where(
          and(
            eq(bookingPassengers.bookingId, existingBooking.id),
            eq(bookingPassengers.isTitular, true), // Nos aseguramos de actualizar la fila maestra
          ),
        );

      // 4. Procesar Acompañantes
      const companionTravelerIds: string[] = [];
      const companionTypeMap = new Map<string, "ADULT" | "CHILD">();
      const companionBoardingMap = new Map<string, string>();

      if (payload.hasCompanions && payload.companions.length > 0) {
        for (const comp of payload.companions) {
          let compId: string;
          const existingComp = comp.whatsappPhone
            ? await tx.query.travelers.findFirst({
                where: and(
                  eq(travelers.agencyId, agencyId),
                  inArray(travelers.whatsappPhone, phoneLookupCandidates(comp.whatsappPhone)),
                  isNull(travelers.deletedAt),
                ),
              })
            : null;

          if (existingComp) {
            // Solo se completan los campos vacíos del perfil (decisión del PM, 2026-11-14).
            const patch = {
              ...fillEmptyTravelerFields(existingComp, comp),
              ...confirmLegacyPhone(existingComp, comp),
            };
            if (Object.keys(patch).length > 0) {
              await tx
                .update(travelers)
                .set({ ...patch, updatedAt: new Date().toISOString() })
                .where(eq(travelers.id, existingComp.id));
            }
            compId = existingComp.id;
          } else {
            const [newComp] = await tx
              .insert(travelers)
              .values({
                agencyId,
                fullName: comp.fullName,
                whatsappPhone: comp.whatsappPhone,
                whatsappCountry: comp.whatsappPhone ? (comp.whatsappCountry ?? null) : null,
                email: comp.email,
                emergencyContactName: comp.emergencyContactName,
                emergencyContactPhone: comp.emergencyContactPhone,
                emergencyContactCountry: comp.emergencyContactCountry ?? null,
                birthDate: comp.birthDate,
              })
              .returning({ id: travelers.id });
            if (!newComp) throw new Error("No se pudo crear el acompañante");
            compId = newComp.id;
          }
          companionTravelerIds.push(compId);
          companionTypeMap.set(compId, comp.passengerType);
          companionBoardingMap.set(compId, comp.boardingPoint);
        }
      }

      // 5. Agregar nuevos pasajeros al manifiesto
      const existingPassengers = await tx.query.bookingPassengers.findMany({
        where: eq(bookingPassengers.bookingId, existingBooking.id),
      });

      const passengerIdsInBus = existingPassengers.map((p) => p.travelerId);
      const newPassengersToInsert = companionTravelerIds.filter(
        (id) => !passengerIdsInBus.includes(id),
      );

      if (newPassengersToInsert.length > 0) {
        const existingCompanionsInTour = await tx.query.bookingPassengers.findFirst({
          where: and(
            inArray(bookingPassengers.travelerId, newPassengersToInsert),
            // Solo cuenta un lugar vigente: un acompañante dado de baja puede volver (regla 2).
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
        });

        if (existingCompanionsInTour) {
          throw new ConflictError(
            "Uno de los acompañantes ingresados ya cuenta con un lugar en este tour bajo otra reserva.",
          );
        }

        const passengersData = newPassengersToInsert.map((travelerId) => ({
          bookingId: existingBooking.id,
          travelerId: travelerId,
          isTitular: false,
          passengerType: companionTypeMap.get(travelerId) || "ADULT",
          boardingPoint: companionBoardingMap.get(travelerId) || null,
        }));
        await tx.insert(bookingPassengers).values(passengersData);
      }

      // 6. Quemar uso del Token y Finalizar
      await tx
        .update(magicTokens)
        .set({ currentUses: magicToken.currentUses + 1 })
        .where(eq(magicTokens.id, magicToken.id));

      // El formulario quedó lleno: sale de AWAITING_REGISTRATION y el estado se deriva
      // (CONFIRMED si ya cubría el anticipo, p. ej. pagó antes de registrarse).
      await BookingStatusService.syncStatus(tx, existingBooking.id, { formCompleted: true });

      // Aviso in-app para la agencia (2026-11-22), en la misma transacción que el registro.
      await NotificationService.create(tx, {
        agencyId,
        tourId: tour.id,
        bookingId: existingBooking.id,
        type: NOTIFICATION_TYPE.BOOKING_COMPLETED,
        travelerName: payload.mainClient.fullName,
        tourTitle: tour.title,
        seatsCount: totalRequestedPassengers,
      });

      const companionNames: string[] =
        payload.companions?.map((c) => c.fullName.trim()).filter(Boolean) || [];

      return {
        bookingId: existingBooking.id,
        agencyName: tour.agency.name,
        agencyPhone: tour.agency.phone,
        titularName: payload.mainClient.fullName,
        companionNames,
        totalAmount: Number(existingBooking.totalPrice),
        depositAmount:
          tour.depositPerPerson > 0
            ? Number(tour.depositPerPerson) * totalRequestedPassengers
            : null,
        acceptsBankTransfer: tour.acceptsBankTransfer,
        bankAccounts: tour.agency.bankAccounts.map((account) => ({
          bankName: account.bankName,
          accountHolder: account.accountHolder,
          clabeNumber: account.clabeNumber,
          // Tarjeta opcional: se muestra en pantalla; el PDF no la imprime (OBS-030 reabierto, 2026-11-29).
          cardNumber: account.cardNumber?.trim() || null,
        })),
        acceptsCreditCard: tour.acceptsCreditCard,
        message: "Registro completado con éxito.",
      };
    });
  }
  /** Apartado rápido del operador (sesión): el tour debe ser de su agencia. */
  static async createQuickBooking(
    tourId: string,
    data: CreateReservationBookingBody,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      const tour = await tx.query.tours.findFirst({
        where: and(eq(tours.id, tourId), eq(tours.agencyId, agencyId)),
        columns: {
          id: true,
          agencyId: true,
          price: true,
          departureDateTime: true,
          returnDate: true,
          cancelledAt: true,
        },
      });
      if (!tour) throw new NotFoundError("Tour no encontrado");
      // Un tour FINALIZADO o CANCELADO ya no vende (Modo Auditoría, regla 9; OBS-004).
      assertTourNotInAuditMode(tour);

      return BookingService.reserveSeats(tx, tour, {
        fullName: data.fullName,
        whatsapp: data.whatsapp,
        whatsappCountry: data.whatsappCountry,
        email: data.email,
        numberPassengers: data.numberPassengers,
        createdByUserId: userId,
      });
    });
  }

  /**
   * Pre-reserva pública desde el folleto. Nace igual que un apartado rápido
   * (AWAITING_REGISTRATION + Magic Link); el operador comparte el enlace por WhatsApp.
   * No devuelve el token ni identificadores al cliente.
   */
  static async createPublicPreBooking(data: CreatePublicPreBookingBody): Promise<void> {
    return db.transaction(async (tx) => {
      const tour = await tx.query.tours.findFirst({
        where: and(eq(tours.id, data.tourId), isNull(tours.deletedAt), isNull(tours.cancelledAt)),
        columns: {
          id: true,
          agencyId: true,
          title: true,
          price: true,
          departureDateTime: true,
          returnDate: true,
          cancelledAt: true,
        },
        with: {
          agency: {
            columns: {
              subscriptionStatus: true,
              trialEndsAt: true,
              createdAt: true,
              subscriptionPeriodEndsAt: true,
            },
          },
        },
      });
      if (!tour) throw new NotFoundError("Tour no encontrado");

      if (
        getTourTemporalStatus(tour.departureDateTime, tour.cancelledAt, tour.returnDate) !==
        TOUR_TEMPORAL_STATUS.UPCOMING
      ) {
        throw new ConflictError(
          "Este tour ya no admite reservas en línea.",
          CONFLICT_CODE.BOOKINGS_CLOSED,
        );
      }
      // Agencia en Modo Solo Lectura (2026-11-18): el folleto sigue visible, sin pre-reservas.
      if (isAgencyReadOnly(tour.agency)) {
        throw new ConflictError(PUBLIC_BOOKINGS_PAUSED_MESSAGE, CONFLICT_CODE.BOOKINGS_CLOSED);
      }

      const { bookingId } = await BookingService.reserveSeats(tx, tour, {
        fullName: data.fullName,
        whatsapp: data.whatsapp,
        whatsappCountry: data.whatsappCountry,
        email: null,
        numberPassengers: data.numberPassengers,
        createdByUserId: null,
      });

      // Aviso in-app para la agencia (2026-11-22), en la misma transacción que la reserva. El
      // apartado rápido del operador usa `reserveSeats` sin aviso (regla anti-ruido).
      await NotificationService.create(tx, {
        agencyId: tour.agencyId,
        tourId: tour.id,
        bookingId,
        type: NOTIFICATION_TYPE.PRE_BOOKING,
        travelerName: data.fullName,
        tourTitle: tour.title,
        seatsCount: data.numberPassengers,
      });
    });
  }

  /**
   * Lógica común de apartado (operador y folleto), dentro de la transacción del llamador:
   * cupo atómico → titular find-or-create → anti-duplicado → reserva + manifiesto + Magic Link.
   */
  private static async reserveSeats(
    tx: DbTransaction,
    tour: { id: string; agencyId: string; price: number },
    data: ReserveSeatsInput,
  ) {
    const { numberPassengers, fullName, whatsapp, whatsappCountry, email, createdByUserId } = data;

    // 1. Cupo atómico (bloquea la fila del tour hasta el commit) → 409 si no alcanza.
    const { availableSeats } = await BookingCapacityService.assertSeatsAvailable(
      tx,
      tour.id,
      numberPassengers,
    );

    // 2. Find-or-Create del titular. Un viajero existente NO se modifica.
    let titularId: string;
    const existingTitular = await tx.query.travelers.findFirst({
      where: and(
        eq(travelers.agencyId, tour.agencyId),
        inArray(travelers.whatsappPhone, phoneLookupCandidates(whatsapp)),
        isNull(travelers.deletedAt),
      ),
    });

    if (existingTitular) {
      titularId = existingTitular.id;
    } else {
      const [newTitular] = await tx
        .insert(travelers)
        .values({
          agencyId: tour.agencyId,
          fullName,
          whatsappPhone: whatsapp,
          whatsappCountry: whatsappCountry ?? null,
          email,
          emergencyContactName: "",
          emergencyContactPhone: "",
        })
        .returning({ id: travelers.id });

      if (!newTitular) {
        throw new Error("Fallo crítico: No se pudo generar el ID del nuevo titular.");
      }
      titularId = newTitular.id;
    }

    // 3. El viajero no puede tener ya un lugar activo en este tour (ninguna reserva vigente).
    const existingPassengerInTour = await tx.query.bookingPassengers.findFirst({
      where: and(
        eq(bookingPassengers.travelerId, titularId),
        // Solo cuenta un lugar vigente: quien fue dado de baja puede volver a apartar (regla 2).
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
    });

    if (existingPassengerInTour) {
      throw new ConflictError(
        "Ya existe una reserva activa con este WhatsApp para este tour.",
        CONFLICT_CODE.ALREADY_BOOKED,
      );
    }

    // 4. Reserva (precio congelado) + titular en el manifiesto + Magic Link.
    const [newBooking] = await tx
      .insert(bookings)
      .values({
        agencyId: tour.agencyId,
        tourId: tour.id,
        travelerId: titularId,
        groupReference: generateGroupReference(),
        totalPrice: Number(tour.price) * numberPassengers,
        unitPrice: Number(tour.price),
        amountPaid: 0,
        status: "AWAITING_REGISTRATION",
        paymentStatus: "PENDING",
      })
      .returning({ id: bookings.id });

    if (!newBooking) {
      throw new Error("Fallo crítico: No se pudo generar la reserva en la base de datos.");
    }

    await tx.insert(bookingPassengers).values({
      bookingId: newBooking.id,
      travelerId: titularId,
      isTitular: true,
    });

    const rawToken = generateMagicToken();
    // expiresAt es obligatorio en la BD, pero el enlace NO vence (decisión del PM): no se valida.
    const expires = new Date();
    expires.setHours(expires.getHours() + 48);

    await tx.insert(magicTokens).values({
      agencyId: tour.agencyId,
      tourId: tour.id,
      bookingId: newBooking.id,
      token: rawToken,
      numberPassengers,
      currentUses: 1,
      expiresAt: expires.toISOString(),
      createdByUserId,
    });

    return {
      bookingId: newBooking.id,
      token: rawToken,
      availableSeats: availableSeats - numberPassengers,
    };
  }

  static async addPassengerToBooking(bookingId: string, tourId: string, agencyId: string) {
    return db.transaction(async (tx) => {
      // 1. Validar la reserva maestra y su pertenencia a la agencia
      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, tourId: true, status: true },
      });
      if (!booking || booking.status === "CANCELLED") {
        throw new NotFoundError("Reserva no encontrada o cancelada.");
      }

      // 2. El tour es SIEMPRE el de la reserva; un tourId distinto en el body se rechaza.
      if (tourId !== booking.tourId) {
        throw new BusinessRuleError("El tour indicado no corresponde a la reserva.");
      }
      const tour = await tx.query.tours.findFirst({
        where: eq(tours.id, booking.tourId),
        columns: { departureDateTime: true, returnDate: true, cancelledAt: true },
      });
      if (!tour) throw new NotFoundError("Tour no encontrado.");
      // Modo Auditoría (OBS-004): un tour FINALIZADO o CANCELADO no admite lugares nuevos.
      assertTourNotInAuditMode(tour);

      // Cupo atómico con la misma regla que el apartado (bloquea el tour) → 409 si está lleno.
      await BookingCapacityService.assertSeatsAvailable(tx, booking.tourId, 1);
      // Después del tour (orden fijo tour → reserva) se bloquea la reserva y se relee su estado.
      await lockBookingForUpdate(tx, bookingId, agencyId);
      const lockedBooking = await tx.query.bookings.findFirst({
        where: eq(bookings.id, bookingId),
        columns: { status: true },
      });
      if (!lockedBooking || lockedBooking.status === "CANCELLED") {
        throw new NotFoundError("Reserva no encontrada o cancelada.");
      }

      const magicToken = await tx.query.magicTokens.findFirst({
        where: eq(magicTokens.bookingId, bookingId),
      });
      if (!magicToken) {
        throw new BusinessRuleError("No se encontró el token de acceso asociado a esta reserva.");
      }
      const updatedGroupSize = magicToken.numberPassengers + 1;
      await tx
        .update(magicTokens)
        .set({ numberPassengers: updatedGroupSize })
        .where(eq(magicTokens.id, magicToken.id));

      // Un lugar más al precio pactado (libro contable). Más lugares = mayor anticipo requerido.
      const ledger = await BookingLedgerService.recalculate(tx, bookingId);

      return {
        message: "Lugar agregado exitosamente al grupo.",
        newTotalPrice: ledger.totalObligation,
        newGroupSize: updatedGroupSize,
      };
    });
  }

  static async removePendingSlot(bookingId: string, agencyId: string) {
    return db.transaction(async (tx) => {
      await lockBookingForUpdate(tx, bookingId, agencyId);
      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, tourId: true, status: true },
      });
      if (!booking || booking.status === "CANCELLED")
        throw new NotFoundError("Reserva inválida o cancelada.");

      const tour = await tx.query.tours.findFirst({
        where: eq(tours.id, booking.tourId),
        columns: { departureDateTime: true, returnDate: true, cancelledAt: true },
      });
      // Modo Auditoría (OBS-004): un tour FINALIZADO o CANCELADO no libera lugares.
      if (tour) assertTourNotInAuditMode(tour);

      const magicToken = await tx.query.magicTokens.findFirst({
        where: eq(magicTokens.bookingId, bookingId),
      });
      if (!magicToken) throw new BusinessRuleError("Token no encontrado.");

      const activePassengersResult = await tx
        .select({ count: count() })
        .from(bookingPassengers)
        .where(
          and(eq(bookingPassengers.bookingId, bookingId), eq(bookingPassengers.status, "ACTIVE")),
        );
      const activePassengers = Number(activePassengersResult[0]?.count || 0);
      if (magicToken.numberPassengers <= activePassengers) {
        throw new BusinessRuleError("No hay lugares pendientes de registro para eliminar.");
      }

      await tx
        .update(magicTokens)
        .set({ numberPassengers: magicToken.numberPassengers - 1 })
        .where(eq(magicTokens.id, magicToken.id));

      // Un lugar menos al precio pactado (libro contable). Menos lugares = menor anticipo requerido.
      const ledger = await BookingLedgerService.recalculate(tx, bookingId);

      return {
        message: "Cupo pendiente liberado exitosamente",
        newTotalPrice: ledger.totalObligation,
        newPaymentStatus: ledger.paymentStatus,
      };
    });
  }

  /**
   * Cancelación total por el operador con resolución del dinero (libro contable): los lugares salen
   * de la ecuación y lo abonado disponible se reparte entre retención (cargo) y devolución (REFUND en
   * el momento), que deben sumar exactamente ese disponible: la reserva cierra en $0.
   */
  static async cancelFullBooking(
    bookingId: string,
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
      // Modo Auditoría (OBS-004): un tour FINALIZADO o CANCELADO no admite cancelaciones.
      assertTourNotInAuditMode(booking.tour);
      if (booking.status === "CANCELLED") {
        throw new ConflictError("La reserva ya se encuentra cancelada");
      }

      const ledgerBefore = await BookingLedgerService.load(tx, bookingId);
      BookingLedgerService.assertResolution({
        ledger: ledgerBefore,
        resolution,
        leavingSeats: ledgerBefore.seats,
        mustSettleAll: true,
        currency: booking.tour.currency,
      });

      await BookingService.markBookingCancelled(tx, bookingId, agencyId, userId);
      const { charge, refund } = await BookingLedgerService.writeResolution(tx, {
        agencyId,
        bookingId,
        bookingPassengerId: null,
        currency: booking.tour.currency,
        resolution,
        userId,
      });
      const ledger = await BookingLedgerService.recalculate(tx, bookingId);

      return {
        message: "Reserva cancelada exitosamente.",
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

  /**
   * Reserva y todos sus pasajeros a CANCELLED, sin asiento y sin cama de hospedaje (sus lugares
   * salen de la ecuación). Deja constancia de quién y cuándo cancela (`cancelledAt` /
   * `cancelledByUserId`).
   */
  private static async markBookingCancelled(
    tx: DbTransaction,
    bookingId: string,
    agencyId: string,
    userId: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const passengers = await tx
      .select({ id: bookingPassengers.id })
      .from(bookingPassengers)
      .where(eq(bookingPassengers.bookingId, bookingId));
    await LodgingService.releaseAssignmentsForPassengers(
      tx,
      agencyId,
      passengers.map((passenger) => passenger.id),
    );
    await tx
      .update(bookingPassengers)
      .set({ status: "CANCELLED", seatLabel: null, updatedAt: now })
      .where(eq(bookingPassengers.bookingId, bookingId));
    await tx
      .update(bookings)
      .set({ status: "CANCELLED", cancelledAt: now, cancelledByUserId: userId, updatedAt: now })
      .where(eq(bookings.id, bookingId));
  }

  /**
   * Cancela una reserva por cancelación del tour (la agencia cancela, regla 18): sin cargos; todo lo
   * abonado queda como saldo a favor que se devuelve después. Devuelve el libro final.
   */
  static async applyFullCancellation(
    tx: DbTransaction,
    bookingId: string,
    agencyId: string,
    userId: string,
  ) {
    await BookingService.markBookingCancelled(tx, bookingId, agencyId, userId);
    return BookingLedgerService.recalculate(tx, bookingId);
  }

  /**
   * Promueve a un acompañante ADULTO activo a titular (paso previo a dar de baja al titular): se
   * intercambia `isTitular`, la reserva cambia de responsable financiero (`bookings.travelerId`) y,
   * si el WhatsApp es distinto, se regenera el Magic Link. El dinero y los lugares no cambian.
   */
  static async promoteTitular(bookingId: string, travelerId: string, agencyId: string) {
    return db.transaction(async (tx) => {
      await lockBookingForUpdate(tx, bookingId, agencyId);
      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true, status: true },
        with: {
          tour: { columns: { departureDateTime: true, returnDate: true, cancelledAt: true } },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada");
      assertTourNotInAuditMode(booking.tour);
      if (booking.status === "CANCELLED") {
        throw new ConflictError("No se puede cambiar el titular de una reserva cancelada.");
      }

      const activeRows = await tx.query.bookingPassengers.findMany({
        where: and(
          eq(bookingPassengers.bookingId, bookingId),
          eq(bookingPassengers.status, "ACTIVE"),
        ),
        columns: { id: true, travelerId: true, isTitular: true, passengerType: true },
        with: { traveler: { columns: { whatsappPhone: true, birthDate: true } } },
      });
      const target = activeRows.find((row) => row.travelerId === travelerId);
      if (!target)
        throw new NotFoundError("El pasajero no es un acompañante activo de esta reserva.");
      if (target.isTitular)
        throw new ConflictError("Este pasajero ya es el titular de la reserva.");
      const isAdult =
        target.passengerType === "ADULT" &&
        (!target.traveler.birthDate || hasReachedAge(target.traveler.birthDate, ADULT_AGE));
      if (!isAdult) throw new BusinessRuleError(MINOR_HOLDER_ERROR);
      const currentTitular = activeRows.find((row) => row.isTitular);

      const now = new Date().toISOString();
      if (currentTitular) {
        await tx
          .update(bookingPassengers)
          .set({ isTitular: false, updatedAt: now })
          .where(eq(bookingPassengers.id, currentTitular.id));
      }
      await tx
        .update(bookingPassengers)
        .set({ isTitular: true, updatedAt: now })
        .where(eq(bookingPassengers.id, target.id));
      await tx
        .update(bookings)
        .set({ travelerId: target.travelerId, updatedAt: now })
        .where(eq(bookings.id, bookingId));

      // Mismo criterio que la transferencia: el titular anterior pierde el enlace si cambia el número.
      const tokenRegenerated = !isSamePhone(
        target.traveler.whatsappPhone,
        currentTitular?.traveler.whatsappPhone ?? null,
      );
      if (tokenRegenerated) {
        await tx
          .update(magicTokens)
          .set({ token: generateMagicToken() })
          .where(eq(magicTokens.bookingId, bookingId));
      }

      const updated = await tx.query.bookings.findFirst({
        where: eq(bookings.id, bookingId),
        columns: {
          id: true,
          tourId: true,
          travelerId: true,
          status: true,
          paymentStatus: true,
          totalPrice: true,
          amountPaid: true,
          updatedAt: true,
        },
        with: { magicToken: { columns: { token: true } } },
      });
      if (!updated) throw new NotFoundError("Reserva no encontrada");

      return {
        id: updated.id,
        tourId: updated.tourId,
        travelerId: updated.travelerId,
        status: updated.status,
        paymentStatus: updated.paymentStatus,
        totalPrice: Number(updated.totalPrice),
        amountPaid: Number(updated.amountPaid),
        updatedAt: updated.updatedAt,
        magicToken: updated.magicToken?.token ?? null,
        tokenRegenerated,
        transferredPassenger: {
          previousTravelerId: currentTitular?.travelerId ?? null,
          newTravelerId: target.travelerId,
          role: PASSENGER_ROLE.TITULAR,
        },
      };
    });
  }

  /**
   * Anula un cargo de la reserva (p. ej. una retención capturada por error). No se borra: guarda
   * quién, cuándo y por qué, y la obligación de la reserva se recalcula.
   */
  static async voidCharge(
    bookingId: string,
    chargeId: string,
    reason: string,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      await lockBookingForUpdate(tx, bookingId, agencyId);
      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, bookingId), eq(bookings.agencyId, agencyId)),
        columns: { id: true },
        with: {
          tour: { columns: { departureDateTime: true, returnDate: true, cancelledAt: true } },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada");
      assertTourNotInAuditMode(booking.tour);

      const charge = await tx.query.bookingCharges.findFirst({
        where: and(
          eq(bookingCharges.id, chargeId),
          eq(bookingCharges.bookingId, bookingId),
          eq(bookingCharges.agencyId, agencyId),
        ),
        columns: { id: true, voidedAt: true },
      });
      if (!charge) throw new NotFoundError("El cargo no existe o no pertenece a esta reserva");
      if (charge.voidedAt) throw new ConflictError("Este cargo ya fue anulado.");

      const voidedAt = new Date().toISOString();
      await tx
        .update(bookingCharges)
        .set({ voidedAt, voidedByUserId: userId, voidedReason: reason })
        .where(eq(bookingCharges.id, chargeId));
      const ledger = await BookingLedgerService.recalculate(tx, bookingId);

      return {
        chargeId,
        voidedAt,
        financialSummary: {
          baseActive: ledger.baseActive,
          chargesTotal: ledger.chargesTotal,
          totalObligation: ledger.totalObligation,
          netPaid: ledger.netPaid,
          balance: ledger.balance,
          refundableSurplus: ledger.refundableSurplus,
        },
      };
    });
  }

  /**
   * Transferencia de un lugar (titular o acompañante) a otra persona (decisión del PM).
   * El lugar se conserva: asiento, precio, abonos y saldo no cambian. Solo se re-vincula la fila de
   * `booking_passengers` (y `bookings.travelerId` si es el titular) a otro viajero del CRM:
   * - WhatsApp → find-or-create por (agencia, WhatsApp); menor sin WhatsApp → viajero nuevo.
   *   Un viajero existente distinto del actual solo completa sus campos vacíos (nombre y correo).
   * - El viajero original NO se modifica: su historial y sus notas médicas nunca pasan al nuevo.
   * - Titular con WhatsApp distinto → hereda el saldo y se regenera `magic_tokens.token`
   *   (el enlace anterior deja de funcionar).
   * La cama de hospedaje se conserva (RB-RES-007). Registra viajero anterior, fecha y operador.
   * No cambia dinero, cupo ni tamaño de grupo, así que no requiere `syncStatus`.
   */
  static async transferPassenger(
    bookingId: string,
    data: TransferPassengerBody,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      // Candado de la reserva, como toda mutación de grupo (también valida la pertenencia → 404).
      await lockBookingForUpdate(tx, bookingId, agencyId);
      const booking = await tx.query.bookings.findFirst({
        where: and(
          eq(bookings.id, bookingId),
          eq(bookings.agencyId, agencyId),
          isNull(bookings.deletedAt),
        ),
        with: {
          tour: { columns: { departureDateTime: true, returnDate: true, cancelledAt: true } },
        },
      });
      if (!booking) throw new NotFoundError("Reserva no encontrada");
      // Modo Auditoría (OBS-004): un tour FINALIZADO o CANCELADO no admite transferencias.
      if (booking.tour) assertTourNotInAuditMode(booking.tour);
      if (booking.status === "CANCELLED") {
        throw new ConflictError("No se puede transferir un lugar de una reserva cancelada.");
      }

      const slot = await tx.query.bookingPassengers.findFirst({
        where: and(
          eq(bookingPassengers.bookingId, bookingId),
          eq(bookingPassengers.travelerId, data.passengerId),
          eq(bookingPassengers.status, "ACTIVE"),
        ),
        with: { traveler: true },
      });
      if (!slot) throw new NotFoundError("Pasajero no encontrado en esta reserva");

      const isTitular = data.role === PASSENGER_ROLE.TITULAR;
      if (slot.isTitular !== isTitular) {
        throw new BusinessRuleError(
          isTitular
            ? "El pasajero indicado no es el titular de la reserva."
            : "El pasajero indicado es el titular: usa la transferencia de titular.",
        );
      }

      const now = new Date().toISOString();
      const whatsapp = data.whatsapp ?? null;
      const email = data.isMinor ? null : (data.email ?? null);

      // 1. Resolver el viajero destino (find-or-create). Nunca se renombra al viajero original.
      const existingTraveler = whatsapp
        ? await tx.query.travelers.findFirst({
            where: and(
              eq(travelers.agencyId, agencyId),
              inArray(travelers.whatsappPhone, phoneLookupCandidates(whatsapp)),
              isNull(travelers.deletedAt),
            ),
          })
        : undefined;

      let targetTravelerId: string;
      if (existingTraveler) {
        // Otra persona ya registrada en el CRM: solo se completan sus campos vacíos (regla 3, como
        // el registro público); nunca se sobrescribe su nombre ni su correo. Si es el mismo viajero
        // del lugar, es una corrección de datos y manda lo capturado (regla 14).
        const isSamePerson = existingTraveler.id === slot.travelerId;
        const identityPatch = isSamePerson
          ? {
              fullName: data.fullName,
              // Correo opcional: vacío no borra el que ya tenía el viajero (regla 3).
              ...(email && { email }),
            }
          : fillEmptyTravelerFields(existingTraveler, { fullName: data.fullName, email });
        // La emergencia solo se toca si llega en el acordeón.
        await tx
          .update(travelers)
          .set({
            ...identityPatch,
            ...confirmLegacyPhone(existingTraveler, {
              whatsappPhone: whatsapp,
              whatsappCountry: data.whatsappCountry,
            }),
            ...(data.emergencyContactName !== undefined && {
              emergencyContactName: data.emergencyContactName,
            }),
            ...(data.emergencyContactPhone !== undefined && {
              emergencyContactPhone: data.emergencyContactPhone,
              emergencyContactCountry: data.emergencyContactCountry ?? null,
            }),
            updatedAt: now,
          })
          .where(eq(travelers.id, existingTraveler.id));
        targetTravelerId = existingTraveler.id;
      } else {
        // Viajero nuevo: solo con los datos capturados en la transferencia.
        const [newTraveler] = await tx
          .insert(travelers)
          .values({
            agencyId,
            fullName: data.fullName,
            whatsappPhone: whatsapp,
            whatsappCountry: whatsapp ? (data.whatsappCountry ?? null) : null,
            email,
            emergencyContactName: data.emergencyContactName ?? "",
            emergencyContactPhone: data.emergencyContactPhone ?? "",
            emergencyContactCountry: data.emergencyContactPhone
              ? (data.emergencyContactCountry ?? null)
              : null,
          })
          .returning({ id: travelers.id });
        if (!newTraveler) throw new Error("No se pudo crear el viajero");
        targetTravelerId = newTraveler.id;
      }

      const isNewPerson = targetTravelerId !== slot.travelerId;

      // 2. Anti-duplicado: el nuevo viajero no puede estar activo en este tour (ninguna reserva).
      if (isNewPerson) {
        const alreadyInTour = await tx.query.bookingPassengers.findFirst({
          where: and(
            eq(bookingPassengers.travelerId, targetTravelerId),
            eq(bookingPassengers.status, "ACTIVE"),
            inArray(
              bookingPassengers.bookingId,
              tx
                .select({ id: bookings.id })
                .from(bookings)
                .where(and(eq(bookings.tourId, booking.tourId), ne(bookings.status, "CANCELLED"))),
            ),
          ),
        });
        if (alreadyInTour) {
          throw new ConflictError("Esta persona ya tiene un lugar activo en este tour.");
        }
      }

      // 3. Punto de abordaje: el acompañante puede heredar el del titular.
      let boardingPoint = slot.boardingPoint;
      if (!isTitular && data.inheritTitularBoardingPoint) {
        const titularSlot = await tx.query.bookingPassengers.findFirst({
          where: and(
            eq(bookingPassengers.bookingId, bookingId),
            eq(bookingPassengers.isTitular, true),
            eq(bookingPassengers.status, "ACTIVE"),
          ),
        });
        boardingPoint = titularSlot?.boardingPoint ?? slot.boardingPoint;
      }

      // 4. Re-vincular el lugar (el asiento se conserva).
      await tx
        .update(bookingPassengers)
        .set({
          travelerId: targetTravelerId,
          passengerType: data.isMinor ? "CHILD" : "ADULT",
          boardingPoint,
          // Constancia de la transferencia solo si cambió de persona (si no, es corregir datos).
          ...(isNewPerson && {
            previousTravelerId: slot.travelerId,
            transferredAt: now,
            transferredByUserId: userId,
          }),
          updatedAt: now,
        })
        .where(eq(bookingPassengers.id, slot.id));

      // 5. Titular: hereda el saldo (la reserva cambia de dueño) y, si el WhatsApp cambió,
      //    se regenera el Magic Link para que el titular anterior pierda el acceso.
      let tokenRegenerated = false;
      if (isTitular) {
        if (isNewPerson) {
          await tx
            .update(bookings)
            .set({ travelerId: targetTravelerId, updatedAt: now })
            .where(eq(bookings.id, bookingId));
        }
        // Se comparan números normalizados: el guardado puede seguir en los 10 dígitos anteriores
        // y el capturado llega en E.164; compararlos como texto regeneraba el token por error.
        if (!isSamePhone(whatsapp, slot.traveler.whatsappPhone)) {
          await tx
            .update(magicTokens)
            .set({ token: generateMagicToken() })
            .where(eq(magicTokens.bookingId, bookingId));
          tokenRegenerated = true;
        }
      }

      const updated = await tx.query.bookings.findFirst({
        where: eq(bookings.id, bookingId),
        columns: {
          id: true,
          tourId: true,
          travelerId: true,
          status: true,
          paymentStatus: true,
          totalPrice: true,
          amountPaid: true,
          updatedAt: true,
        },
        with: { magicToken: { columns: { token: true } } },
      });
      if (!updated) throw new NotFoundError("Reserva no encontrada");

      return {
        id: updated.id,
        tourId: updated.tourId,
        travelerId: updated.travelerId,
        status: updated.status,
        paymentStatus: updated.paymentStatus,
        totalPrice: Number(updated.totalPrice),
        amountPaid: Number(updated.amountPaid),
        updatedAt: updated.updatedAt,
        magicToken: updated.magicToken?.token ?? null,
        tokenRegenerated,
        transferredPassenger: {
          previousTravelerId: slot.travelerId,
          newTravelerId: targetTravelerId,
          role: data.role,
        },
      };
    });
  }
}
