import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import {
  addPassengerToBookingBody,
  directEnrollmentBodySchema,
  bookingByIdParamsSchema,
  cancelBookingParamsSchema,
  cancelFullBookingBodySchema,
  publicRegisterBodySchema,
  promoteTitularBodySchema,
  tourByIdParamsSchema,
  transferPassengerBodySchema,
  voidChargeBodySchema,
  voidChargeParamsSchema,
} from "./booking.schema.js";
import { BookingService } from "./booking.service.js";
import { BookingEnrollmentService } from "./booking-enrollment.service.js";
import { RATE_LIMITS } from "../../shared/security/rate-limits.js";
import { requireHolderToken } from "../../shared/security/holder-access-token.js";
import { getErrorCode } from "../../shared/utils/db-error.util.js";

/**
 * Reservas. Prefijo: /api/bookings. Sin try/catch: los errores de dominio (NotFound → 404,
 * BusinessRule → 400, Conflict → 409) y los 500 los traduce el manejador global de app.ts.
 *
 * `POST /` (registro de grupo con sesión) se eliminó el 2026-11-15 (auditoría de arquitectura): no
 * tenía consumidores, duplicaba `POST /public/register` sin exigir el aviso de privacidad (regla 19)
 * y no comprobaba que el token fuera de la agencia de la sesión.
 */
export async function bookingRoutes(app: FastifyInstance) {
  const server = app.withTypeProvider<ZodTypeProvider>();

  // Registro del grupo desde el Magic Link (público: lo autentican el token del cuerpo y el token
  // del titular verificado, header `X-Holder-Token`; sin él, 401 antes de consultar o escribir).
  server.post(
    "/public/register",
    {
      config: { rateLimit: RATE_LIMITS.publicRegister },
      schema: { body: publicRegisterBodySchema },
      preHandler: requireHolderToken((request) => (request.body as { token: string }).token),
    },
    async (request, reply) => {
      const booking = await BookingService.processGroupBooking(request.body);
      return reply.status(201).send(booking);
    },
  );

  // Inscripción directa del operador: titular + acompañantes con datos completos (sin Magic Link
  // de registro previo). No genera avisos in-app.
  server.post(
    "/:id/direct-enrollment",
    {
      onRequest: [app.authenticate],
      schema: { body: directEnrollmentBodySchema, params: tourByIdParamsSchema },
    },
    async (request, reply) => {
      const result = await BookingEnrollmentService.enroll(
        request.params.id,
        request.body,
        request.user.agencyId,
        request.user.id,
      );
      return reply.status(201).send({ success: true, data: result });
    },
  );

  server.post(
    "/:bookingId/add-passenger",
    {
      onRequest: [app.authenticate],
      schema: { params: bookingByIdParamsSchema, body: addPassengerToBookingBody },
    },
    async (request, reply) => {
      const result = await BookingService.addPassengerToBooking(
        request.params.bookingId,
        request.body.tourId,
        request.user.agencyId,
      );
      return reply.status(200).send(result);
    },
  );

  server.delete(
    "/:bookingId/pending-slots",
    { onRequest: [app.authenticate], schema: { params: bookingByIdParamsSchema } },
    async (request, reply) => {
      const result = await BookingService.removePendingSlot(
        request.params.bookingId,
        request.user.agencyId,
      );
      return reply.status(200).send(result);
    },
  );

  server.patch(
    "/:id/cancel-full",
    {
      onRequest: [app.authenticate],
      schema: { params: cancelBookingParamsSchema, body: cancelFullBookingBodySchema },
    },
    async (request, reply) => {
      const result = await BookingService.cancelFullBooking(
        request.params.id,
        request.body,
        request.user.agencyId,
        request.user.id,
      );
      return reply.status(200).send({ success: true, data: result });
    },
  );

  // Promoción de un acompañante adulto a titular (antes de dar de baja al titular anterior).
  server.patch(
    "/:id/titular",
    {
      onRequest: [app.authenticate],
      schema: { params: cancelBookingParamsSchema, body: promoteTitularBodySchema },
    },
    async (request, reply) => {
      const result = await BookingService.promoteTitular(
        request.params.id,
        request.body.travelerId,
        request.user.agencyId,
      );
      return reply.status(200).send({ success: true, data: result });
    },
  );

  // Anulación de un cargo de la reserva (retención); la obligación se recalcula.
  server.post(
    "/:id/charges/:chargeId/void",
    {
      onRequest: [app.authenticate],
      schema: { params: voidChargeParamsSchema, body: voidChargeBodySchema },
    },
    async (request, reply) => {
      const result = await BookingService.voidCharge(
        request.params.id,
        request.params.chargeId,
        request.body.reason,
        request.user.agencyId,
        request.user.id,
      );
      return reply.status(200).send({ success: true, data: result });
    },
  );

  // Transferencia de un lugar (titular o acompañante) a otra persona.
  server.patch(
    "/:bookingId/transfer",
    {
      onRequest: [app.authenticate],
      schema: { params: bookingByIdParamsSchema, body: transferPassengerBodySchema },
    },
    async (request, reply) => {
      try {
        const result = await BookingService.transferPassenger(
          request.params.bookingId,
          request.body,
          request.user.agencyId,
          request.user.id,
        );
        return reply.status(200).send({ success: true, data: result });
      } catch (error) {
        // Carrera con el índice único (viajero activo dos veces en el tour).
        if (getErrorCode(error) === "23505") {
          return reply
            .status(409)
            .send({ error: "Esta persona ya tiene un lugar activo en este tour." });
        }
        throw error;
      }
    },
  );
}
