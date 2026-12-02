import { z } from "zod";

/** Cuerpo de la ruta de pase de lista del enlace de staff. */
export const setBoardingBodySchema = z.object({
  boarded: z.boolean("Indica si el pasajero abordó"),
});

/** El formato del token y de la clave se valida en el servicio (404 único, sin oráculo). */
export const publicBoardingParamsSchema = z.object({
  token: z.string().max(64),
});

export const publicBoardingPassengerParamsSchema = z.object({
  token: z.string().max(64),
  boardingKey: z.string().max(64),
});
