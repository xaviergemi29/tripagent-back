import z from "zod";
import { isTrivialPassword } from "../utils/password-strength.util.js";

export const PASSWORD_MIN_LENGTH = 8;
/** bcrypt solo usa los primeros 72 BYTES: "ñ" o "é" ocupan 2. */
export const PASSWORD_MAX_LENGTH = 72;

/**
 * Campo de contraseña de los tres flujos (login, registro de agencia y cambio): se recorta ANTES de
 * validar y de procesar (la API guarda y compara el valor recortado), 8–72 caracteres y 72 bytes.
 * Espejo: `tripagent-front/src/shared/schemas/password.schema.ts`.
 */
export const passwordSchema = z
  .string()
  .trim()
  .min(PASSWORD_MIN_LENGTH, "La contraseña debe tener al menos 8 caracteres")
  // Los bytes UTF-8 cubren también el máximo en caracteres (cada carácter ocupa ≥ 1 byte).
  .refine((value) => Buffer.byteLength(value, "utf8") <= PASSWORD_MAX_LENGTH, {
    message: "La contraseña no puede superar los 72 caracteres",
  });

/** Contraseña nueva (registro de agencia y cambio): además, no puede ser una contraseña obvia. */
export const newPasswordSchema = passwordSchema.refine((value) => !isTrivialPassword(value), {
  message: "Elige una contraseña menos común: evita secuencias o palabras obvias.",
});
