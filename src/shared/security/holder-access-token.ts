import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { resolveSecrets } from "./security.config.js";

/**
 * Token de verificación del titular del Magic Link (`POST /magic-tokens/:token/verify-holder`).
 *
 * Sin estado (sin tablas): `<payload base64url>.<firma base64url>`, con `payload = { b: bookingId,
 * e: vence (ms) }` y la firma HMAC-SHA256 de `payload.magicToken` con una clave **derivada** de
 * `JWT_SECRET` para este único fin. El magic token no viaja dentro: queda ligado por la firma, así
 * que un token regenerado (transferencia de titular) invalida al instante los anteriores.
 *
 * No es un JWT (dos partes, otra clave): `app.authenticate` nunca lo acepta como sesión del panel.
 */
export const HOLDER_TOKEN_HEADER = "x-holder-token";
export const HOLDER_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const HOLDER_MISMATCH_CODE = "HOLDER_MISMATCH";
export const HOLDER_MISMATCH_MESSAGE =
  "El número no coincide con el titular de esta reserva. Verifica los dígitos o pide ayuda a la agencia.";
export const HOLDER_PHONE_MISMATCH_CODE = "HOLDER_PHONE_MISMATCH";
export const HOLDER_PHONE_MISMATCH_MESSAGE =
  "El WhatsApp del titular debe ser el número que verificaste. Vuelve a confirmar tu número.";
export const HOLDER_TOKEN_INVALID_CODE = "HOLDER_TOKEN_INVALID";
export const HOLDER_TOKEN_INVALID_MESSAGE =
  "Tu sesión de verificación expiró. Vuelve a confirmar tu número de WhatsApp.";

const holderKey = (): Buffer =>
  createHmac("sha256", resolveSecrets().jwtSecret).update("tripagent:holder-access:v1").digest();

const sign = (encodedPayload: string, magicToken: string): Buffer =>
  createHmac("sha256", holderKey()).update(`${encodedPayload}.${magicToken}`).digest();

/** Emite el token del titular de `bookingId` para el magic token `magicToken` (vigencia 24 h). */
export const createHolderAccessToken = (
  bookingId: string,
  magicToken: string,
  now: number = Date.now(),
): { holderAccessToken: string; expiresAt: string } => {
  const expiresAtMs = now + HOLDER_TOKEN_TTL_MS;
  const encodedPayload = Buffer.from(JSON.stringify({ b: bookingId, e: expiresAtMs })).toString(
    "base64url",
  );
  const signature = sign(encodedPayload, magicToken).toString("base64url");
  return {
    holderAccessToken: `${encodedPayload}.${signature}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
};

/**
 * Verifica firma, vigencia y que el token se emitió para `magicToken`. Devuelve el `bookingId`
 * firmado o `null` si el token falta, está mal formado, vencido o es de otra reserva.
 */
export const verifyHolderAccessToken = (
  holderAccessToken: string | undefined,
  magicToken: string,
  now: number = Date.now(),
): string | null => {
  if (!holderAccessToken || holderAccessToken.length > 512) return null;
  const [encodedPayload, encodedSignature, extra] = holderAccessToken.split(".");
  if (!encodedPayload || !encodedSignature || extra !== undefined) return null;

  const expected = sign(encodedPayload, magicToken);
  const received = Buffer.from(encodedSignature, "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;

  try {
    const payload: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (typeof payload !== "object" || payload === null) return null;
    const { b: bookingId, e: expiresAtMs } = payload as { b?: unknown; e?: unknown };
    if (typeof bookingId !== "string" || typeof expiresAtMs !== "number") return null;
    if (expiresAtMs <= now) return null;
    return bookingId;
  } catch {
    return null;
  }
};

/**
 * `preHandler` de las rutas del registro del Magic Link: exige `X-Holder-Token` válido para el
 * magic token de la petición **antes** de consultar o escribir; si no, 401 `HOLDER_TOKEN_INVALID`.
 */
export const requireHolderToken =
  (getMagicToken: (request: FastifyRequest) => string) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers[HOLDER_TOKEN_HEADER];
    const holderAccessToken = Array.isArray(header) ? header[0] : header;
    if (!verifyHolderAccessToken(holderAccessToken, getMagicToken(request))) {
      return reply
        .status(401)
        .send({ error: HOLDER_TOKEN_INVALID_MESSAGE, code: HOLDER_TOKEN_INVALID_CODE });
    }
  };
