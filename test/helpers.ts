import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { mock } from "node:test";
import { buildApp } from "../src/app.js";
import { ObjectStorage } from "../src/shared/storage/uploads.js";
import {
  HOLDER_TOKEN_HEADER,
  createHolderAccessToken,
} from "../src/shared/security/holder-access-token.js";
import {
  STAFF_TOKEN_HEADER,
  createStaffAccessToken,
} from "../src/shared/security/staff-access-token.js";

export const AGENCY_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const AGENCY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const USER_A = "11111111-1111-4111-8111-111111111111";
export const USER_B = "22222222-2222-4222-8222-222222222222";

export type TestApp = Awaited<ReturnType<typeof buildApp>>;

/**
 * App de pruebas. Las pruebas no tocan Neon: la verificación de sesión activa (B1) se sustituye por
 * `isSessionActive` (por defecto, todos los usuarios activos).
 */
export async function createTestApp(
  options: {
    isSessionActive?: (
      userId: string,
      agencyId: string,
      sessionVersion: number,
    ) => Promise<boolean>;
    isAgencyReadOnly?: (agencyId: string) => Promise<boolean>;
  } = {},
): Promise<TestApp> {
  const app = await buildApp({
    isSessionActive: options.isSessionActive ?? (async () => true),
    // Por defecto la agencia opera normal (sin Modo Solo Lectura por suscripción).
    isAgencyReadOnly: options.isAgencyReadOnly ?? (async () => false),
  });
  await app.ready();
  return app;
}

/** Cookie de sesión válida para un operador de la agencia indicada. */
export function sessionCookie(app: TestApp, agencyId: string, userId: string, sessionVersion = 1) {
  return {
    token: app.jwt.sign({ id: userId, agencyId, role: "ADMIN" as const, sessionVersion }),
  };
}

/** Header `X-Holder-Token` válido (titular verificado) para el magic token indicado. */
export function holderHeaders(magicToken: string, bookingId = "booking-de-prueba") {
  return {
    [HOLDER_TOKEN_HEADER]: createHolderAccessToken(bookingId, magicToken).holderAccessToken,
  };
}

/** Header `X-Staff-Token` válido (PIN verificado) para el enlace de staff y su PIN vigente. */
export function staffHeaders(token: string, pin: string) {
  return { [STAFF_TOKEN_HEADER]: createStaffAccessToken(token, pin).staffAccessToken };
}

const dialect = new PgDialect();

const toCamel = (column: string) => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * Simula cómo Postgres evaluaría un `where` de Drizzle formado por condiciones `eq(col, valor)`
 * `isNull(col)`, `isNotNull(col)` e `inArray(col, [...])` unidas con `and(...)`, contra una fila con claves camelCase (como Drizzle).
 * Si el WHERE usa cualquier otro operador lanza un error, para no dar falsos positivos.
 */
export function rowMatches(where: SQL | undefined, row: Record<string, unknown>): boolean {
  if (!where) return true;
  const { sql, params } = dialect.sqlToQuery(where);
  const condition =
    /"\w+"\."(\w+)" (?:= \$(\d+)|(is not null)|is null|in \(((?:\$\d+(?:, )?)+)\))/g;

  const leftover = sql
    .replace(condition, "")
    .replace(/[()]|\band\b/g, "")
    .trim();
  if (leftover) throw new Error(`rowMatches no soporta este WHERE: ${sql}`);

  return [...sql.matchAll(condition)].every(([, column, paramIndex, notNull, inList]) => {
    const value = row[toCamel(column!)];
    if (notNull) return value != null;
    if (inList) {
      const options = [...inList.matchAll(/\$(\d+)/g)].map(([, n]) => params[Number(n) - 1]);
      return options.includes(value);
    }
    return paramIndex ? value === params[Number(paramIndex) - 1] : value == null;
  });
}

/**
 * Doble de un query builder de Drizzle (select/update/delete/insert): cualquier método encadenado
 * devuelve el mismo objeto y al hacer `await` resuelve `result`.
 */
export function chain(result: unknown): unknown {
  const proxy: unknown = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "then"
          ? (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(result).then(resolve, reject)
          : () => proxy,
    },
  );
  return proxy;
}

/** Celda de asiento de pasajero del croquis (único formato de asiento válido). */
export const seatCell = (label: string | number) => ({
  type: "SEAT" as const,
  label: String(label),
  kind: "PASSENGER" as const,
});

/** Convierte etiquetas sueltas ("01", null, "AISLE") en celdas de croquis válidas. */
export const toLayout = (rows: (string | null | object)[][]) =>
  rows.map((row) =>
    row.map((cell) => (typeof cell === "string" && cell !== "AISLE" ? seatCell(cell) : cell)),
  );

/** Dominio público de R2 que usan las pruebas de archivos (ninguna prueba toca la red). */
export const R2_TEST_PUBLIC_BASE_URL = "https://files.test.tripagent.mx";

/**
 * Configura Cloudflare R2 con valores de prueba (solo para este proceso: cada archivo de prueba
 * corre en el suyo) y sustituye `ObjectStorage` para registrar las subidas y borrados sin red.
 * Restaurar con `mock.restoreAll()`.
 */
export function mockObjectStorage(options: { failPut?: boolean } = {}) {
  Object.assign(process.env, {
    R2_ACCOUNT_ID: "cuenta-de-prueba",
    R2_ACCESS_KEY_ID: "llave-de-prueba",
    R2_SECRET_ACCESS_KEY: "secreto-de-prueba",
    R2_BUCKET_NAME: "tripagent-test",
    R2_PUBLIC_BASE_URL: `${R2_TEST_PUBLIC_BASE_URL}/`,
  });
  const puts: { key: string; body: Buffer; contentType: string }[] = [];
  const deletes: string[] = [];
  mock.method(ObjectStorage, "put", async (key: string, body: Buffer, contentType: string) => {
    if (options.failPut) throw new Error("R2 no disponible");
    puts.push({ key, body, contentType });
  });
  mock.method(ObjectStorage, "delete", async (key: string) => {
    deletes.push(key);
  });
  return { puts, deletes };
}
