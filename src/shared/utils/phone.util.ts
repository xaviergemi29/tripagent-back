import {
  getCountryCallingCode,
  isSupportedCountry,
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js";

/**
 * Teléfonos internacionales (2026-11-16). Única implementación del backend: el front usa la misma
 * librería (`libphonenumber-js`, metadatos "min") en `src/shared/utils/phone.util.ts`.
 *
 * Modelo:
 * - El número se guarda en **E.164** (`+522281234567`) en la columna de siempre
 *   (`travelers.whatsapp_phone`, `travelers.emergency_contact_phone`, `agencies.phone`).
 * - El **país del número** (ISO 3166-1 alfa-2: `MX`, `US`, `CA`…) va en su columna `*_country`.
 *   Distingue países que comparten lada (+1 = EE. UU., Canadá…).
 * - La lada y el número nacional no se guardan: se calculan desde el E.164.
 *
 */

/** `true` si es un código ISO alfa-2 que la librería conoce (y por lo tanto tiene lada). */
export const isPhoneCountry = (value: string): value is CountryCode => isSupportedCountry(value);

/**
 * Normaliza un teléfono a E.164 o devuelve `null` si no es válido.
 * - Con "+" (o "00"): número internacional; si llega `country`, su lada debe coincidir.
 * - Sin "+": solo es válido si llega `country` (número nacional de ese país).
 */
export function normalizePhone(raw: string, country?: CountryCode | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;

  const isInternational = trimmed.startsWith("+") || trimmed.startsWith("00");
  if (isInternational) {
    const international = digits.startsWith("00") ? digits.slice(2) : digits;
    const parsed = parsePhoneNumberFromString(`+${international}`);
    if (!parsed?.isValid()) return null;
    if (country && parsed.countryCallingCode !== getCountryCallingCode(country)) return null;
    return parsed.number;
  }

  return country ? toValidE164(digits, country) : null;
}

function toValidE164(nationalDigits: string, country: CountryCode): string | null {
  const parsed = parsePhoneNumberFromString(nationalDigits, country);
  return parsed?.isValid() ? parsed.number : null;
}

/** `true` si la lada del número E.164 corresponde al país indicado. */
export function phoneMatchesCountry(e164: string, country: CountryCode): boolean {
  return parsePhoneNumberFromString(e164)?.countryCallingCode === getCountryCallingCode(country);
}

/**
 * Compara dos teléfonos E.164. Dos vacíos son iguales.
 */
export function isSamePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a ? (normalizePhone(a) ?? a.trim()) : null;
  const right = b ? (normalizePhone(b) ?? b.trim()) : null;
  return left === right;
}
