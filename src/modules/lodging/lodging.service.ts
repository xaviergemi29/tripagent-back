import { and, asc, desc, eq, inArray, isNull, ne, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, type DbExecutor, type DbTransaction } from "../../db/index.js";
import {
  bookingPassengers,
  bookings,
  lodgingDeletionLogs,
  tourHotelRoomAssignments,
  tourHotelRooms,
  tourHotels,
  tours,
  travelers,
} from "../../db/schema.js";
import {
  LODGING_ROOM_STATUS,
  type LodgingDeletionAction,
  type LodgingRoomStatus,
} from "../../shared/constants/domain.constants.js";
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from "../../shared/errors/domain-errors.js";
import {
  getBedOfSlot,
  getRoomCapacity,
  getSlotLabel,
  withoutBed,
  type RoomBeds,
} from "../../shared/utils/lodging-room.util.js";
import type { StaffHotelExcess } from "../../shared/errors/domain-errors.js";
import { assertTourNotInAuditMode } from "../../shared/utils/tour-audit-mode.util.js";
import type {
  AssignLodgingSlotsBody,
  CreateLodgingRoomsBody,
  UpdateLodgingHotelBody,
  UpdateLodgingRoomBody,
} from "./lodging.schema.js";

const TOUR_NOT_FOUND = "Tour no encontrado";
const HOTEL_NOT_FOUND = "Hotel no encontrado";
export const HOTEL_NAME_IN_USE = "Ya existe un hotel con ese nombre en este tour";
const ROOM_NOT_FOUND = "Habitación no encontrada";
const PASSENGER_NOT_FOUND = "Pasajero no encontrado";
const SLOT_EMPTY = "No hay nadie asignado en esa cama";
const STAFF_SLOT_NOT_FOUND = "Alguno de los lugares indicados no es un lugar de staff de este tour";
const STAFF_NOT_AVAILABLE =
  "Este tour no tiene lugares de staff: define el cupo de staff en el tour antes de asignarlos";
const BED_NOT_FOUND = "Cama no encontrada";
const LAST_BED = "La habitación solo tiene una cama: elimina la habitación completa.";
export const ROOM_NUMBER_IN_USE = "Ese número de cuarto ya está en uso en este hotel";
const SLOT_TAKEN = "Esa cama ya está ocupada";
const PASSENGER_ALREADY_HOUSED = "Ese pasajero ya tiene cama en este hotel";

export interface LodgingSlot {
  slotIndex: number;
  /** Nulo en un lugar de staff. */
  bookingPassengerId: string | null;
  isStaff: boolean;
}

export interface LodgingRoom {
  id: string;
  matrimonialBeds: number;
  singleBeds: number;
  capacity: number;
  position: number;
  roomNumber: string | null;
  status: LodgingRoomStatus;
  slots: LodgingSlot[];
}

export interface LodgingHotel {
  id: string;
  name: string;
  /** E.164; null si no se capturó. */
  phone: string | null;
  checkInNotes: string | null;
  stayNotes: string | null;
  createdAt: string;
  rooms: LodgingRoom[];
}

export interface LodgingPassenger {
  bookingPassengerId: string;
  bookingId: string;
  fullName: string;
  seatLabel: string | null;
  isTitular: boolean;
  groupLabel: string;
}

type RoomRow = Omit<LodgingRoom, "slots"> & { hotelId: string };
type SlotRow = LodgingSlot & { roomId: string };

/** Columnas de la habitación (lista blanca). `hotelId` se usa adentro y no sale en la respuesta. */
const ROOM_COLUMNS = {
  id: tourHotelRooms.id,
  hotelId: tourHotelRooms.hotelId,
  matrimonialBeds: tourHotelRooms.matrimonialBeds,
  singleBeds: tourHotelRooms.singleBeds,
  capacity: tourHotelRooms.capacity,
  position: tourHotelRooms.position,
  roomNumber: tourHotelRooms.roomNumber,
  status: tourHotelRooms.status,
} as const;

/** Columnas del hotel (lista blanca). */
const HOTEL_COLUMNS = {
  id: tourHotels.id,
  name: tourHotels.name,
  phone: tourHotels.phone,
  checkInNotes: tourHotels.checkInNotes,
  stayNotes: tourHotels.stayNotes,
  createdAt: tourHotels.createdAt,
} as const;

type HotelRow = Omit<LodgingHotel, "rooms">;

/** Solo los datos opcionales del hotel que el body define (`undefined` = no tocar). */
function pickHotelDetails(body: {
  phone?: string | null | undefined;
  checkInNotes?: string | null | undefined;
  stayNotes?: string | null | undefined;
}): Partial<Pick<HotelRow, "phone" | "checkInNotes" | "stayNotes">> {
  const details: Partial<Pick<HotelRow, "phone" | "checkInNotes" | "stayNotes">> = {};
  if (body.phone !== undefined) details.phone = body.phone;
  if (body.checkInNotes !== undefined) details.checkInNotes = body.checkInNotes;
  if (body.stayNotes !== undefined) details.stayNotes = body.stayNotes;
  return details;
}

/** Titular ACTUAL de la reserva (`bookings.travelerId`): da el nombre del grupo. */
const groupTitular = alias(travelers, "group_titular");

/**
 * Pasajero vigente del tour: ACTIVE en una reserva de la agencia, no cancelada ni borrada. Solo sus
 * asignaciones cuentan (ocupan la cama y salen en `slots`).
 */
const activePassengerWhere = (tourId: string, agencyId: string): SQL | undefined =>
  and(
    eq(bookings.tourId, tourId),
    eq(bookings.agencyId, agencyId),
    isNull(bookings.deletedAt),
    ne(bookings.status, "CANCELLED"),
    eq(bookingPassengers.status, "ACTIVE"),
  );

const sumCapacity = (rooms: readonly { capacity: number }[]): number =>
  rooms.reduce((sum, room) => sum + room.capacity, 0);

/** Mismo hotel = mismo nombre sin mayúsculas ni espacios a los lados. */
const normalizeHotelName = (name: string): string => name.trim().toLocaleLowerCase("es");

export type PlannedRoom = RoomBeds & {
  capacity: number;
  position: number;
};

/**
 * Habitaciones a crear, en el orden del body: capacidad derivada de las camas, nunca del cliente;
 * posición continuando desde `startPosition`. Nacen sin número y CONSULTED.
 */
export function planRoomBatch(
  rooms: CreateLodgingRoomsBody["rooms"],
  startPosition: number,
): PlannedRoom[] {
  const planned: PlannedRoom[] = [];
  let position = startPosition;
  for (const { matrimonialBeds, singleBeds, quantity } of rooms) {
    const beds = { matrimonialBeds, singleBeds };
    for (let i = 0; i < quantity; i += 1) {
      planned.push({
        ...beds,
        capacity: getRoomCapacity(beds),
        position,
      });
      position += 1;
    }
  }
  return planned;
}

/** Habitación de la respuesta: sin `hotelId` y con sus camas vigentes ordenadas. */
function toRoomView(room: RoomRow, slots: readonly SlotRow[]): LodgingRoom {
  return {
    id: room.id,
    matrimonialBeds: room.matrimonialBeds,
    singleBeds: room.singleBeds,
    capacity: room.capacity,
    position: room.position,
    roomNumber: room.roomNumber,
    status: room.status,
    slots: slots
      .filter((slot) => slot.roomId === room.id)
      .sort((a, b) => a.slotIndex - b.slotIndex)
      .map(({ slotIndex, bookingPassengerId, isStaff }) => ({
        slotIndex,
        bookingPassengerId,
        isStaff,
      })),
  };
}

const sortByPosition = (rooms: readonly RoomRow[]): RoomRow[] =>
  [...rooms].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

/** Camas ocupadas por pasajeros vigentes dentro de `scope` (tour, hotel o habitación). */
async function fetchActiveSlots(
  executor: DbExecutor,
  tourId: string,
  agencyId: string,
  scope: SQL,
): Promise<SlotRow[]> {
  return executor
    .select({
      roomId: tourHotelRoomAssignments.roomId,
      slotIndex: tourHotelRoomAssignments.slotIndex,
      bookingPassengerId: tourHotelRoomAssignments.bookingPassengerId,
      isStaff: tourHotelRoomAssignments.isStaff,
    })
    .from(tourHotelRoomAssignments)
    .innerJoin(
      bookingPassengers,
      eq(bookingPassengers.id, tourHotelRoomAssignments.bookingPassengerId),
    )
    .innerJoin(bookings, eq(bookings.id, bookingPassengers.bookingId))
    .where(
      and(
        scope,
        eq(tourHotelRoomAssignments.agencyId, agencyId),
        activePassengerWhere(tourId, agencyId),
      ),
    );
}

/** Lugares de staff dentro de `scope` (no dependen de ningún pasajero, siempre vigentes). */
async function fetchStaffSlots(
  executor: DbExecutor,
  tourId: string,
  agencyId: string,
  scope: SQL,
): Promise<SlotRow[]> {
  return executor
    .select({
      roomId: tourHotelRoomAssignments.roomId,
      slotIndex: tourHotelRoomAssignments.slotIndex,
      bookingPassengerId: tourHotelRoomAssignments.bookingPassengerId,
      isStaff: tourHotelRoomAssignments.isStaff,
    })
    .from(tourHotelRoomAssignments)
    .where(
      and(
        scope,
        eq(tourHotelRoomAssignments.agencyId, agencyId),
        eq(tourHotelRoomAssignments.tourId, tourId),
        eq(tourHotelRoomAssignments.isStaff, true),
      ),
    );
}

/** Camas ocupadas dentro de `scope`: pasajeros vigentes y lugares de staff. */
async function fetchSlots(
  executor: DbExecutor,
  tourId: string,
  agencyId: string,
  scope: SQL,
): Promise<SlotRow[]> {
  const [passengerSlots, staffSlots] = await Promise.all([
    fetchActiveSlots(executor, tourId, agencyId, scope),
    fetchStaffSlots(executor, tourId, agencyId, scope),
  ]);
  return [...passengerSlots, ...staffSlots];
}

const countPassengers = (slots: readonly SlotRow[]): number =>
  new Set(slots.flatMap((slot) => (slot.bookingPassengerId ? [slot.bookingPassengerId] : []))).size;
const countStaff = (slots: readonly SlotRow[]): number =>
  slots.filter((slot) => slot.isStaff).length;

/** Ids de `candidateIds` que son pasajeros vigentes del tour. */
async function fetchActivePassengerIds(
  tx: DbTransaction,
  tourId: string,
  agencyId: string,
  candidateIds: readonly string[],
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: bookingPassengers.id })
    .from(bookingPassengers)
    .innerJoin(bookings, eq(bookings.id, bookingPassengers.bookingId))
    .where(
      and(inArray(bookingPassengers.id, [...candidateIds]), activePassengerWhere(tourId, agencyId)),
    );
  return new Set(rows.map((row) => row.id));
}

/**
 * Bloquea la fila del tour (FOR UPDATE): serializa toda mutación del hospedaje del tour. Tour ajeno
 * → 404; FINALIZADO o CANCELADO → 409 (Modo Auditoría).
 */
async function lockLodgingTour(tx: DbTransaction, tourId: string, agencyId: string) {
  const [tour] = await tx
    .select({
      id: tours.id,
      departureDateTime: tours.departureDateTime,
      returnDate: tours.returnDate,
      cancelledAt: tours.cancelledAt,
      staffCapacity: tours.staffCapacity,
    })
    .from(tours)
    .where(and(eq(tours.id, tourId), eq(tours.agencyId, agencyId), isNull(tours.deletedAt)))
    .for("update");
  if (!tour) throw new NotFoundError(TOUR_NOT_FOUND);
  assertTourNotInAuditMode(tour);
  return tour;
}

/** Habitación del tour y de la agencia; si no, 404. */
async function findTourRoom(
  tx: DbTransaction,
  tourId: string,
  roomId: string,
  agencyId: string,
): Promise<RoomRow> {
  const [room] = await tx
    .select(ROOM_COLUMNS)
    .from(tourHotelRooms)
    .where(
      and(
        eq(tourHotelRooms.id, roomId),
        eq(tourHotelRooms.tourId, tourId),
        eq(tourHotelRooms.agencyId, agencyId),
      ),
    );
  if (!room) throw new NotFoundError(ROOM_NOT_FOUND);
  return room;
}

async function loadRoomView(
  tx: DbTransaction,
  room: RoomRow,
  tourId: string,
  agencyId: string,
): Promise<LodgingRoom> {
  const slots = await fetchSlots(
    tx,
    tourId,
    agencyId,
    eq(tourHotelRoomAssignments.roomId, room.id),
  );
  return toRoomView(room, slots);
}

/** Nombre del hotel para la bitácora de borrados (nulo si ya no existe). */
async function findHotelName(
  tx: DbTransaction,
  hotelId: string,
  agencyId: string,
): Promise<string | null> {
  const [hotel] = await tx
    .select({ name: tourHotels.name })
    .from(tourHotels)
    .where(and(eq(tourHotels.id, hotelId), eq(tourHotels.agencyId, agencyId)));
  return hotel?.name ?? null;
}

/**
 * Registra un borrado físico del hospedaje en la bitácora de solo inserción (OBS-047), dentro de la
 * misma transacción que el borrado: si este se revierte, el registro también.
 */
async function insertDeletionLog(
  tx: DbTransaction,
  log: {
    agencyId: string;
    tourId: string;
    hotelId: string;
    roomId: string | null;
    action: LodgingDeletionAction;
    summary: Record<string, unknown>;
    userId: string;
  },
): Promise<void> {
  await tx.insert(lodgingDeletionLogs).values({
    agencyId: log.agencyId,
    tourId: log.tourId,
    hotelId: log.hotelId,
    roomId: log.roomId,
    action: log.action,
    summary: log.summary,
    deletedByUserId: log.userId,
  });
}

/**
 * Hospedaje del tour (regla 27): hoteles, habitaciones por camas y rooming list (qué pasajero
 * ocupa cada cama).
 */
export class LodgingService {
  /**
   * Libera las camas de los pasajeros que salen del tour (baja de acompañante, cancelación de la
   * reserva o del tour; OBS-046). Se ejecuta dentro de la transacción del flujo que los saca. No se
   * usa en la transferencia: el lugar conserva su cama (RB-RES-007). Devuelve cuántas camas liberó.
   */
  static async releaseAssignmentsForPassengers(
    tx: DbTransaction,
    agencyId: string,
    passengerIds: readonly string[],
  ): Promise<number> {
    if (passengerIds.length === 0) return 0;
    const released = await tx
      .delete(tourHotelRoomAssignments)
      .where(
        and(
          eq(tourHotelRoomAssignments.agencyId, agencyId),
          inArray(tourHotelRoomAssignments.bookingPassengerId, [...passengerIds]),
        ),
      )
      .returning({ id: tourHotelRoomAssignments.id });
    return released.length;
  }

  /**
   * Hoteles del tour (por fecha de alta) con sus habitaciones (por posición) y camas vigentes,
   * pasajeros vigentes del tour y totales. Consultas acotadas, sin N+1.
   */
  static async getTourLodging(tourId: string, agencyId: string) {
    const [tour] = await db
      .select({ id: tours.id, staffCapacity: tours.staffCapacity })
      .from(tours)
      .where(and(eq(tours.id, tourId), eq(tours.agencyId, agencyId), isNull(tours.deletedAt)));
    if (!tour) throw new NotFoundError(TOUR_NOT_FOUND);

    const [hotelRows, roomRows, passengers, slots] = await Promise.all([
      db
        .select(HOTEL_COLUMNS)
        .from(tourHotels)
        .where(and(eq(tourHotels.tourId, tourId), eq(tourHotels.agencyId, agencyId)))
        .orderBy(asc(tourHotels.createdAt), asc(tourHotels.id)),
      db
        .select(ROOM_COLUMNS)
        .from(tourHotelRooms)
        .where(and(eq(tourHotelRooms.tourId, tourId), eq(tourHotelRooms.agencyId, agencyId))),
      LodgingService.listActivePassengers(tourId, agencyId),
      fetchSlots(db, tourId, agencyId, eq(tourHotelRoomAssignments.tourId, tourId)),
    ]);

    const rooms = sortByPosition(roomRows);
    const hotels: LodgingHotel[] = hotelRows.map((hotel) => ({
      ...hotel,
      rooms: rooms
        .filter((room) => room.hotelId === hotel.id)
        .map((room) => toRoomView(room, slots)),
    }));
    const allRooms = hotels.flatMap((hotel) => hotel.rooms);

    return {
      staffCapacity: tour.staffCapacity,
      hotels,
      passengers,
      totalRooms: allRooms.length,
      totalCapacity: sumCapacity(allRooms),
    };
  }

  /**
   * Pasajeros vigentes del tour para la rooming list: solo nombre, asiento, titular y grupo (nombre
   * del titular actual). Nunca teléfonos, correos ni montos. Orden: por reserva y titular primero.
   */
  static async listActivePassengers(tourId: string, agencyId: string): Promise<LodgingPassenger[]> {
    return db
      .select({
        bookingPassengerId: bookingPassengers.id,
        bookingId: bookingPassengers.bookingId,
        fullName: travelers.fullName,
        seatLabel: bookingPassengers.seatLabel,
        isTitular: bookingPassengers.isTitular,
        groupLabel: groupTitular.fullName,
      })
      .from(bookingPassengers)
      .innerJoin(bookings, eq(bookings.id, bookingPassengers.bookingId))
      .innerJoin(travelers, eq(travelers.id, bookingPassengers.travelerId))
      .innerJoin(groupTitular, eq(groupTitular.id, bookings.travelerId))
      .where(activePassengerWhere(tourId, agencyId))
      .orderBy(
        asc(bookings.createdAt),
        asc(bookings.id),
        desc(bookingPassengers.isTitular),
        asc(bookingPassengers.createdAt),
        asc(bookingPassengers.id),
      );
  }

  /**
   * Crea en lote las habitaciones de un hotel del tour. Si ya existe un hotel con el mismo nombre
   * (sin mayúsculas ni espacios a los lados) se le agregan; si no, se crea. Nacen sin número,
   * CONSULTED y con `position` continuando desde la mayor del hotel. Tour bloqueado (FOR UPDATE).
   */
  static async createRooms(
    tourId: string,
    body: CreateLodgingRoomsBody,
    agencyId: string,
    userId: string,
  ) {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);

      // Pocos hoteles por tour: se comparan los nombres en memoria con la misma normalización.
      const tourHotelRows = await tx
        .select(HOTEL_COLUMNS)
        .from(tourHotels)
        .where(and(eq(tourHotels.tourId, tourId), eq(tourHotels.agencyId, agencyId)));

      const wantedName = normalizeHotelName(body.hotelName);
      const existingHotel = tourHotelRows.find(
        (hotel) => normalizeHotelName(hotel.name) === wantedName,
      );
      const now = new Date().toISOString();
      const details = pickHotelDetails(body);

      let hotel: HotelRow | undefined;
      let existingRooms: RoomRow[] = [];
      let existingSlots: SlotRow[] = [];
      if (existingHotel) {
        existingRooms = await tx
          .select(ROOM_COLUMNS)
          .from(tourHotelRooms)
          .where(
            and(
              eq(tourHotelRooms.hotelId, existingHotel.id),
              eq(tourHotelRooms.agencyId, agencyId),
            ),
          );
        existingSlots = await fetchSlots(
          tx,
          tourId,
          agencyId,
          eq(tourHotelRoomAssignments.hotelId, existingHotel.id),
        );
        await tx
          .update(tourHotels)
          .set({ ...details, updatedAt: now })
          .where(and(eq(tourHotels.id, existingHotel.id), eq(tourHotels.agencyId, agencyId)));
        hotel = { ...existingHotel, ...details };
      } else {
        [hotel] = await tx
          .insert(tourHotels)
          .values({
            agencyId,
            tourId,
            name: body.hotelName,
            phone: details.phone ?? null,
            checkInNotes: details.checkInNotes ?? null,
            stayNotes: details.stayNotes ?? null,
            createdByUserId: userId,
            updatedAt: now,
          })
          .returning(HOTEL_COLUMNS);
      }
      if (!hotel) throw new Error("No se pudo registrar el hotel");
      const hotelId = hotel.id;

      const lastPosition = existingRooms.reduce((max, room) => Math.max(max, room.position), 0);
      const planned = planRoomBatch(body.rooms, lastPosition + 1);
      const createdRooms = await tx
        .insert(tourHotelRooms)
        .values(
          planned.map((room) => ({
            ...room,
            agencyId,
            tourId,
            hotelId,
            roomNumber: null,
            status: LODGING_ROOM_STATUS.CONSULTED,
            updatedAt: now,
          })),
        )
        .returning(ROOM_COLUMNS);

      return {
        hotel: {
          ...hotel,
          rooms: sortByPosition([...existingRooms, ...createdRooms]).map((room) =>
            toRoomView(room, existingSlots),
          ),
        },
        createdRooms: createdRooms.length,
        createdCapacity: sumCapacity(createdRooms),
      };
    });
  }

  /**
   * Edita el hotel (parcial): nombre y datos opcionales (`null` los limpia). Un nombre que ya usa
   * otro hotel del tour (misma normalización que el alta) → 409. Hotel ajeno → 404.
   */
  static async updateHotel(
    tourId: string,
    hotelId: string,
    body: UpdateLodgingHotelBody,
    agencyId: string,
  ): Promise<LodgingHotel> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const tourHotelRows = await tx
        .select(HOTEL_COLUMNS)
        .from(tourHotels)
        .where(and(eq(tourHotels.tourId, tourId), eq(tourHotels.agencyId, agencyId)));
      const hotel = tourHotelRows.find((row) => row.id === hotelId);
      if (!hotel) throw new NotFoundError(HOTEL_NOT_FOUND);

      if (body.name !== undefined) {
        const wantedName = normalizeHotelName(body.name);
        const duplicate = tourHotelRows.some(
          (row) => row.id !== hotel.id && normalizeHotelName(row.name) === wantedName,
        );
        if (duplicate) throw new ConflictError(HOTEL_NAME_IN_USE);
      }

      const changes = {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...pickHotelDetails(body),
      };
      await tx
        .update(tourHotels)
        .set({ ...changes, updatedAt: new Date().toISOString() })
        .where(and(eq(tourHotels.id, hotel.id), eq(tourHotels.agencyId, agencyId)));

      const [roomRows, slots] = await Promise.all([
        tx
          .select(ROOM_COLUMNS)
          .from(tourHotelRooms)
          .where(and(eq(tourHotelRooms.hotelId, hotel.id), eq(tourHotelRooms.agencyId, agencyId))),
        fetchSlots(tx, tourId, agencyId, eq(tourHotelRoomAssignments.hotelId, hotel.id)),
      ]);
      return {
        ...hotel,
        ...changes,
        rooms: sortByPosition(roomRows).map((room) => toRoomView(room, slots)),
      };
    });
  }

  /**
   * Elimina el hotel (borrado físico; habitaciones y camas asignadas caen por cascade). Las reservas
   * y los pasajeros no se tocan: vuelven a "sin habitación". `releasedPassengersCount` = pasajeros
   * vigentes que tenían cama en el hotel.
   */
  static async deleteHotel(
    tourId: string,
    hotelId: string,
    agencyId: string,
    userId: string,
  ): Promise<{
    deletedHotelId: string;
    deletedRoomsCount: number;
    releasedPassengersCount: number;
  }> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const [hotel] = await tx
        .select({ id: tourHotels.id, name: tourHotels.name })
        .from(tourHotels)
        .where(
          and(
            eq(tourHotels.id, hotelId),
            eq(tourHotels.tourId, tourId),
            eq(tourHotels.agencyId, agencyId),
          ),
        );
      if (!hotel) throw new NotFoundError(HOTEL_NOT_FOUND);

      const [rooms, activeSlots] = await Promise.all([
        tx
          .select({ id: tourHotelRooms.id })
          .from(tourHotelRooms)
          .where(and(eq(tourHotelRooms.hotelId, hotel.id), eq(tourHotelRooms.agencyId, agencyId))),
        fetchSlots(tx, tourId, agencyId, eq(tourHotelRoomAssignments.hotelId, hotel.id)),
      ]);

      await tx
        .delete(tourHotels)
        .where(and(eq(tourHotels.id, hotel.id), eq(tourHotels.agencyId, agencyId)));

      const releasedPassengersCount = countPassengers(activeSlots);
      const releasedStaffSlots = countStaff(activeSlots);
      await insertDeletionLog(tx, {
        agencyId,
        tourId,
        hotelId: hotel.id,
        roomId: null,
        action: "DELETE_HOTEL",
        summary: {
          hotelName: hotel.name,
          deletedRoomsCount: rooms.length,
          releasedPassengersCount,
          releasedStaffSlots,
        },
        userId,
      });

      return { deletedHotelId: hotel.id, deletedRoomsCount: rooms.length, releasedPassengersCount };
    });
  }

  /**
   * Cambia el número de cuarto (null = quitarlo) o el estado de una habitación. Número repetido en
   * el mismo hotel → 409 (la ruta también traduce el 23505 del índice único).
   */
  static async updateRoom(
    tourId: string,
    roomId: string,
    body: UpdateLodgingRoomBody,
    agencyId: string,
  ): Promise<LodgingRoom> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const room = await findTourRoom(tx, tourId, roomId, agencyId);

      const changes: { roomNumber?: string | null; status?: LodgingRoomStatus } = {};
      if (body.roomNumber !== undefined) changes.roomNumber = body.roomNumber;
      if (body.status !== undefined) changes.status = body.status;

      if (changes.roomNumber) {
        const [duplicate] = await tx
          .select({ id: tourHotelRooms.id })
          .from(tourHotelRooms)
          .where(
            and(
              eq(tourHotelRooms.hotelId, room.hotelId),
              eq(tourHotelRooms.agencyId, agencyId),
              eq(tourHotelRooms.roomNumber, changes.roomNumber),
              ne(tourHotelRooms.id, room.id),
            ),
          );
        if (duplicate) throw new ConflictError(ROOM_NUMBER_IN_USE);
      }

      await tx
        .update(tourHotelRooms)
        .set({ ...changes, updatedAt: new Date().toISOString() })
        .where(and(eq(tourHotelRooms.id, room.id), eq(tourHotelRooms.agencyId, agencyId)));

      return loadRoomView(tx, { ...room, ...changes }, tourId, agencyId);
    });
  }

  /**
   * Asigna uno o varios lugares de una habitación (todo o nada): pasajeros (`bookingPassengerId`) o
   * lugares de staff (`isStaff: true`, sin nombre). Cama fuera de la capacidad → 400; pasajero no
   * vigente del tour → 404; cama ocupada (pasajero vigente o staff) o pasajero vigente con cama en
   * el mismo hotel → 409. Staff: el tour debe tener `staffCapacity` > 0 y los lugares de staff del
   * hotel (ya asignados + nuevos) no pueden superarla (409). Las asignaciones NO vigentes que
   * estorben (misma cama o mismo pasajero en el hotel) se borran antes de insertar.
   */
  static async assignSlots(
    tourId: string,
    roomId: string,
    body: AssignLodgingSlotsBody,
    agencyId: string,
    userId: string,
  ): Promise<LodgingRoom> {
    return db.transaction(async (tx) => {
      const tour = await lockLodgingTour(tx, tourId, agencyId);
      const room = await findTourRoom(tx, tourId, roomId, agencyId);

      const outOfRange = body.assignments.find((item) => item.slotIndex > room.capacity);
      if (outOfRange) {
        throw new BusinessRuleError(
          `La cama ${outOfRange.slotIndex} no existe: la habitación es para ${room.capacity} personas`,
        );
      }

      const requestedSlots = new Set(body.assignments.map((item) => item.slotIndex));
      const requestedPassengers = new Set(
        body.assignments.flatMap((item) =>
          "bookingPassengerId" in item ? [item.bookingPassengerId] : [],
        ),
      );
      const requestedStaff = body.assignments.length - requestedPassengers.size;

      if (requestedStaff > 0 && tour.staffCapacity <= 0) {
        throw new ConflictError(STAFF_NOT_AVAILABLE);
      }

      // Asignaciones del hotel que chocan con el envío (misma cama o mismo pasajero) y lugares de
      // staff que ya tiene el hotel.
      const hotelAssignments = await tx
        .select({
          id: tourHotelRoomAssignments.id,
          roomId: tourHotelRoomAssignments.roomId,
          slotIndex: tourHotelRoomAssignments.slotIndex,
          bookingPassengerId: tourHotelRoomAssignments.bookingPassengerId,
          isStaff: tourHotelRoomAssignments.isStaff,
        })
        .from(tourHotelRoomAssignments)
        .where(
          and(
            eq(tourHotelRoomAssignments.hotelId, room.hotelId),
            eq(tourHotelRoomAssignments.agencyId, agencyId),
          ),
        );

      if (requestedStaff > 0) {
        const hotelStaff = hotelAssignments.filter((row) => row.isStaff).length;
        if (hotelStaff + requestedStaff > tour.staffCapacity) {
          const free = Math.max(tour.staffCapacity - hotelStaff, 0);
          throw new ConflictError(
            `Este hotel ya tiene ${hotelStaff} de ${tour.staffCapacity} lugares de staff del tour: solo puedes asignar ${free} más`,
          );
        }
      }

      const blockers = hotelAssignments.filter(
        (row) =>
          (row.roomId === room.id && requestedSlots.has(row.slotIndex)) ||
          (row.bookingPassengerId !== null && requestedPassengers.has(row.bookingPassengerId)),
      );
      const blockerPassengerIds = blockers.flatMap((row) =>
        row.bookingPassengerId ? [row.bookingPassengerId] : [],
      );

      const active = await fetchActivePassengerIds(tx, tourId, agencyId, [
        ...new Set([...requestedPassengers, ...blockerPassengerIds]),
      ]);
      if ([...requestedPassengers].some((id) => !active.has(id))) {
        throw new NotFoundError(PASSENGER_NOT_FOUND);
      }

      // Un lugar de staff siempre es vigente; el de un pasajero, solo si sigue vigente.
      const activeBlockers = blockers.filter(
        (row) => row.isStaff || (row.bookingPassengerId && active.has(row.bookingPassengerId)),
      );
      const slotTaken = activeBlockers.some(
        (row) => row.roomId === room.id && requestedSlots.has(row.slotIndex),
      );
      if (slotTaken) throw new ConflictError(SLOT_TAKEN);
      if (activeBlockers.length > 0) throw new ConflictError(PASSENGER_ALREADY_HOUSED);

      // Solo quedan asignaciones NO vigentes que estorban: se reemplazan.
      const staleIds = blockers.map((row) => row.id);
      if (staleIds.length > 0) {
        await tx
          .delete(tourHotelRoomAssignments)
          .where(
            and(
              inArray(tourHotelRoomAssignments.id, staleIds),
              eq(tourHotelRoomAssignments.agencyId, agencyId),
            ),
          );
      }

      await tx.insert(tourHotelRoomAssignments).values(
        body.assignments.map((item) => ({
          agencyId,
          tourId,
          hotelId: room.hotelId,
          roomId: room.id,
          slotIndex: item.slotIndex,
          bookingPassengerId: "bookingPassengerId" in item ? item.bookingPassengerId : null,
          isStaff: !("bookingPassengerId" in item),
          assignedByUserId: userId,
        })),
      );

      return loadRoomView(tx, room, tourId, agencyId);
    });
  }

  /**
   * Libera lugares de staff del tour (`releaseStaffLodgingSlots` de `PATCH /tours/:id`), dentro de
   * la transacción de `updateTour` (tour ya bloqueado). Cada `{ roomId, slotIndex }` debe ser un
   * lugar de staff de este tour y agencia; si no (cama de un pasajero, vacía, de otro tour o
   * agencia) → 404 sin borrar nada.
   */
  static async releaseStaffSlots(
    tx: DbTransaction,
    tourId: string,
    agencyId: string,
    slots: readonly { roomId: string; slotIndex: number }[],
  ): Promise<void> {
    if (slots.length === 0) return;
    const staffRows = await tx
      .select({
        id: tourHotelRoomAssignments.id,
        roomId: tourHotelRoomAssignments.roomId,
        slotIndex: tourHotelRoomAssignments.slotIndex,
      })
      .from(tourHotelRoomAssignments)
      .where(
        and(
          eq(tourHotelRoomAssignments.tourId, tourId),
          eq(tourHotelRoomAssignments.agencyId, agencyId),
          eq(tourHotelRoomAssignments.isStaff, true),
        ),
      );
    const ids: string[] = [];
    for (const slot of slots) {
      const row = staffRows.find(
        (item) => item.roomId === slot.roomId && item.slotIndex === slot.slotIndex,
      );
      if (!row) throw new NotFoundError(STAFF_SLOT_NOT_FOUND);
      ids.push(row.id);
    }
    await tx
      .delete(tourHotelRoomAssignments)
      .where(
        and(
          inArray(tourHotelRoomAssignments.id, ids),
          eq(tourHotelRoomAssignments.agencyId, agencyId),
        ),
      );
  }

  /**
   * Hoteles del tour cuyo staff con cama supera `staffCapacity`, con las camas de staff legibles
   * (habitación por orden de alta y cama por lugar). Sin staff asignado no consulta más.
   */
  static async getStaffExcessByHotel(
    tx: DbExecutor,
    tourId: string,
    agencyId: string,
    staffCapacity: number,
  ): Promise<StaffHotelExcess[]> {
    const staffRows = await tx
      .select({
        hotelId: tourHotelRoomAssignments.hotelId,
        roomId: tourHotelRoomAssignments.roomId,
        slotIndex: tourHotelRoomAssignments.slotIndex,
      })
      .from(tourHotelRoomAssignments)
      .where(
        and(
          eq(tourHotelRoomAssignments.tourId, tourId),
          eq(tourHotelRoomAssignments.agencyId, agencyId),
          eq(tourHotelRoomAssignments.isStaff, true),
        ),
      );
    const overloaded = new Set<string>();
    const countByHotel = new Map<string, number>();
    for (const row of staffRows) {
      const count = (countByHotel.get(row.hotelId) ?? 0) + 1;
      countByHotel.set(row.hotelId, count);
      if (count > staffCapacity) overloaded.add(row.hotelId);
    }
    if (overloaded.size === 0) return [];

    const [roomRows, hotelRows] = await Promise.all([
      tx
        .select({
          id: tourHotelRooms.id,
          position: tourHotelRooms.position,
          roomNumber: tourHotelRooms.roomNumber,
          matrimonialBeds: tourHotelRooms.matrimonialBeds,
          singleBeds: tourHotelRooms.singleBeds,
        })
        .from(tourHotelRooms)
        .where(and(eq(tourHotelRooms.tourId, tourId), eq(tourHotelRooms.agencyId, agencyId))),
      tx
        .select({
          id: tourHotels.id,
          name: tourHotels.name,
          createdAt: tourHotels.createdAt,
        })
        .from(tourHotels)
        .where(and(eq(tourHotels.tourId, tourId), eq(tourHotels.agencyId, agencyId))),
    ]);
    const roomById = new Map(roomRows.map((room) => [room.id, room]));

    return [...hotelRows]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .filter((hotel) => overloaded.has(hotel.id))
      .map((hotel) => {
        const beds = staffRows
          .filter((row) => row.hotelId === hotel.id)
          .flatMap((row) => {
            const room = roomById.get(row.roomId);
            return room ? [{ row, room }] : [];
          })
          .sort(
            (a, b) =>
              a.room.position - b.room.position ||
              a.room.id.localeCompare(b.room.id) ||
              a.row.slotIndex - b.row.slotIndex,
          )
          .map(({ row, room }) => ({
            roomId: room.id,
            slotIndex: row.slotIndex,
            roomLabel: room.roomNumber ? `Hab. ${room.roomNumber}` : `Habitación ${room.position}`,
            bedLabel: getSlotLabel(room, row.slotIndex),
          }));
        const assignedCount = countByHotel.get(hotel.id) ?? 0;
        return {
          hotelId: hotel.id,
          hotelName: hotel.name,
          assignedCount,
          requiredCount: assignedCount - staffCapacity,
          beds,
        };
      });
  }

  /** Libera una cama (pasajero o staff; el pasajero vuelve a "sin habitación"). Sin asignación → 404. */
  static async unassignSlot(
    tourId: string,
    roomId: string,
    slotIndex: number,
    agencyId: string,
  ): Promise<LodgingRoom> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const room = await findTourRoom(tx, tourId, roomId, agencyId);

      const deleted = await tx
        .delete(tourHotelRoomAssignments)
        .where(
          and(
            eq(tourHotelRoomAssignments.roomId, room.id),
            eq(tourHotelRoomAssignments.slotIndex, slotIndex),
            eq(tourHotelRoomAssignments.agencyId, agencyId),
          ),
        )
        .returning({ id: tourHotelRoomAssignments.id });
      if (deleted.length === 0) throw new NotFoundError(SLOT_EMPTY);

      return loadRoomView(tx, room, tourId, agencyId);
    });
  }

  /**
   * Elimina una habitación (borrado físico; sus camas asignadas se borran por cascade). Los pasajeros
   * vuelven a "sin habitación". El hotel se conserva aunque quede vacío y las demás habitaciones no
   * se renumeran (la `position` puede quedar con huecos). `releasedPassengers` = asignaciones
   * vigentes que tenía.
   */
  static async deleteRoom(
    tourId: string,
    roomId: string,
    agencyId: string,
    userId: string,
  ): Promise<{ deletedRoomId: string; releasedPassengers: number }> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const room = await findTourRoom(tx, tourId, roomId, agencyId);
      const activeSlots = await fetchSlots(
        tx,
        tourId,
        agencyId,
        eq(tourHotelRoomAssignments.roomId, room.id),
      );
      const releasedPassengers = countPassengers(activeSlots);

      await tx
        .delete(tourHotelRooms)
        .where(and(eq(tourHotelRooms.id, room.id), eq(tourHotelRooms.agencyId, agencyId)));

      await insertDeletionLog(tx, {
        agencyId,
        tourId,
        hotelId: room.hotelId,
        roomId: room.id,
        action: "DELETE_ROOM",
        summary: {
          hotelName: await findHotelName(tx, room.hotelId, agencyId),
          roomNumber: room.roomNumber,
          roomPosition: room.position,
          matrimonialBeds: room.matrimonialBeds,
          singleBeds: room.singleBeds,
          capacity: room.capacity,
          releasedPassengers,
          releasedStaffSlots: countStaff(activeSlots),
        },
        userId,
      });

      return { deletedRoomId: room.id, releasedPassengers };
    });
  }

  /**
   * Elimina la cama COMPLETA que contiene el lugar `slotIndex` (`getBedOfSlot`): una matrimonial
   * quita 2 lugares y una individual 1. Borra las asignaciones (vigentes o no) de esos lugares,
   * recorre los lugares siguientes hacia abajo conservando a sus pasajeros y ajusta camas y capacidad.
   * Lugar fuera de la capacidad → 404; habitación que se
   * quedaría sin camas → 409 (se elimina la habitación completa).
   */
  static async deleteBed(
    tourId: string,
    roomId: string,
    slotIndex: number,
    agencyId: string,
    userId: string,
  ): Promise<{ room: LodgingRoom; releasedPassenger: boolean; releasedPassengers: number }> {
    return db.transaction(async (tx) => {
      await lockLodgingTour(tx, tourId, agencyId);
      const room = await findTourRoom(tx, tourId, roomId, agencyId);
      const bed = getBedOfSlot(room, slotIndex);
      if (!bed) throw new NotFoundError(BED_NOT_FOUND);
      const beds = withoutBed(room, bed.kind);
      if (beds.matrimonialBeds + beds.singleBeds === 0) throw new ConflictError(LAST_BED);

      const bedSlots = new Set(bed.slots);
      const activeSlots = await fetchSlots(
        tx,
        tourId,
        agencyId,
        eq(tourHotelRoomAssignments.roomId, room.id),
      );
      const bedOccupants = activeSlots.filter((slot) => bedSlots.has(slot.slotIndex));
      const releasedPassengers = countPassengers(bedOccupants);
      const releasedStaffSlots = countStaff(bedOccupants);

      const roomScope = and(
        eq(tourHotelRoomAssignments.roomId, room.id),
        eq(tourHotelRoomAssignments.agencyId, agencyId),
      );
      await tx
        .delete(tourHotelRoomAssignments)
        .where(and(roomScope, inArray(tourHotelRoomAssignments.slotIndex, bed.slots)));

      // Recorre los lugares siguientes de uno en uno y en orden ascendente: cada fila baja a un lugar
      // que ya quedó libre, así nunca choca con el índice único (roomId, slotIndex).
      const lastBedSlot = Math.max(...bed.slots);
      const shift = bed.slots.length;
      const roomAssignments = await tx
        .select({ id: tourHotelRoomAssignments.id, slotIndex: tourHotelRoomAssignments.slotIndex })
        .from(tourHotelRoomAssignments)
        .where(roomScope);
      const toShift = roomAssignments
        .filter((row) => row.slotIndex > lastBedSlot)
        .sort((a, b) => a.slotIndex - b.slotIndex);
      for (const row of toShift) {
        await tx
          .update(tourHotelRoomAssignments)
          .set({ slotIndex: row.slotIndex - shift })
          .where(
            and(
              eq(tourHotelRoomAssignments.id, row.id),
              eq(tourHotelRoomAssignments.agencyId, agencyId),
            ),
          );
      }

      const changes = {
        ...beds,
        capacity: getRoomCapacity(beds),
      };
      await tx
        .update(tourHotelRooms)
        .set({ ...changes, updatedAt: new Date().toISOString() })
        .where(and(eq(tourHotelRooms.id, room.id), eq(tourHotelRooms.agencyId, agencyId)));

      await insertDeletionLog(tx, {
        agencyId,
        tourId,
        hotelId: room.hotelId,
        roomId: room.id,
        action: "DELETE_BED",
        summary: {
          hotelName: await findHotelName(tx, room.hotelId, agencyId),
          roomNumber: room.roomNumber,
          roomPosition: room.position,
          bedKind: bed.kind,
          bedSlots: bed.slots,
          releasedPassengers,
          releasedStaffSlots,
        },
        userId,
      });

      return {
        room: await loadRoomView(tx, { ...room, ...changes }, tourId, agencyId),
        releasedPassenger: releasedPassengers > 0,
        releasedPassengers,
      };
    });
  }
}
