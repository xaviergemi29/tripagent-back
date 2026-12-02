import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { resolveSecrets } from "./security.config.js";

/**
 * Acceso del coordinador al enlace de staff (regla 26): PIN de 4 dígitos que el operador comparte
 * aparte y, tras teclearlo bien, un token sin estado que el front envía en `X-Staff-Token`.
 *
 * Token: `<payload base64url>.<firma base64url>` con `payload = { e: vence (ms) }` y firma
 * HMAC-SHA256 de `payload.token.pin` con una clave derivada de `JWT_SECRET` con su propio prefijo
 * de dominio (distinto del JWT de sesión y del token del titular). Queda ligado al token del
 * enlace Y al PIN vigente: regenerar el enlace (o su PIN) invalida todos los accesos previos.
 */
export const STAFF_TOKEN_HEADER = "x-staff-token";
export const STAFF_ACCESS_TTL_MS = 48 * 60 * 60 * 1000;

export const STAFF_PIN_MISMATCH_CODE = "STAFF_PIN_MISMATCH";
export const STAFF_PIN_MISMATCH_MESSAGE =
  "El PIN no es correcto. Verifica los 4 dígitos con la agencia.";
export const STAFF_TOKEN_INVALID_CODE = "STAFF_TOKEN_INVALID";
export const STAFF_TOKEN_INVALID_MESSAGE =
  "Tu acceso expiró o el enlace fue actualizado. Ingresa el PIN nuevamente.";

/** PIN numérico de 4 dígitos con ceros a la izquierda ("0042"). */
export const generateStaffPin = (): string => randomInt(0, 10000).toString().padStart(4, "0");

const staffKey = (): Buffer =>
  createHmac("sha256", resolveSecrets().jwtSecret).update("tripagent:staff-access:v1").digest();

const sign = (encodedPayload: string, token: string, pin: string): Buffer =>
  createHmac("sha256", staffKey()).update(`${encodedPayload}.${token}.${pin}`).digest();

/** Comparación en tiempo constante del PIN capturado con el vigente (`null` = enlace sin PIN). */
export const isStaffPinMatch = (received: string, current: string | null): boolean => {
  if (!current) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(current);
  return left.length === right.length && timingSafeEqual(left, right);
};

export const createStaffAccessToken = (
  token: string,
  pin: string,
  now: number = Date.now(),
): { staffAccessToken: string; expiresAt: string } => {
  const expiresAtMs = now + STAFF_ACCESS_TTL_MS;
  const encodedPayload = Buffer.from(JSON.stringify({ e: expiresAtMs })).toString("base64url");
  const signature = sign(encodedPayload, token, pin).toString("base64url");
  return {
    staffAccessToken: `${encodedPayload}.${signature}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
};

/** `true` si la firma corresponde a este enlace y a su PIN vigente y el acceso no venció. */
export const verifyStaffAccessToken = (
  staffAccessToken: string | undefined,
  token: string,
  pin: string | null,
  now: number = Date.now(),
): boolean => {
  if (!pin || !staffAccessToken || staffAccessToken.length > 512) return false;
  const [encodedPayload, encodedSignature, extra] = staffAccessToken.split(".");
  if (!encodedPayload || !encodedSignature || extra !== undefined) return false;

  const expected = sign(encodedPayload, token, pin);
  const received = Buffer.from(encodedSignature, "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return false;

  try {
    const payload: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (typeof payload !== "object" || payload === null) return false;
    const { e: expiresAtMs } = payload as { e?: unknown };
    return typeof expiresAtMs === "number" && expiresAtMs > now;
  } catch {
    return false;
  }
};
