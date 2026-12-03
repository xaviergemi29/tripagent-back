import { z } from "zod";
import {
  ADULT_AGE,
  BIRTH_DATE_REQUIRED_ERROR,
  FUTURE_BIRTH_DATE_ERROR,
  MINOR_HOLDER_ERROR,
  hasReachedAge,
  isFutureDate,
} from "../../shared/utils/mexico-date.util.js";
import { baseTravelerSchema } from "../travelers/travelers.schema.js";
import { PASSENGER_TYPE, PAYMENT_METHOD } from "../../db/schema.js";
import {
  CANCELLATION_RESOLUTION_TYPES,
  PASSENGER_ROLE,
  PASSENGER_ROLES,
} from "../../shared/constants/domain.constants.js";
import { hasAtMostDecimals } from "../../shared/utils/money.util.js";
import {
  optionalPhoneSchema,
  phoneCountrySchema,
  phoneSchema,
  phoneSchemaWith,
  refinePhoneCountry,
} from "../../shared/schemas/phone.schema.js";
import { optionalEmailSchema, refineTravelerPhones } from "../travelers/travelers.schema.js";
import { isSamePhone } from "../../shared/utils/phone.util.js";

/**
 * Fecha de nacimiento del registro del Magic Link: obligatoria (seguro carretero, igual que "Editar
 * viajero") y no futura. Hasta el 2026-11-17 se aceptaba vacía (petición del usuario).
 */
const requiredBirthDate = z
  .string(BIRTH_DATE_REQUIRED_ERROR)
  .trim()
  .min(1, BIRTH_DATE_REQUIRED_ERROR)
  .pipe(
    z
      .string()
      .date("La fecha de nacimiento no es válida")
      .refine((date) => !isFutureDate(date), FUTURE_BIRTH_DATE_ERROR),
  );

const emptyToUndefined = z
  .union([z.string(), z.literal("")])
  .optional()
  .transform((val) => (!val || val.trim() === "" ? undefined : val.trim()));

const boardingPointSchema = z
  .string({ error: "Debes seleccionar en qué punto subirás al autobús" })
  .min(1, "Debes seleccionar en qué punto subirás al autobús");

export const mainClientSchema = baseTravelerSchema
  .extend({
    whatsappPhone: phoneSchemaWith("El WhatsApp del titular es obligatorio"),
    birthDate: requiredBirthDate,
    boardingPoint: boardingPointSchema,
  })
  .superRefine(refineTravelerPhones)
  // Un menor de 18 años nunca es titular de una reserva (decisión del usuario, 2026-11-23).
  .superRefine((data, ctx) => {
    if (data.birthDate && !hasReachedAge(data.birthDate, ADULT_AGE)) {
      ctx.addIssue({ code: "custom", message: MINOR_HOLDER_ERROR, path: ["birthDate"] });
    }
  });

const companionSchema = baseTravelerSchema
  .extend({
    id: z.uuid("ID inválido").optional(),
    passengerType: z
      .enum(["ADULT", "CHILD"], { error: "El tipo de pasajero no es válido" })
      .default("ADULT"),
    whatsappPhone: optionalPhoneSchema,
    birthDate: requiredBirthDate,
    boardingPoint: boardingPointSchema,
  })
  .superRefine((data, ctx) => {
    refineTravelerPhones(data, ctx);
    if (data.passengerType === PASSENGER_TYPE.enumValues[0]) {
      if (!data.whatsappPhone) {
        ctx.addIssue({
          code: "custom",
          path: ["whatsappPhone"],
          message: "El WhatsApp es obligatorio para adultos",
        });
      }
    }
  });

export const bookingGroupBodySchema = z.object(
  {
    id: z.uuid("ID inválido").optional(),
    passengerType: z
      .enum(["ADULT", "CHILD"], { error: "El tipo de pasajero no es válido" })
      .default("ADULT"),
    mainClient: mainClientSchema,
    hasCompanions: z.boolean({ error: "Indica si viajas con acompañantes" }),
    groupId: z.uuid("El groupId debe ser un UUID válido").optional(),
    companions: z.array(companionSchema, { error: "La lista de acompañantes no es válida" }),
  },
  { error: "Faltan los datos del registro" },
);

/** Grupo + token del Magic Link (base del registro público). */
export const createBookingBodySchema = bookingGroupBodySchema.extend({
  token: z
    .string({ error: "El token es inválido o está vacío" })
    .min(1, "El token es inválido o está vacío")
    .max(255, "El token es inválido o está vacío"),
});

/**
 * Registro público del Magic Link (decisión del PM, 2026-11-14): la casilla "Acepto el aviso de
 * privacidad" es obligatoria (LFPDPPP; el registro incluye notas médicas, que son datos sensibles).
 */
export const publicRegisterBodySchema = createBookingBodySchema.extend({
  privacyNoticeAccepted: z.literal(true, "Debes aceptar el aviso de privacidad para continuar"),
});

/** Pre-reserva pública desde el folleto ("Iniciar Reserva"). Sin email: el cliente lo da al registrarse. */
export const publicPreBookingBodySchema = z
  .object({
    tourId: z.uuid("El ID del tour debe ser un UUID válido"),
    fullName: z
      .string()
      .trim()
      .min(3, "El nombre es requerido")
      .max(150, "El nombre es demasiado largo"),
    whatsapp: phoneSchema,
    whatsappCountry: phoneCountrySchema,
    numberPassengers: z
      .number()
      .int("Los lugares deben ser un número entero")
      .min(1, "Debe apartar al menos 1 lugar"),
    // Quien aparta desde el folleto declara ser el titular responsable y mayor de edad
    // (feedback del PM, 2026-11-23). No se guarda: la constancia legal es la casilla del Magic Link.
    adultDeclarationAccepted: z.literal(true, {
      error: "Debes declarar que eres mayor de 18 años y titular responsable de la reserva",
    }),
  })
  .superRefine((data, ctx) =>
    refinePhoneCountry(ctx, data.whatsapp, data.whatsappCountry, "whatsapp"),
  );

export const tourByIdParamsSchema = z.object({
  id: z.uuid("El ID del tour debe ser un UUID válido"),
});

export const cancelBookingParamsSchema = z.object({
  id: z.uuid("ID de reserva inválido"),
});

export const addPassengerToBookingBody = z.object({
  tourId: z.uuid("ID de tour inválido"),
});

export const bookingByIdParamsSchema = z.object({
  bookingId: z.uuid("ID de la reserva inválido"),
});

const moneyAmount = (label: string) =>
  z
    .number(`${label} debe ser un número`)
    .refine((value) => hasAtMostDecimals(value, 2), `${label} admite máximo 2 decimales`);

/**
 * Resolución del dinero abonado al cancelar lugares (baja de acompañante y cancelación total; libro
 * contable). Retención (cargo `CANCELLATION_RETENTION`) y devolución (REFUND en el libro de pagos,
 * en el mismo momento) son combinables; `resolutionType` es el preset de la interfaz. Topes, montos
 * obligatorios y equivalentes en pesos (tours USD) los valida `BookingLedgerService` (400).
 */
export const cancellationResolutionBodySchema = z.object({
  resolutionType: z.enum(CANCELLATION_RESOLUTION_TYPES).optional(),
  retentionAmount: moneyAmount("La retención")
    .min(0, "La retención no puede ser negativa")
    .optional(),
  // Pesos que equivalen a la retención (tours USD con retención > 0).
  retentionMxnEquivalent: moneyAmount("El equivalente en pesos")
    .positive("El equivalente en pesos debe ser mayor a 0")
    .optional(),
  refund: z
    .object({
      amount: moneyAmount("La devolución").positive("La devolución debe ser mayor a 0"),
      method: z.enum(PAYMENT_METHOD.enumValues, "Método de devolución requerido"),
      referenceInfo: z
        .string()
        .trim()
        .max(500, "La referencia admite máximo 500 caracteres")
        .optional(),
      // Tours USD: pesos devueltos y tipo de cambio (como en los pagos).
      collectedAmount: moneyAmount("El monto en pesos")
        .positive("El monto en pesos debe ser mayor a 0")
        .optional(),
      exchangeRate: z
        .number()
        .positive("El tipo de cambio debe ser mayor a 0")
        .refine(
          (value) => hasAtMostDecimals(value, 4),
          "El tipo de cambio admite máximo 4 decimales",
        )
        .optional(),
    })
    .optional(),
  reason: z.string().trim().max(300, "El motivo admite máximo 300 caracteres").optional(),
});

export const cancelFullBookingBodySchema = cancellationResolutionBodySchema;

/** Promoción de un acompañante adulto a titular de la reserva. */
export const promoteTitularBodySchema = z.object({
  travelerId: z.uuid("ID de viajero inválido"),
});

export const voidChargeParamsSchema = z.object({
  id: z.uuid("ID de reserva inválido"),
  chargeId: z.uuid("ID de cargo inválido"),
});

export const voidChargeBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, "Debes proporcionar un motivo de anulación")
    .max(300, "El motivo admite máximo 300 caracteres"),
});

/**
 * Transferencia de un lugar (titular o acompañante) a otra persona.
 * `passengerId` es el `travelerId` que expone el Centro de Control por pasajero.
 * Adultos: WhatsApp (E.164 + país) obligatorio y correo opcional (2026-11-25; con formato válido si se
 * captura). Menores: WhatsApp opcional, sin correo.
 * El titular siempre es adulto (responsable financiero y dueño del Magic Link).
 */
export const transferPassengerBodySchema = z
  .object({
    passengerId: z.uuid("ID de pasajero inválido"),
    role: z.enum(PASSENGER_ROLES),
    fullName: z
      .string()
      .trim()
      .min(3, "El nombre debe tener al menos 3 caracteres")
      .max(255, "El nombre es demasiado largo"),
    whatsapp: optionalPhoneSchema,
    whatsappCountry: phoneCountrySchema,
    email: emptyToUndefined,
    isMinor: z.boolean().default(false),
    // Solo acompañantes: toma el punto de abordaje del titular en lugar de conservar el del lugar.
    inheritTitularBoardingPoint: z.boolean().default(false),
    // Punto de abordaje del tour para el lugar (titular o acompañante que no hereda). Opcional:
    // ausente → se conserva el del lugar. Se valida contra `tour.boardingPoints` y se guarda su id.
    boardingPointId: z
      .string()
      .trim()
      .max(255)
      .optional()
      .transform((value) => (value ? value : undefined)),
    // Acordeón opcional "Contacto de emergencia" (sin notas médicas desde el 2026-11-22).
    emergencyContactName: emptyToUndefined,
    emergencyContactPhone: optionalPhoneSchema,
    emergencyContactCountry: phoneCountrySchema,
  })
  .superRefine((data, ctx) => {
    if (data.role === PASSENGER_ROLE.TITULAR && data.isMinor) {
      ctx.addIssue({
        code: "custom",
        path: ["isMinor"],
        message: "El titular debe ser un adulto (es el responsable financiero)",
      });
    }
    if (data.boardingPointId && data.inheritTitularBoardingPoint) {
      ctx.addIssue({
        code: "custom",
        path: ["boardingPointId"],
        message: "Elige un punto de abordaje o hereda el del titular, no ambos",
      });
    }
    refinePhoneCountry(ctx, data.whatsapp, data.whatsappCountry, "whatsapp");
    refinePhoneCountry(
      ctx,
      data.emergencyContactPhone,
      data.emergencyContactCountry,
      "emergencyContactPhone",
    );
    if (!data.isMinor) {
      if (data.whatsapp === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["whatsapp"],
          message: "El WhatsApp es obligatorio para adultos",
        });
      }
      if (data.email && !z.email().safeParse(data.email).success) {
        ctx.addIssue({ code: "custom", path: ["email"], message: "Correo electrónico inválido" });
      }
    }
  });

export type TransferPassengerBody = z.infer<typeof transferPassengerBodySchema>;

export type CancellationResolutionBody = z.infer<typeof cancellationResolutionBodySchema>;

export type PublicRegisterBody = z.infer<typeof publicRegisterBodySchema>;
export type CreatePublicPreBookingBody = z.infer<typeof publicPreBookingBodySchema>;

// ---------------------------------------------------------------------------
// Inscripción directa del operador (titular + acompañantes opcionales, sin Magic Link previo)
// ---------------------------------------------------------------------------

const enrollmentName = z
  .string({ error: "El nombre completo es obligatorio" })
  .trim()
  .min(3, "El nombre debe tener al menos 3 caracteres")
  .max(255, "El nombre es demasiado largo");

/** Contacto de emergencia opcional: nombre y teléfono van juntos (o ninguno). */
const enrollmentEmergencyFields = {
  emergencyContactName: emptyToUndefined,
  emergencyContactPhone: optionalPhoneSchema,
  emergencyContactCountry: phoneCountrySchema,
};

const optionalBoardingPoint = z
  .string()
  .trim()
  .max(255)
  .optional()
  .transform((value) => (value ? value : undefined));

const refineEnrollmentEmergency = (
  data: {
    emergencyContactName?: string | undefined;
    emergencyContactPhone?: string | undefined;
    emergencyContactCountry?: string | null | undefined;
  },
  ctx: z.RefinementCtx,
) => {
  const hasName = Boolean(data.emergencyContactName);
  const hasPhone = Boolean(data.emergencyContactPhone);
  if (hasName !== hasPhone) {
    ctx.addIssue({
      code: "custom",
      path: [hasName ? "emergencyContactPhone" : "emergencyContactName"],
      message: "Captura el nombre y el teléfono del contacto de emergencia, o ninguno de los dos",
    });
  }
};

const enrollmentTitularSchema = z
  .object({
    fullName: enrollmentName,
    whatsapp: phoneSchemaWith("El WhatsApp del titular es obligatorio"),
    whatsappCountry: phoneCountrySchema,
    birthDate: requiredBirthDate,
    email: optionalEmailSchema,
    boardingPoint: optionalBoardingPoint,
    ...enrollmentEmergencyFields,
  })
  .superRefine((data, ctx) => {
    refinePhoneCountry(ctx, data.whatsapp, data.whatsappCountry, "whatsapp");
    refinePhoneCountry(
      ctx,
      data.emergencyContactPhone,
      data.emergencyContactCountry,
      "emergencyContactPhone",
    );
    refineEnrollmentEmergency(data, ctx);
    if (!hasReachedAge(data.birthDate, ADULT_AGE)) {
      ctx.addIssue({ code: "custom", path: ["birthDate"], message: MINOR_HOLDER_ERROR });
    }
    if (data.emergencyContactPhone && isSamePhone(data.emergencyContactPhone, data.whatsapp)) {
      ctx.addIssue({
        code: "custom",
        path: ["emergencyContactPhone"],
        message: "El contacto de emergencia debe ser distinto al WhatsApp del titular",
      });
    }
  });

const enrollmentCompanionSchema = z
  .object({
    fullName: enrollmentName,
    passengerType: z.enum(PASSENGER_TYPE.enumValues, {
      error: "El tipo de pasajero no es válido",
    }),
    birthDate: requiredBirthDate,
    // Adultos: obligatorio. Menores: opcional (sin WhatsApp se crea un viajero nuevo sin teléfono).
    whatsapp: optionalPhoneSchema,
    whatsappCountry: phoneCountrySchema,
    email: optionalEmailSchema,
    boardingPoint: optionalBoardingPoint,
    inheritTitularBoardingPoint: z.boolean().default(false),
    inheritTitularEmergencyContact: z.boolean().default(false),
    ...enrollmentEmergencyFields,
  })
  .superRefine((data, ctx) => {
    refinePhoneCountry(ctx, data.whatsapp, data.whatsappCountry, "whatsapp");
    refinePhoneCountry(
      ctx,
      data.emergencyContactPhone,
      data.emergencyContactCountry,
      "emergencyContactPhone",
    );
    refineEnrollmentEmergency(data, ctx);
    const reachedAdulthood = hasReachedAge(data.birthDate, ADULT_AGE);
    if (data.passengerType === "ADULT") {
      if (!reachedAdulthood) {
        ctx.addIssue({
          code: "custom",
          path: ["passengerType"],
          message: "Un pasajero menor de 18 años debe registrarse como Niño",
        });
      }
      if (!data.whatsapp) {
        ctx.addIssue({
          code: "custom",
          path: ["whatsapp"],
          message: "El WhatsApp es obligatorio para adultos",
        });
      }
    } else if (reachedAdulthood) {
      ctx.addIssue({
        code: "custom",
        path: ["passengerType"],
        message: "Un pasajero de 18 años o más debe registrarse como Adulto",
      });
    }
    if (data.inheritTitularBoardingPoint && data.boardingPoint) {
      ctx.addIssue({
        code: "custom",
        path: ["boardingPoint"],
        message: "Indica un punto de abordaje o hereda el del titular, no ambos",
      });
    }
    if (data.inheritTitularEmergencyContact && data.emergencyContactPhone) {
      ctx.addIssue({
        code: "custom",
        path: ["emergencyContactPhone"],
        message: "Captura un contacto de emergencia o hereda el del titular, no ambos",
      });
    }
  });

/** `POST /bookings/:id/direct-enrollment` (id = tour). Máximo 9 acompañantes por inscripción. */
export const directEnrollmentBodySchema = z
  .object({
    titular: enrollmentTitularSchema,
    companions: z
      .array(enrollmentCompanionSchema, { error: "La lista de acompañantes no es válida" })
      .max(9, "Una inscripción admite hasta 9 acompañantes")
      .default([]),
  })
  .superRefine((data, ctx) => {
    // WhatsApp repetido dentro del mismo grupo (titular y acompañantes con teléfono).
    const phones = [data.titular.whatsapp, ...data.companions.map((c) => c.whatsapp)];
    phones.forEach((phone, index) => {
      if (phone && phones.findIndex((other) => other && isSamePhone(other, phone)) !== index) {
        ctx.addIssue({
          code: "custom",
          path: index === 0 ? ["titular", "whatsapp"] : ["companions", index - 1, "whatsapp"],
          message: "El WhatsApp está repetido dentro del grupo",
        });
      }
    });
  });

export type DirectEnrollmentBody = z.infer<typeof directEnrollmentBodySchema>;
