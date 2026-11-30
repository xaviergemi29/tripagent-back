/**
 * Activa manualmente una suscripción pagada por SPEI (cada ejecución = un pago).
 *
 *   npm run subscription:activate -- --agencyId=<uuid> [--months=1] [--dryRun]
 *
 * Deja `active`, fija `subscription_period_ends_at` (de lo que depende el aviso preventivo de 5 días)
 * y limpia los restos de una baja programada. No toca `isActive` ni `trialEndsAt`.
 * `--dryRun` calcula e imprime sin escribir. Con `--months` máximo 24 (límite contra errores de captura).
 * `agencies` no tiene `slug`, por eso la agencia se identifica solo por id.
 */
import { and, eq, isNull } from "drizzle-orm";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { closeDb, db } from "./index.js";
import { agencies } from "./schema.js";
import {
  SUBSCRIPTION_PERIOD_DAYS,
  computeActivatedPeriodEnd,
  firstExpiringWarningDate,
} from "../shared/utils/subscription.util.js";

export const MAX_ACTIVATION_MONTHS = 24;

const argsSchema = z.object({
  agencyId: z.uuid({ error: "--agencyId debe ser un UUID válido" }),
  months: z.coerce
    .number({ error: "--months debe ser un número" })
    .int("--months debe ser un entero")
    .min(1, "--months debe ser al menos 1")
    .max(MAX_ACTIVATION_MONTHS, `--months no puede superar ${MAX_ACTIVATION_MONTHS}`),
  dryRun: z.boolean(),
});

export type ActivateArgs = z.infer<typeof argsSchema>;

/** Parsea y valida los argumentos del CLI; lanza `Error` con un mensaje en español si son inválidos. */
export const parseActivateArgs = (argv: string[]): ActivateArgs => {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        agencyId: { type: "string" },
        months: { type: "string" },
        dryRun: { type: "boolean" },
      },
      strict: true,
    }));
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "Argumentos inválidos", {
      cause: error,
    });
  }
  if (values.agencyId === undefined) throw new Error("Falta --agencyId=<uuid>");
  const parsed = argsSchema.safeParse({
    agencyId: values.agencyId,
    months: values.months ?? "1",
    dryRun: values.dryRun ?? false,
  });
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Argumentos inválidos");
  return parsed.data;
};

export interface ActivationResult {
  agencyId: string;
  agencyName: string;
  previousStatus: string;
  previousPeriodEndsAt: string | null;
  newPeriodEndsAt: string;
  months: number;
  days: number;
  warningStartsOn: string;
  isActive: boolean;
  dryRun: boolean;
}

/** Orquesta la activación en una transacción con la fila de la agencia bloqueada. */
export const activateSubscription = async (
  args: ActivateArgs,
  now: Date = new Date(),
): Promise<ActivationResult> =>
  db.transaction(async (tx) => {
    const [agency] = await tx
      .select({
        name: agencies.name,
        isActive: agencies.isActive,
        subscriptionStatus: agencies.subscriptionStatus,
        subscriptionPeriodEndsAt: agencies.subscriptionPeriodEndsAt,
      })
      .from(agencies)
      .where(and(eq(agencies.id, args.agencyId), isNull(agencies.deletedAt)))
      .for("update");
    if (!agency) throw new Error("La agencia no existe o está eliminada.");

    // En prueba el corte no aplica: la base es hoy.
    const currentCutoff =
      agency.subscriptionStatus === "trialing" ? null : agency.subscriptionPeriodEndsAt;
    const newPeriodEndsAt = computeActivatedPeriodEnd(currentCutoff, args.months, now);

    if (!args.dryRun) {
      await tx
        .update(agencies)
        .set({
          subscriptionStatus: "active",
          subscriptionPeriodEndsAt: newPeriodEndsAt,
          subscriptionCanceledAt: null,
          subscriptionCancellationReason: null,
          subscriptionCancellationComment: null,
          updatedAt: now.toISOString(),
        })
        .where(eq(agencies.id, args.agencyId));
    }

    return {
      agencyId: args.agencyId,
      agencyName: agency.name,
      previousStatus: agency.subscriptionStatus,
      previousPeriodEndsAt: agency.subscriptionPeriodEndsAt,
      newPeriodEndsAt,
      months: args.months,
      days: args.months * SUBSCRIPTION_PERIOD_DAYS,
      warningStartsOn: firstExpiringWarningDate(newPeriodEndsAt),
      isActive: agency.isActive,
      dryRun: args.dryRun,
    };
  });

const formatLong = (iso: string): string =>
  new Date(iso).toLocaleString("es-MX", {
    timeZone: "America/Mexico_City",
    dateStyle: "full",
    timeStyle: "medium",
  });

/** Texto de la salida del CLI. */
export const formatActivationReport = (r: ActivationResult): string[] => {
  const lines = [
    `${r.dryRun ? "[SIMULACIÓN, no se escribió nada] " : ""}Agencia: ${r.agencyName} (${r.agencyId})`,
    `Estado: ${r.previousStatus} → active`,
    `Corte anterior: ${r.previousPeriodEndsAt ? `${formatLong(r.previousPeriodEndsAt)} (${new Date(r.previousPeriodEndsAt).toISOString()})` : "sin corte registrado"}`,
    `Corte nuevo: ${formatLong(r.newPeriodEndsAt)} (${r.newPeriodEndsAt})`,
    `Sumado: ${r.months} mes(es) = ${r.days} días`,
    `El aviso preventivo empieza a verse el ${r.warningStartsOn} (hora de CDMX)`,
  ];
  if (!r.isActive) {
    lines.push(
      "ADVERTENCIA: la agencia tiene isActive = false: sigue bloqueada para iniciar sesión. Este script no la desbloquea.",
    );
  }
  return lines;
};

async function main() {
  let exitCode = 0;
  try {
    const args = parseActivateArgs(process.argv.slice(2));
    const result = await activateSubscription(args);
    for (const line of formatActivationReport(result)) console.log(line);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error(
      "Uso: npm run subscription:activate -- --agencyId=<uuid> [--months=1] [--dryRun]",
    );
    exitCode = 1;
  } finally {
    await closeDb();
  }
  process.exit(exitCode);
}

// Solo corre al ejecutarse como CLI, no al importarse desde las pruebas.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
