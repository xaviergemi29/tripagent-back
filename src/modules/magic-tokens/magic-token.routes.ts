import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { MagicTokenService } from "./magic-token.service.js";
import {
  lookupTravelerQuerySchema,
  validateTokenParamsSchema,
  verifyHolderBodySchema,
} from "./magic-token.schema.js";
import { TravelerService } from "../travelers/travelers.service.js";
import { RATE_LIMITS } from "../../shared/security/rate-limits.js";
import {
  HOLDER_MISMATCH_CODE,
  HOLDER_MISMATCH_MESSAGE,
  requireHolderToken,
} from "../../shared/security/holder-access-token.js";

/** Magic Link (público: lo autentica el token de la URL). Prefijo: /api/magic-tokens. */
export async function magicTokensRoutes(app: FastifyInstance) {
  const server = app.withTypeProvider<ZodTypeProvider>();

  server.get(
    "/:token/validate",
    {
      config: { rateLimit: RATE_LIMITS.publicRead },
      schema: { params: validateTokenParamsSchema },
    },
    async (request, reply) => {
      try {
        const result = await MagicTokenService.validate(request.params.token);

        if (result.error) {
          const statusCode =
            result.error.code === "NOT_FOUND" ? 404 : result.error.code === "EXPIRED" ? 410 : 409;
          return reply.status(statusCode).send({ isValid: false, error: result.error });
        }

        return reply.status(200).send(result);
      } catch (error) {
        // Formato propio del Magic Link (`{ isValid, error: { code, message } }`) que el front lee.
        // `SERVER_ERROR`, no `NOT_FOUND`: una falla nuestra no debe decirle al cliente que su enlace
        // no existe (hasta el 2026-11-16 lo hacía); el front le pide reintentar.
        app.log.error(error, "Error interno validando token");
        return reply.status(500).send({
          isValid: false,
          error: { code: "SERVER_ERROR", message: "Error interno del servidor" },
        });
      }
    },
  );

  /**
   * Verificación del titular: su WhatsApp debe coincidir con el de la reserva del token. 200 con el
   * token del titular (header `X-Holder-Token`, 24 h) y los datos para prellenar; 401
   * `HOLDER_MISMATCH` sin revelar el número; 409 `REGISTRATION_CLOSED` (manejador global); 404 con
   * el formato de `validate`.
   */
  server.post(
    "/:token/verify-holder",
    {
      config: { rateLimit: RATE_LIMITS.verifyHolder },
      schema: { params: validateTokenParamsSchema, body: verifyHolderBodySchema },
    },
    async (request, reply) => {
      const result = await MagicTokenService.verifyHolder(
        request.params.token,
        request.body.whatsappPhone,
      );
      if (result.status === "NOT_FOUND") {
        return reply.status(404).send({ isValid: false, error: { code: "NOT_FOUND" } });
      }
      if (result.status === "MISMATCH") {
        return reply
          .status(401)
          .send({ error: HOLDER_MISMATCH_MESSAGE, code: HOLDER_MISMATCH_CODE });
      }
      return reply.status(200).send({
        data: {
          holderAccessToken: result.holderAccessToken,
          expiresAt: result.expiresAt,
          prefillData: result.prefillData,
        },
      });
    },
  );

  /**
   * Autocompletar del formulario de registro por WhatsApp (sin notas médicas). Exige el token del
   * titular (`X-Holder-Token`, OBS-029) y solo responde mientras la reserva del token espera el
   * registro del grupo (ver `findRegistrationContext`).
   */
  server.get(
    "/:token/lookup-traveler",
    {
      config: { rateLimit: RATE_LIMITS.lookupTraveler },
      schema: { params: validateTokenParamsSchema, querystring: lookupTravelerQuerySchema },
      preHandler: requireHolderToken((request) => (request.params as { token: string }).token),
    },
    async (request, reply) => {
      const context = await MagicTokenService.findRegistrationContext(request.params.token);
      if (!context) return reply.status(400).send({ error: "Token inválido o expirado" });

      const traveler = await TravelerService.findSingleTravelerByPhone(
        request.query.phone,
        context.agencyId,
      );
      if (!traveler) return reply.status(404).send({ message: "No registrado" });

      return reply.status(200).send({
        fullName: traveler.fullName,
        email: traveler.email,
        emergencyContactName: traveler.emergencyContactName,
        emergencyContactPhone: traveler.emergencyContactPhone,
        birthDate: traveler.birthDate,
      });
    },
  );
}
