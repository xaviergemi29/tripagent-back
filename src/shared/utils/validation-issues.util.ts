/**
 * Detalle de un 400 de validación Zod para el cliente: `{ path, message }` por campo inválido.
 * `path` es relativo a la parte validada (cuerpo, params o query) y los índices de arreglo son
 * números. Nunca incluye el valor recibido (puede ser un dato personal).
 */
export interface ValidationIssue {
  path: (string | number)[];
  message: string;
}

/** Error de validación tal como lo entrega `fastify-type-provider-zod` (`error.validation[i]`). */
interface FastifyZodValidationEntry {
  instancePath?: unknown;
  message?: unknown;
}

const NUMERIC_SEGMENT = /^\d+$/;

/** `"/companions/1/fullName"` → `["companions", 1, "fullName"]`; `"/"` o vacío → `[]`. */
export function parseInstancePath(instancePath: string): (string | number)[] {
  return instancePath
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => (NUMERIC_SEGMENT.test(segment) ? Number(segment) : segment));
}

/** Convierte `error.validation` en issues, uno por campo (el primero de Zod), en el orden de Zod. */
export function buildValidationIssues(validation: readonly unknown[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const entry of validation as FastifyZodValidationEntry[]) {
    if (typeof entry?.message !== "string") continue;
    const path = parseInstancePath(
      typeof entry.instancePath === "string" ? entry.instancePath : "",
    );
    const key = JSON.stringify(path);
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ path, message: entry.message });
  }
  return issues;
}
