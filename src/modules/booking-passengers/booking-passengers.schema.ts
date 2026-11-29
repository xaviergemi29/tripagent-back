import { z } from "zod";
import { cancellationResolutionBodySchema } from "../bookings/booking.schema.js";

export const cancelPassengerParamsSchema = z.object({
  bookingId: z.uuid("Id de reserva inválida"),
  travelerId: z.uuid("ID de viajero inválido"),
});

// Resolución del dinero de la baja (retención y devolución combinables), la misma que la
// cancelación total. Tope: retención + devolución ≤ min(lo abonado disponible, precio del lugar).
export const cancelPassengerBodySchema = cancellationResolutionBodySchema;
