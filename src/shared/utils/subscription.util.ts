/**
 * Reglas puras de la suscripción de la agencia (pestaña "Suscripción" de Configuración).
 * Sin base de datos ni `process.env`: el servicio les pasa los datos y la configuración.
 */

import { getEndOfMexicoDay } from "./mexico-date.util.js";

const MX_TIME_ZONE = "America/Mexico_City";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Plan único del MVP: precio mensual (IVA incluido) y duración de la prueba gratuita. */
export const SUBSCRIPTION_PLAN = {
  priceMxn: 999,
  trialDaysTotal: 30,
} as const;

/** Fecha calendario `YYYY-MM-DD` de un instante en la hora de CDMX. */
export const toMexicoDate = (instant: Date): string =>
  instant.toLocaleDateString("en-CA", { timeZone: MX_TIME_ZONE });

/** Días calendario entre dos fechas `YYYY-MM-DD` (b − a). */
const diffCalendarDays = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * Fin de la prueba. `agencies.trialEndsAt` puede ser nulo (el alta por CLI no lo llena): en ese caso
 * la prueba termina `trialDaysTotal` días después del alta de la agencia.
 */
export const resolveTrialEndsAt = (
  trialEndsAt: string | null | undefined,
  createdAt: string,
  trialDaysTotal: number = SUBSCRIPTION_PLAN.trialDaysTotal,
): string =>
  trialEndsAt
    ? new Date(trialEndsAt).toISOString()
    : new Date(Date.parse(createdAt) + trialDaysTotal * DAY_MS).toISOString();

/**
 * Consumo de la prueba en días calendario de CDMX. `remaining` cuenta hasta el día de vencimiento
 * (ese día ya no cuenta como restante) y `consumed = total − remaining`, acotado a [0, total].
 * `expired` es verdadero desde el instante de vencimiento.
 */
export const computeTrialProgress = (
  trialEndsAt: string,
  now: Date,
  trialDaysTotal: number = SUBSCRIPTION_PLAN.trialDaysTotal,
) => {
  const remainingRaw = diffCalendarDays(toMexicoDate(now), toMexicoDate(new Date(trialEndsAt)));
  const trialDaysRemaining = Math.min(trialDaysTotal, Math.max(0, remainingRaw));
  return {
    trialDaysTotal,
    trialDaysRemaining,
    trialDaysConsumed: trialDaysTotal - trialDaysRemaining,
    trialExpired: now.getTime() >= Date.parse(trialEndsAt),
  };
};

/**
 * Modo Solo Lectura por suscripción (feedback del PM, 2026-11-18). Con la prueba vencida o el pago
 * pendiente, la agencia sigue **consultando** todo (tours, Centro de Control, manifiestos, viajeros,
 * Configuración y Suscripción), pero no puede hacer cambios de negocio. `active` opera normal; en
 * `trialing` decide el vencimiento de la prueba; `cancel_scheduled` (baja programada) opera hasta
 * la fecha de corte; `past_due` y `canceled` quedan en solo lectura.
 * El bloqueo total (401) sigue siendo manual: TripAgent pone `agencies.isActive = false` tras 15 días
 * de impago (no hay CRON).
 */
export const isSubscriptionReadOnly = (
  status: string,
  trialExpired: boolean,
  periodExpired = false,
): boolean => {
  if (status === "active") return false;
  if (status === "trialing") return trialExpired;
  if (status === "cancel_scheduled") return periodExpired;
  return true;
};

/**
 * ¿Ya pasó la fecha de corte del periodo pagado? Sin fecha registrada no hay corte (falso): en una
 * baja programada siempre se guarda la fecha al cancelar.
 */
export const isPeriodExpired = (periodEndsAt: string | null, now: Date): boolean =>
  periodEndsAt !== null && now.getTime() >= Date.parse(periodEndsAt);

/** Datos que deciden cuántos días faltan para que la suscripción deje de operar. */
export interface DaysUntilExpirationInput {
  status: string;
  trialExpired: boolean;
  trialDaysRemaining: number;
  /** Fecha de corte REGISTRADA (`agencies.subscriptionPeriodEndsAt`), sin el respaldo de fin de mes. */
  periodEndsAt: string | null;
}

/**
 * Días calendario de CDMX que faltan para el vencimiento (aviso preventivo del panel). `0` = vence
 * hoy. `null` cuando no hay un vencimiento próximo que avisar: prueba vencida, `past_due`,
 * `canceled`, o plan activo / baja programada sin fecha de corte registrada o con la fecha ya
 * pasada. Con la prueba, es el mismo valor que `trialDaysRemaining`; con el periodo pagado usa la
 * misma regla de días calendario. No se usa el fin de mes de respaldo: sin fecha registrada no hay
 * vencimiento real que avisar (`isPeriodExpired` tampoco lo trata como corte).
 */
export const computeDaysUntilExpiration = (
  input: DaysUntilExpirationInput,
  now: Date,
): number | null => {
  if (input.status === "trialing") return input.trialExpired ? null : input.trialDaysRemaining;
  if (input.status !== "active" && input.status !== "cancel_scheduled") return null;
  if (input.periodEndsAt === null || isPeriodExpired(input.periodEndsAt, now)) return null;
  const remaining = diffCalendarDays(toMexicoDate(now), toMexicoDate(new Date(input.periodEndsAt)));
  return Math.max(0, remaining);
};

/**
 * Último instante del mes en curso en hora de CDMX (23:59:59.999, UTC−6 fijo desde 2022: sin horario
 * de verano). Corte de una baja cuando la agencia no tiene fecha de fin de periodo registrada
 * (decisión del usuario, 2026-11-23).
 */
export const endOfCurrentMonthInMexico = (now: Date): string => {
  const [year, month] = toMexicoDate(now).split("-").map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return new Date(
    `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}T23:59:59.999-06:00`,
  ).toISOString();
};

/** Fecha de corte del periodo pagado: la registrada o, si no hay, el fin del mes en curso. */
export const resolveSubscriptionPeriodEnd = (periodEndsAt: string | null, now: Date): string =>
  periodEndsAt ? new Date(periodEndsAt).toISOString() : endOfCurrentMonthInMexico(now);

/** Datos de la agencia que deciden el Modo Solo Lectura. */
export interface AgencySubscriptionFields {
  subscriptionStatus: string;
  trialEndsAt: string | null;
  createdAt: string;
  subscriptionPeriodEndsAt: string | null;
}

/** Modo Solo Lectura a partir de la fila de la agencia (misma regla que `GET /agencies/subscription`). */
export const isAgencyReadOnly = (agency: AgencySubscriptionFields, now: Date = new Date()) =>
  isSubscriptionReadOnly(
    agency.subscriptionStatus,
    computeTrialProgress(resolveTrialEndsAt(agency.trialEndsAt, agency.createdAt), now)
      .trialExpired,
    isPeriodExpired(agency.subscriptionPeriodEndsAt, now),
  );

/** Código y mensaje del 402 que responde la API a una mutación en Modo Solo Lectura. */
export const SUBSCRIPTION_READ_ONLY_CODE = "SUBSCRIPTION_READ_ONLY";
export const SUBSCRIPTION_READ_ONLY_MESSAGE =
  "Tu cuenta está en modo solo lectura porque tu prueba gratuita terminó, tu plan tiene un pago pendiente o se canceló. Puedes consultar tu información; para hacer cambios, activa tu plan en Configuración → Suscripción.";

/** Folleto de una agencia en solo lectura: se puede consultar, pero no recibe pre-reservas. */
export const PUBLIC_BOOKINGS_PAUSED_MESSAGE =
  "Esta agencia no está recibiendo reservas en línea por el momento. Escríbele por WhatsApp para apartar tu lugar.";

/**
 * Referencia del pago SPEI: primera palabra del nombre (sin acentos, solo letras, ≤ 6) + los últimos
 * 4 caracteres del id de la agencia. Es estable y permite identificar la transferencia.
 * Ej.: "Bruji Tours", id "…7492" → "BRUJI-7492".
 */
export const buildSpeiReference = (agencyName: string, agencyId: string): string => {
  const prefix =
    agencyName
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toUpperCase()
      .split(/\s+/)
      .map((word) => word.replace(/[^A-Z]/g, ""))
      .find((word) => word.length > 0)
      ?.slice(0, 6) || "AGENCIA";
  const suffix = agencyId.replace(/-/g, "").slice(-4).toUpperCase();
  return `${prefix}-${suffix}`;
};

type Env = Record<string, string | undefined>;

/** Datos de cobro de TripAgent (no de la agencia). Cada canal es `null` si no está configurado. */
export interface SubscriptionBillingConfig {
  spei: { bank: string; beneficiary: string; clabe: string } | null;
  stripePaymentLink: string | null;
  whatsappSupportNumber: string | null;
}

const clean = (value: string | undefined): string => value?.trim() ?? "";

/**
 * Lee la configuración de cobro de las variables `SUBSCRIPTION_*` (ver `.env.example`).
 * Un valor inválido se trata como ausente: el front oculta ese canal en lugar de mostrar datos rotos.
 */
export const resolveSubscriptionBillingConfig = (
  env: Env = process.env,
): SubscriptionBillingConfig => {
  const bank = clean(env.SUBSCRIPTION_SPEI_BANK);
  const beneficiary = clean(env.SUBSCRIPTION_SPEI_BENEFICIARY);
  const clabe = clean(env.SUBSCRIPTION_SPEI_CLABE).replace(/[\s-]/g, "");

  const stripeRaw = clean(env.SUBSCRIPTION_STRIPE_PAYMENT_LINK);
  let stripePaymentLink: string | null = null;
  try {
    if (stripeRaw && new URL(stripeRaw).protocol === "https:") stripePaymentLink = stripeRaw;
  } catch {
    stripePaymentLink = null;
  }

  const whatsapp = clean(env.SUBSCRIPTION_WHATSAPP_NUMBER).replace(/\D/g, "");

  return {
    spei: bank && beneficiary && /^\d{18}$/.test(clabe) ? { bank, beneficiary, clabe } : null,
    stripePaymentLink,
    whatsappSupportNumber: /^\d{10,15}$/.test(whatsapp) ? whatsapp : null,
  };
};

/** Duración de cada mes pagado del plan (días calendario). */
export const SUBSCRIPTION_PERIOD_DAYS = 30;

/** Días antes del corte desde los que el panel avisa el vencimiento (espejo del umbral de 5 días del front). */
export const EXPIRING_WARNING_MAX_DAYS = 5;

/** Suma días calendario a una fecha `YYYY-MM-DD` (sin horario de verano que afecte). */
const addCalendarDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Nueva fecha de corte al registrar un pago manual (SPEI): `months × 30` días calendario de CDMX,
 * al final del día (23:59:59.999). La base es el corte actual si todavía es futuro (no se pierden
 * días ya pagados); si no hay corte o ya pasó, la base es hoy en CDMX.
 */
export const computeActivatedPeriodEnd = (
  currentPeriodEndsAt: string | null,
  months: number,
  now: Date,
): string => {
  const hasFutureCutoff =
    currentPeriodEndsAt !== null && Date.parse(currentPeriodEndsAt) > now.getTime();
  const base = hasFutureCutoff ? toMexicoDate(new Date(currentPeriodEndsAt)) : toMexicoDate(now);
  return getEndOfMexicoDay(addCalendarDays(base, months * SUBSCRIPTION_PERIOD_DAYS)).toISOString();
};

/** Primer día (CDMX, `YYYY-MM-DD`) en que el panel muestra el aviso preventivo de un corte. */
export const firstExpiringWarningDate = (periodEndsAt: string): string =>
  addCalendarDays(toMexicoDate(new Date(periodEndsAt)), -EXPIRING_WARNING_MAX_DAYS);
