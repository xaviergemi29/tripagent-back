import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";

/**
 * Archivos subidos (folletos PDF y logotipos) en Cloudflare R2 (API compatible con S3).
 *
 * - Clave del objeto: `<carpeta>/<archivo>` (`logos/agency-<id>-<ts>.png`,
 *   `brochures/tour-<id>-<ts>.pdf`). El nombre lo genera el servidor, nunca el cliente.
 * - En BD (`agencies.logoPath`, `tours.brochureUrl`) se guarda la **URL pública absoluta**:
 *   `<R2_PUBLIC_BASE_URL>/<clave>`. El front la usa tal cual.
 * - Las rutas relativas anteriores (`/uploads/<carpeta>/<archivo>`, disco local) siguen sirviéndose
 *   en `<origen API>/public/uploads/…` (solo lectura); este módulo ya no las escribe ni las borra.
 *
 * Única implementación de: configuración de R2, lectura del archivo, validación por firma (magic
 * bytes), subida y borrado seguro (solo objetos de la carpeta y con el prefijo del dueño).
 */
export const UPLOAD_FOLDERS = ["brochures", "logos"] as const;
export type UploadFolder = (typeof UPLOAD_FOLDERS)[number];

// ─── Configuración ────────────────────────────────────────────────────────────

export const R2_ENV_VARS = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_PUBLIC_BASE_URL",
] as const;

export class StorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageConfigError";
  }
}

type Env = Record<string, string | undefined>;

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  /** Sin diagonal final (`https://files.tripagent.mx`). */
  publicBaseUrl: string;
};

/** `R2_PUBLIC_BASE_URL` validada (http/https, sin query ni hash) y sin diagonales finales. */
const normalizePublicBaseUrl = (raw: string): string => {
  const value = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new StorageConfigError("R2_PUBLIC_BASE_URL debe ser una URL válida (https://…).");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash) {
    throw new StorageConfigError("R2_PUBLIC_BASE_URL debe ser una URL https:// sin query ni hash.");
  }
  return value;
};

/** Configuración de R2. Lanza `StorageConfigError` si falta alguna variable o la URL es inválida. */
export const resolveR2Config = (env: Env = process.env): R2Config => {
  const missing = R2_ENV_VARS.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new StorageConfigError(`Faltan variables de Cloudflare R2: ${missing.join(", ")}.`);
  }
  const read = (name: (typeof R2_ENV_VARS)[number]) => (env[name] ?? "").trim();
  return {
    accountId: read("R2_ACCOUNT_ID"),
    accessKeyId: read("R2_ACCESS_KEY_ID"),
    secretAccessKey: read("R2_SECRET_ACCESS_KEY"),
    bucketName: read("R2_BUCKET_NAME"),
    publicBaseUrl: normalizePublicBaseUrl(read("R2_PUBLIC_BASE_URL")),
  };
};

/**
 * Validación al arrancar (falla cerrado): en producción, o si se definió cualquier variable R2_*,
 * la configuración debe estar completa. En desarrollo y pruebas sin R2 la API arranca y una subida
 * responde 500 (se valida al usarla).
 */
export const assertStorageConfigAtStartup = (env: Env = process.env): void => {
  const anyDefined = R2_ENV_VARS.some((name) => env[name]?.trim());
  if (env.NODE_ENV === "production" || anyDefined) resolveR2Config(env);
};

let cachedClient: { signature: string; client: S3Client } | null = null;

const getClient = (config: R2Config): S3Client => {
  const signature = `${config.accountId}:${config.accessKeyId}:${config.secretAccessKey}`;
  if (cachedClient?.signature !== signature) {
    cachedClient = {
      signature,
      client: new S3Client({
        region: "auto",
        endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        // Recomendado por Cloudflare: R2 no admite todas las sumas de verificación por defecto del SDK.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      }),
    };
  }
  return cachedClient.client;
};

/**
 * Operaciones crudas contra el bucket. Es el único punto que habla con la red: las pruebas lo
 * sustituyen con `mock.method(ObjectStorage, "put" | "delete", …)`.
 */
export class ObjectStorage {
  static async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const config = resolveR2Config();
    await getClient(config).send(
      new PutObjectCommand({
        Bucket: config.bucketName,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.length,
        // La clave lleva timestamp y nunca se reescribe: se puede cachear sin límite.
        CacheControl: "public, max-age=31536000, immutable",
      }),
    );
  }

  static async delete(key: string): Promise<void> {
    const config = resolveR2Config();
    await getClient(config).send(new DeleteObjectCommand({ Bucket: config.bucketName, Key: key }));
  }
}

// ─── Lectura y validación ─────────────────────────────────────────────────────

/**
 * Lee el stream del archivo multipart a memoria (el límite de multipart lo acota a ≤ 5 MB). Si el
 * archivo excede el límite a mitad del stream, el error `FST_REQ_FILE_TOO_LARGE` se propaga.
 * Nada se envía a R2 hasta validar tamaño y firma.
 */
export async function readUpload(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as unknown as Readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

/**
 * Firmas de archivo aceptadas. El `mimetype` del multipart lo declara el cliente y se puede
 * falsificar; la firma (primeros bytes) confirma que el contenido es realmente PDF / PNG / JPEG.
 */
const FILE_SIGNATURES = {
  pdf: [Buffer.from("%PDF-", "ascii")],
  png: [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  jpg: [Buffer.from([0xff, 0xd8, 0xff])],
} as const;

export type FileKind = keyof typeof FILE_SIGNATURES;

const CONTENT_TYPES: Record<FileKind, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
};

/** ¿El contenido empieza con la firma del tipo esperado? */
export function hasFileSignature(content: Buffer, kind: FileKind): boolean {
  return FILE_SIGNATURES[kind].some(
    (signature) =>
      content.length >= signature.length && content.subarray(0, signature.length).equals(signature),
  );
}

// ─── Subida y borrado ─────────────────────────────────────────────────────────

/** Nombre de archivo seguro: solo letras, dígitos, punto, guion y guion bajo (sin rutas). */
const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Sube un archivo YA validado y devuelve su clave (para limpiar si la base no se actualiza) y la
 * URL pública que se guarda en BD.
 */
export async function storeUpload(
  folder: UploadFolder,
  fileName: string,
  content: Buffer,
  kind: FileKind,
): Promise<{ key: string; publicUrl: string }> {
  if (!SAFE_FILE_NAME.test(fileName)) throw new Error("Nombre de archivo inválido");
  const { publicBaseUrl } = resolveR2Config();
  const key = `${folder}/${fileName}`;
  await ObjectStorage.put(key, content, CONTENT_TYPES[kind]);
  return { key, publicUrl: `${publicBaseUrl}/${key}` };
}

/**
 * Clave del objeto de una URL guardada en BD, solo si es de R2, de la carpeta indicada y su nombre
 * empieza con `requiredPrefix` (p. ej. `tour-<id>-`), para que un valor manipulado nunca borre el
 * archivo de otro tour u otra agencia. Rutas locales anteriores (`/uploads/…`) → `null`.
 */
export function resolveOwnedUploadKey(
  folder: UploadFolder,
  storedUrl: string | null | undefined,
  requiredPrefix: string,
): string | null {
  if (!storedUrl || !/^https?:\/\//i.test(storedUrl)) return null;
  let publicBaseUrl: string;
  try {
    ({ publicBaseUrl } = resolveR2Config());
  } catch {
    return null; // Sin R2 configurado, ninguna URL puede ser nuestra.
  }
  const folderBase = `${publicBaseUrl}/${folder}/`;
  if (!storedUrl.startsWith(folderBase)) return null;
  const fileName = storedUrl.slice(folderBase.length);
  if (!SAFE_FILE_NAME.test(fileName) || !fileName.startsWith(requiredPrefix)) return null;
  return `${folder}/${fileName}`;
}

/**
 * Borra el objeto de una URL guardada en BD (ver `resolveOwnedUploadKey`). Es de mejor esfuerzo:
 * un fallo de R2 no tumba la petición (la base ya quedó actualizada).
 */
export async function removeUpload(
  folder: UploadFolder,
  storedUrl: string | null | undefined,
  requiredPrefix: string,
): Promise<void> {
  const key = resolveOwnedUploadKey(folder, storedUrl, requiredPrefix);
  if (key) await ObjectStorage.delete(key).catch(() => undefined);
}

/** Borra un objeto recién subido por su clave (limpieza tras un error). Ignora fallos. */
export async function removeStoredUpload(key: string | null): Promise<void> {
  if (key) await ObjectStorage.delete(key).catch(() => undefined);
}
