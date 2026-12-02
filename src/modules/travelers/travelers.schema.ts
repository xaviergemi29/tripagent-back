import { z } from "zod";
import { FUTURE_BIRTH_DATE_ERROR, isFutureDate } from "../../shared/utils/mexico-date.util.js";
import type { CountryCode } from "libphonenumber-js";
import {
  phoneCountrySchema,
  phoneSchema,
  phoneSchemaWith,
  refinePhoneCountry,
} from "../../shared/schemas/phone.schema.js";

export const getTravelerByIdParamsSchema = z.object({
  travelerId: z.uuid("El ID del viajero debe ser un UUID válido"),
});

/**
 * Correo opcional del viajero (registro del Magic Link y "Editar viajero"; 2026-11-25): ausente →
 * sin cambio; `null`, "" o el marcador anterior "N/A" de los menores → `null`; con texto, se recorta
 * y debe tener formato de correo.
 */
export const optionalEmailSchema = z.preprocess((val) => {
  if (typeof val !== "string") return val;
  const text = val.trim();
  return text === "" || text.toUpperCase() === "N/A" ? null : text;
}, z.email("Correo electrónico inválido").max(255).nullable().optional());

const textError = (requiredMessage: string) => ({
  error: (issue: { input?: unknown }) =>
    issue.input === undefined ? requiredMessage : "El valor capturado no es texto válido",
});

export const baseTravelerSchema = z.object(
  {
    fullName: z
      .string(textError("El nombre completo es obligatorio"))
      .trim()
      .min(3, "El nombre debe tener al menos 3 caracteres")
      .max(255, "El nombre es demasiado largo"),

    // Teléfonos internacionales: E.164 + país (shared/schemas/phone.schema.ts). Los 10 dígitos de
    // clientes anteriores se siguen aceptando como números mexicanos.
    whatsappPhone: phoneSchema.optional(),
    whatsappCountry: phoneCountrySchema,

    email: optionalEmailSchema,

    emergencyContactName: z
      .string(textError("El nombre del contacto de emergencia es obligatorio"))
      .trim()
      .min(3, "El nombre del contacto de emergencia es obligatorio (mínimo 3 caracteres)")
      .max(255),
    emergencyContactPhone: phoneSchemaWith("El teléfono del contacto de emergencia es obligatorio"),
    emergencyContactCountry: phoneCountrySchema,
    birthDate: z
      .string()
      .date("La fecha de nacimiento no es válida")
      .refine((date) => !isFutureDate(date), FUTURE_BIRTH_DATE_ERROR)
      .optional(),
    customFields: z.record(z.string(), z.unknown()).default({}),
  },
  { error: "Faltan los datos del viajero" },
);

export const getTravelersQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  // Opcional (inscripción directa): marca cada viajero con `isEnrolledInTour` para ese tour.
  tourId: z.uuid("El ID del tour debe ser un UUID válido").optional(),
  limit: z.coerce.number().min(1).max(100).default(100),
  offset: z.coerce.number().min(0).default(0),
});

/** Lada del país = lada del número (WhatsApp y emergencia). */
export function refineTravelerPhones(
  data: {
    whatsappPhone?: string | undefined;
    whatsappCountry?: CountryCode | null | undefined;
    emergencyContactPhone?: string | undefined;
    emergencyContactCountry?: CountryCode | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  refinePhoneCountry(ctx, data.whatsappPhone, data.whatsappCountry, "whatsappPhone");
  refinePhoneCountry(
    ctx,
    data.emergencyContactPhone,
    data.emergencyContactCountry,
    "emergencyContactPhone",
  );
}

export const updateTravelerBodySchema = baseTravelerSchema
  .partial()
  .superRefine(refineTravelerPhones);

export type UpdateTravelerBody = z.infer<typeof updateTravelerBodySchema>;
export type GetTravelersQuery = z.infer<typeof getTravelersQuerySchema>;
