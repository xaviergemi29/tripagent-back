import z from "zod";
import { newPasswordSchema, passwordSchema } from "../../shared/schemas/password.schema.js";
import {
  phoneCountrySchema,
  phoneSchema,
  refinePhoneCountry,
} from "../../shared/schemas/phone.schema.js";

export const loginBodySchema = z.object({
  // trim/minúsculas ANTES de validar: z.email().trim() valida primero y rechazaba " a@b.mx"
  // (2026-11-22). Los correos se guardan en minúsculas (CLI y /registro).
  email: z.string().trim().toLowerCase().pipe(z.email("Correo electrónico inválido")),
  // Recortada y 8–72, sin la lista de triviales (no se bloquea a quien ya tiene una cuenta).
  password: passwordSchema,
});

export const changePasswordBodySchema = z
  .object({
    currentPassword: passwordSchema,
    newPassword: newPasswordSchema,
    confirmPassword: z.string().trim().min(1, "Confirma la nueva contraseña"),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: "Las contraseñas no coinciden",
    path: ["confirmPassword"],
  })
  .refine((data) => data.currentPassword !== data.newPassword, {
    message: "La nueva contraseña no puede ser igual a la actual",
    path: ["newPassword"],
  });

export type ChangePasswordBody = z.infer<typeof changePasswordBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;

/**
 * Alta de agencia desde la web (`POST /auth/register-agency`, página /registro; 2026-11-22).
 * Espejo: `tripagent-front/src/features/auth/schemas/register-agency.schema.ts`. El WhatsApp es
 * internacional (E.164 + país, regla 21). `plan` es informativo: hoy hay un solo plan.
 */
export const registerAgencyBodySchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(3, "Ingresa tu nombre completo")
      .max(80, "Nombre demasiado largo"),
    agencyName: z
      .string()
      .trim()
      .min(2, "Ingresa el nombre comercial de tu agencia")
      .max(100, "Nombre de agencia demasiado largo"),
    whatsapp: phoneSchema,
    whatsappCountry: phoneCountrySchema,
    // trim/minúsculas ANTES de validar (z.email().trim() valida primero y rechaza " a@b.mx").
    email: z.string().trim().toLowerCase().pipe(z.email("Ingresa un correo electrónico válido")),
    password: newPasswordSchema,
    plan: z.string().trim().max(40).optional(),
  })
  .superRefine((data, ctx) =>
    refinePhoneCountry(ctx, data.whatsapp, data.whatsappCountry, "whatsapp"),
  );

export type RegisterAgencyBody = z.infer<typeof registerAgencyBodySchema>;
