/**
 * Errores de negocio tipados. El manejador global de `app.ts` (`setErrorHandler`) los traduce a
 * HTTP con `instanceof`: NotFound → 404, BusinessRule → 400, Conflict → 409. Nunca compares el texto
 * del mensaje para decidir el código.
 */

import { CONFLICT_CODE, type ConflictCode } from "../constants/domain.constants.js";

/** El recurso no existe o no pertenece a la agencia de la sesión → 404. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/** Regla de negocio violada por los datos recibidos → 400. */
export class BusinessRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusinessRuleError";
  }
}

/** La petición está autenticada pero no puede hacer esta operación → 403, con `code` en la respuesta. */
export class ForbiddenError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ForbiddenError";
  }
}

/**
 * La operación choca con el estado actual del recurso → 409. `code` (opcional) viaja en la respuesta
 * para que el cliente decida qué mostrar sin comparar el texto.
 */
export class ConflictError extends Error {
  constructor(
    message: string,
    public readonly code?: ConflictCode,
  ) {
    super(message);
    this.name = "ConflictError";
  }
}

/** No hay lugares vendibles suficientes en el tour → 409. */
export class CapacityExceededError extends ConflictError {
  constructor(public readonly availableSeats: number) {
    super(
      `Capacidad excedida. Solo quedan ${Math.max(0, availableSeats)} lugares disponibles.`,
      CONFLICT_CODE.CAPACITY_EXCEEDED,
    );
    this.name = "CapacityExceededError";
  }
}

const pluralSeats = (count: number, singular: string, plural: string): string =>
  `${count} ${count === 1 ? singular : plural}`;

/**
 * El cupo de staff pedido (`requestedStaffCapacity`) queda por debajo de los asientos de staff
 * asignados en el croquis → 409. `releasableSeatLabels` = bloqueos de staff que el operador puede
 * liberar con `releaseStaffSeats` en el mismo `PATCH /tours/:id`.
 */
export class StaffSeatsExceedCapacityError extends ConflictError {
  constructor(
    public readonly assignedStaffSeats: number,
    public readonly requestedStaffCapacity: number,
    public readonly releasableSeatLabels: string[],
  ) {
    const toRelease = assignedStaffSeats - requestedStaffCapacity;
    super(
      `No puedes reducir los lugares de staff a ${requestedStaffCapacity} porque actualmente hay ${pluralSeats(assignedStaffSeats, "asiento asignado", "asientos asignados")} en el croquis del autobús. Libera primero ${pluralSeats(toRelease, "asiento", "asientos")} de staff en el mapa antes de reducir el cupo.`,
      CONFLICT_CODE.STAFF_SEATS_EXCEED_CAPACITY,
    );
    this.name = "StaffSeatsExceedCapacityError";
  }
}

/**
 * La unidad (`passengerSeats`) no alcanza para los lugares ocupados más el staff del tour → 409.
 * `requiredSeats` = staff + max(ocupados, 1): al menos un lugar a la venta.
 */
export class VehicleCapacityInsufficientError extends ConflictError {
  readonly requiredSeats: number;
  constructor(
    public readonly passengerSeats: number,
    public readonly occupiedSeats: number,
    public readonly staffCapacity: number,
  ) {
    const requiredSeats = staffCapacity + Math.max(occupiedSeats, 1);
    const unit = pluralSeats(passengerSeats, "asiento", "asientos");
    super(
      passengerSeats <= staffCapacity
        ? `La unidad tiene ${unit} y el tour reserva ${pluralSeats(staffCapacity, "lugar de staff", "lugares de staff")}: no quedaría ningún lugar a la venta. Reduce los lugares de staff o elige una unidad más grande.`
        : `La unidad tiene ${unit} y el tour necesita ${requiredSeats}: ${pluralSeats(occupiedSeats, "lugar ocupado", "lugares ocupados")} + ${pluralSeats(staffCapacity, "lugar de staff", "lugares de staff")}. Elige una unidad más grande, libera lugares o reduce los lugares de staff.`,
      CONFLICT_CODE.VEHICLE_CAPACITY_INSUFFICIENT,
    );
    this.name = "VehicleCapacityInsufficientError";
    this.requiredSeats = requiredSeats;
  }
}

/** La capacidad total pedida supera los asientos de la unidad asignada → 409. */
export class MaxCapacityExceedsVehicleError extends ConflictError {
  constructor(
    public readonly passengerSeats: number,
    public readonly requestedMaxCapacity: number,
  ) {
    super(
      `La unidad asignada tiene ${pluralSeats(passengerSeats, "asiento", "asientos")}: la capacidad total no puede ser mayor a ${passengerSeats}. Cambia de unidad o reduce la capacidad.`,
      CONFLICT_CODE.MAX_CAPACITY_EXCEEDS_VEHICLE,
    );
    this.name = "MaxCapacityExceedsVehicleError";
  }
}

/** El asiento ya lo ocupa otro pasajero activo → 409 (OBS-039). `occupantName` viaja en la respuesta. */
export class SeatAlreadyOccupiedError extends ConflictError {
  constructor(
    public readonly seatLabel: string,
    public readonly occupantName: string,
  ) {
    super(
      `El asiento ${seatLabel} ya está ocupado por ${occupantName}.`,
      CONFLICT_CODE.SEAT_ALREADY_OCCUPIED,
    );
    this.name = "SeatAlreadyOccupiedError";
  }
}
