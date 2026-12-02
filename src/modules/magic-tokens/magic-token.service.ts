import { isMinorPassenger } from "../../shared/utils/mexico-date.util.js";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { magicTokens } from "../../db/schema.js";
import { ConflictError } from "../../shared/errors/domain-errors.js";
import { CONFLICT_CODE } from "../../shared/constants/domain.constants.js";
import { isSamePhone } from "../../shared/utils/phone.util.js";
import { createHolderAccessToken } from "../../shared/security/holder-access-token.js";
import { maskPersonName } from "../../shared/utils/name-mask.util.js";
import { findBoardingPoint } from "../../shared/utils/boarding-point.util.js";
import { AgencyBrandingService } from "../agencies/agency-branding.service.js";
import { getExpectedGroupSize, getRequiredDeposit } from "../../shared/utils/booking-rules.util.js";
import {
  computeBookingLedger,
  getValidPayments,
  summarizeRefunds,
} from "../../shared/utils/booking-ledger.util.js";

export class MagicTokenService {
  /**
   * Contexto mínimo para `lookup-traveler`: la agencia del token, solo si la reserva sigue esperando
   * el registro del grupo (`AWAITING_REGISTRATION`). El registro se acepta una sola vez, así que
   * después la búsqueda por teléfono no tiene uso; como el enlace no vence, sin este candado cada
   * Magic Link era un oráculo permanente para enumerar clientes de la agencia. Una consulta ligera
   * (antes se cargaba todo el grafo del Magic Link solo para obtener el `agencyId`).
   */
  static async findRegistrationContext(tokenValue: string): Promise<{ agencyId: string } | null> {
    const magicToken = await db.query.magicTokens.findFirst({
      where: eq(magicTokens.token, tokenValue),
      columns: { agencyId: true },
      with: { booking: { columns: { status: true, deletedAt: true } } },
    });
    if (!magicToken?.booking || magicToken.booking.deletedAt) return null;
    if (magicToken.booking.status !== "AWAITING_REGISTRATION") return null;
    return { agencyId: magicToken.agencyId };
  }

  /**
   * Verificación del titular del Magic Link (`POST /:token/verify-holder`): el WhatsApp capturado
   * debe ser el del titular de la reserva del token (E.164, `isSamePhone`),
   * dentro de la agencia del token. Solo mientras la reserva espera el registro (si no → 409
   * `REGISTRATION_CLOSED`). Si coincide, emite el token del titular (24 h) y los datos para prellenar
   * el formulario; si no, `MISMATCH` sin revelar el número guardado.
   */
  static async verifyHolder(tokenValue: string, whatsappPhone: string) {
    const magicToken = await db.query.magicTokens.findFirst({
      where: eq(magicTokens.token, tokenValue),
      columns: { agencyId: true },
      with: {
        booking: {
          columns: { id: true, status: true, deletedAt: true },
          with: {
            passengers: {
              columns: { isTitular: true, status: true, boardingPoint: true },
              with: {
                traveler: {
                  columns: {
                    agencyId: true,
                    deletedAt: true,
                    fullName: true,
                    whatsappPhone: true,
                    whatsappCountry: true,
                    email: true,
                    emergencyContactName: true,
                    emergencyContactPhone: true,
                    emergencyContactCountry: true,
                    birthDate: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const booking = magicToken?.booking;
    if (!magicToken || !booking || booking.deletedAt) return { status: "NOT_FOUND" as const };
    if (booking.status !== "AWAITING_REGISTRATION") {
      throw new ConflictError(
        "Esta reserva ya fue registrada. Si necesitas cambiar algún dato, contacta a tu agencia.",
        CONFLICT_CODE.REGISTRATION_CLOSED,
      );
    }

    const titular = booking.passengers.find((p) => p.isTitular && p.status === "ACTIVE");
    const traveler = titular?.traveler;
    const isHolder =
      !!traveler?.whatsappPhone &&
      !traveler.deletedAt &&
      traveler.agencyId === magicToken.agencyId &&
      isSamePhone(traveler.whatsappPhone, whatsappPhone);
    if (!titular || !traveler || !isHolder) return { status: "MISMATCH" as const };

    const { holderAccessToken, expiresAt } = createHolderAccessToken(booking.id, tokenValue);
    return {
      status: "VERIFIED" as const,
      holderAccessToken,
      expiresAt,
      prefillData: {
        fullName: traveler.fullName || "",
        // E.164 + país; país nulo = sin confirmar.
        whatsappPhone: traveler.whatsappPhone || "",
        whatsappCountry: traveler.whatsappCountry ?? null,
        email: traveler.email || "",
        emergencyContactName: traveler.emergencyContactName || "",
        emergencyContactPhone: traveler.emergencyContactPhone || "",
        emergencyContactCountry: traveler.emergencyContactCountry ?? null,
        birthDate: traveler.birthDate || "",
        boardingPoint: titular.boardingPoint || "",
      },
    };
  }

  static async validate(tokenValue: string) {
    // 1. Aseguramos traer la data necesaria desde Drizzle
    const magicToken = await db.query.magicTokens.findFirst({
      where: eq(magicTokens.token, tokenValue),
      with: {
        tour: {
          with: {
            agency: {
              // Lista blanca: las columnas bancarias heredadas de `agencies` ya no se leen.
              columns: {
                id: true,
                name: true,
                phone: true,
                phoneCountry: true,
                email: true,
                address: true,
                policies: true,
                logoPath: true,
              },
              with: {
                branding: true,
                // Cuentas para transferencias (sin id ni position), en la misma consulta.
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
        },
        booking: {
          with: {
            passengers: { with: { traveler: true } },
            // Orden cronológico (desempate por id): la pantalla numera "Abono N" en este orden y el
            // estado de cuenta PDF también ordena por fecha, así ambos coinciden.
            payments: { orderBy: (payment, { asc }) => [asc(payment.createdAt), asc(payment.id)] },
            // Cargos (retenciones) para el estado de cuenta: solo tipo, monto y fecha llegan al cliente.
            charges: {
              columns: { type: true, amount: true, createdAt: true, voidedAt: true },
              orderBy: (charge, { asc }) => [asc(charge.createdAt)],
            },
          },
        },
      },
    });

    if (!magicToken) return { error: { code: "NOT_FOUND" } };

    const booking = magicToken.booking;
    if (!booking) return { error: { code: "NOT_FOUND" } };
    const tour = magicToken.tour;
    const agency = tour.agency;
    const brandingColors = AgencyBrandingService.resolveColors(agency.branding);
    // Solo los pasajeros vigentes forman el grupo del Magic Link: un acompañante dado de baja
    // (booking_passengers.status = CANCELLED) no aparece como titular, acompañante ni menor.
    const activePassengers = booking.passengers.filter((p) => p.status === "ACTIVE");
    // Libro contable de la reserva (ecuación única): conceptos, caja y saldo del estado de cuenta.
    const ledger = computeBookingLedger({
      status: booking.status,
      seats: magicToken.numberPassengers,
      unitPrice: booking.unitPrice,
      charges: booking.charges ?? [],
      payments: booking.payments,
    });
    const activeCharges = (booking.charges ?? []).filter((charge) => !charge.voidedAt);

    // 2. Máquina de Estados (Derivación jerárquica)
    let flowState = "";

    // Prioridad 1: Estados terminales o destructivos
    if (booking.status === "CANCELLED") {
      flowState = "CANCELLED";
    }
    // Prioridad 2: Captura de datos (Bloqueante logístico)
    else if (booking.status === "AWAITING_REGISTRATION") {
      flowState = "PENDING_REGISTRATION";
    }
    // Prioridad 3: Estados financieros (El usuario ya registró datos)
    else {
      // Manejamos PENDING_PAYMENT, PARTIAL_PAYMENT y PAID basándonos puramente
      // en el estatus financiero, ignorando si logística es PENDING o CONFIRMED.
      // Una reserva activa con todo lo abonado ya devuelto (REFUNDED) vuelve a deber su saldo.
      if (booking.paymentStatus === "PENDING" || booking.paymentStatus === "REFUNDED") {
        flowState = "PENDING_PAYMENT";
      } else if (booking.paymentStatus === "PARTIAL") {
        flowState = "PARTIAL_PAYMENT";
      } else if (booking.paymentStatus === "PAID") {
        flowState = "PAID";
      }
    }

    // Defensa contra inconsistencias no contempladas
    if (!flowState) {
      return { error: { code: "INVALID_STATE", message: "Estado de reserva no soportado." } };
    }

    // 3. POLIMORFISMO DE PAYLOADS (El corazón del BFF)
    let payloadData = {};

    if (flowState === "PENDING_REGISTRATION") {
      const titularName = activePassengers.find((p) => p.isTitular)?.traveler.fullName ?? "";

      // Props exactas para <TourRegistrationView />
      payloadData = {
        boardingPoints: tour.boardingPoints,
        tourInfo: {
          title: tour.title,
          departureDateTime: tour.departureDateTime,
          currency: tour.currency,
          // Precio PACTADO por lugar (OBS-040, 2026-11-17): el formulario calcula lugares × este precio.
          // Antes era `tour.price` (precio actual): si la agencia lo cambiaba antes del primer pago,
          // el cliente veía un total distinto al de su reserva.
          priceTotalPerPassenger: ledger.unitPrice,
          depositPerPassenger: tour.depositPerPerson ? Number(tour.depositPerPerson) : null,
          reservedSeats: magicToken.numberPassengers,
        },
        agencyName: agency.name,
        // Políticas generales de la agencia (texto plano, regla 17): el modal "Políticas de Viaje y
        // Aviso de Privacidad" las muestra junto a la casilla obligatoria del registro.
        agencyPolicies: agency.policies?.trim() || null,
        // Sin datos personales antes de verificar el WhatsApp del titular: solo su nombre enmascarado.
        // Los datos para prellenar llegan con `POST /magic-tokens/:token/verify-holder`.
        holderHint: { maskedName: maskPersonName(titularName) },
      };
    } else if (flowState === "PARTIAL_PAYMENT" || flowState === "PAID") {
      payloadData = {
        bookingId: booking.id,
        tourInfo: {
          title: tour.title,
          departureDateTime: tour.departureDateTime,
          returnDate: tour.returnDate ?? null,
          currency: tour.currency,
          // Indicaciones de logística del tour (Magic Link y estado de cuenta PDF). Las reglas
          // legales van aparte: agency.policies (políticas generales de la agencia).
          postPaymentInstructions: tour.postPaymentInstructions?.trim() || null,
        },
        // Lugares apartados (tamaño esperado del grupo): el estado de cuenta muestra los pendientes.
        groupSize: getExpectedGroupSize(
          magicToken.numberPassengers,
          Number(booking.totalPrice),
          Number(tour.price),
        ),
        // CONFIRMED solo cuando el anticipo está cubierto y el formulario lleno (regla del PM).
        bookingStatus: booking.status,
        financials: {
          totalAmount: Number(booking.totalPrice),
          amountPaid: Number(booking.amountPaid),
          remainingBalance: Number(booking.totalPrice) - Number(booking.amountPaid),
          status: booking.paymentStatus, // PENDING, PARTIAL, PAID
        },
        // Estado de cuenta del libro contable: conceptos (lugares × precio + cargos) y caja (abonos −
        // devoluciones). Sin nombres de pasajeros dados de baja ni ids de cargos.
        statement: {
          concepts: {
            seats: ledger.seats,
            unitPrice: ledger.unitPrice,
            baseActive: ledger.baseActive,
            charges: activeCharges.map((charge) => ({
              type: charge.type,
              amount: Number(charge.amount),
              createdAt: charge.createdAt,
            })),
            totalObligation: ledger.totalObligation,
          },
          cash: {
            paymentsTotal: ledger.paymentsTotal,
            refundsTotal: ledger.refundsTotal,
            netPaid: ledger.netPaid,
          },
          balance: ledger.balance,
        },
        // El cliente solo ve abonos válidos: sin devoluciones, anulaciones (VOID) ni abonos anulados.
        paymentHistory: getValidPayments(booking.payments).map((p) => ({
          id: p.id,
          date: p.createdAt,
          amount: Number(p.amount),
          method: p.method,
          reference: p.referenceInfo,
        })),
        passengers: activePassengers.map((p) => {
          // Punto configurado en el tour (ubicación y hora), resuelto con la misma regla del manifiesto.
          const point = findBoardingPoint(p.boardingPoint, tour.boardingPoints ?? []);
          return {
            name: p.traveler.fullName,
            type: p.isTitular ? "Titular" : "Acompañante",
            boardingPoint: p.boardingPoint,
            // Campos para el pase de abordaje digital (vista PAID).
            isTitular: p.isTitular,
            status: p.status,
            seatLabel: p.seatLabel ?? null,
            // Teléfono de contacto del pasajero (columna del estado de cuenta PDF).
            phone: p.traveler.whatsappPhone ?? null,
            boardingPointDetails: point ? { location: point.location, time: point.time } : null,
            // Aviso de menores (Art. 58, fr. X Ter, LGT); la fecha de nacimiento no se envía.
            isMinor: isMinorPassenger({
              passengerType: p.passengerType,
              birthDate: p.traveler.birthDate,
            }),
          };
        }),
        hasMinors: activePassengers.some((p) =>
          isMinorPassenger({ passengerType: p.passengerType, birthDate: p.traveler.birthDate }),
        ),
        agency: {
          name: agency.name,
          phone: agency.phone,
          email: agency.email,
          address: agency.address ?? null,
          // Cuentas para transferencias (estado de cuenta PDF y "Dónde hacer tus próximos pagos").
          bankAccounts: agency.bankAccounts.map((account) => ({
            bankName: account.bankName,
            accountHolder: account.accountHolder,
            clabeNumber: account.clabeNumber,
            // Tarjeta opcional: se muestra en pantalla; el PDF no la imprime (OBS-030 reabierto, 2026-11-29).
            cardNumber: account.cardNumber?.trim() || null,
          })),
          policies: agency.policies ?? null,
          // Identidad visual para el comprobante PDF (logo físico + colores de agency_branding).
          logoPath: agency.logoPath ?? null,
          primaryColor: brandingColors.primaryColor,
          secondaryColor: brandingColors.secondaryColor,
          accentColor: brandingColors.accentColor,
        },
      };
    } else if (flowState === "PENDING_PAYMENT") {
      // 🎯 Props exactas para <BookingSuccessView />
      const titular = activePassengers.find((p) => p.isTitular)?.traveler;
      const companions = activePassengers
        .filter((p) => !p.isTitular)
        .map((p) => p.traveler.fullName);

      payloadData = {
        booking: {
          bookingId: booking.id,
          agencyName: agency.name,
          agencyPhone: agency.phone,
          titularName: titular?.fullName,
          companionNames: companions,
          passengers: activePassengers.map((p) => {
            // El punto se guarda por id: se resuelve a ubicación y hora (misma regla que el pase).
            const point = findBoardingPoint(p.boardingPoint, tour.boardingPoints ?? []);
            return {
              name: p.traveler.fullName,
              isTitular: p.isTitular,
              boardingPoint: p.boardingPoint,
              boardingPointDetails: point ? { location: point.location, time: point.time } : null,
              isMinor: isMinorPassenger({
                passengerType: p.passengerType,
                birthDate: p.traveler.birthDate,
              }),
            };
          }),
          // Aviso de menores (Art. 58, fr. X Ter, LGT) en "Métodos y opciones de pago".
          hasMinors: activePassengers.some((p) =>
            isMinorPassenger({ passengerType: p.passengerType, birthDate: p.traveler.birthDate }),
          ),
          totalAmount: Number(booking.totalPrice),
          // Anticipo requerido = anticipo por persona × lugares apartados (regla 8, igual que el
          // dashboard), no × filas de pasajeros: una baja no debe inflarlo con el cancelado.
          depositAmount: tour.depositPerPerson
            ? getRequiredDeposit(
                Number(tour.depositPerPerson),
                getExpectedGroupSize(
                  magicToken.numberPassengers,
                  Number(booking.totalPrice),
                  Number(tour.price),
                ),
              )
            : null,
          acceptsBankTransfer: tour.acceptsBankTransfer,
          // Cuentas para transferencias ("Métodos y opciones de pago"), con la tarjeta si existe.
          bankAccounts: agency.bankAccounts.map((account) => ({
            bankName: account.bankName,
            accountHolder: account.accountHolder,
            clabeNumber: account.clabeNumber,
            // Tarjeta opcional: se muestra en pantalla; el PDF no la imprime (OBS-030 reabierto, 2026-11-29).
            cardNumber: account.cardNumber?.trim() || null,
          })),
          acceptsCreditCard: tour.acceptsCreditCard,
          acceptsCash: tour.acceptsCash,
          cashInstructions: tour.cashInstructions,
        },
        statement: {
          concepts: {
            seats: ledger.seats,
            unitPrice: ledger.unitPrice,
            baseActive: ledger.baseActive,
            charges: activeCharges.map((charge) => ({
              type: charge.type,
              amount: Number(charge.amount),
              createdAt: charge.createdAt,
            })),
            totalObligation: ledger.totalObligation,
          },
          cash: {
            paymentsTotal: ledger.paymentsTotal,
            refundsTotal: ledger.refundsTotal,
            netPaid: ledger.netPaid,
          },
          balance: ledger.balance,
        },
        tourInfo: {
          title: tour.title,
          departureDateTime: tour.departureDateTime,
          currency: tour.currency,
        },
        titularName: titular?.fullName || "Viajero",
      };
    } else if (flowState === "CANCELLED") {
      // Reserva cancelada (regla 18). Si la canceló la agencia, el viajero ve el motivo; en ambos
      // casos, los montos agregados de retención y devolución (decisión 9 del libro contable). Sin
      // abonos individuales, nombres, datos bancarios ni la nota interna.
      payloadData = {
        tourInfo: {
          title: tour.title,
          departureDateTime: tour.departureDateTime,
          currency: tour.currency,
        },
        cancellation: tour.cancelledAt
          ? { byAgency: true, reason: tour.cancellationReason, cancelledAt: tour.cancelledAt }
          : { byAgency: false, reason: null, cancelledAt: null },
        refund: summarizeRefunds(ledger),
        statement: {
          concepts: {
            seats: ledger.seats,
            unitPrice: ledger.unitPrice,
            baseActive: ledger.baseActive,
            charges: activeCharges.map((charge) => ({
              type: charge.type,
              amount: Number(charge.amount),
              createdAt: charge.createdAt,
            })),
            totalObligation: ledger.totalObligation,
          },
          cash: {
            paymentsTotal: ledger.paymentsTotal,
            refundsTotal: ledger.refundsTotal,
            netPaid: ledger.netPaid,
          },
          balance: ledger.balance,
        },
      };
    }

    return {
      isValid: true,
      flowState,
      meta: {
        agencyId: agency.id,
        // Marca de la agencia, igual en todos los estados (incluido CANCELLED): el front la
        // muestra en el encabezado de cada vista del Magic Link. Solo datos públicos.
        // `phone` es el WhatsApp público de la agencia (el folleto también lo muestra): el pie de
        // todas las vistas ofrece "Contactar asesor por WhatsApp".
        agency: {
          name: agency.name,
          logoPath: agency.logoPath ?? null,
          phone: agency.phone ?? null,
          // País del WhatsApp de la agencia (país inicial del campo de verificación del titular).
          phoneCountry: agency.phoneCountry ?? null,
          // Domicilio del responsable para el aviso de privacidad simplificado (LFPDPPP arts. 15-16).
          address: agency.address ?? null,
        },
        tourId: tour.id,
        bookingId: booking.id,
      },
      data: payloadData,
    };
  }
}
