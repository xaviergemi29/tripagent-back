/**
 * Contraseñas obvias (contrato de contraseñas, 2026-11-29). Espejo exacto:
 * `tripagent-front/src/shared/utils/password-strength.util.ts`.
 */
const TRIVIAL_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "87654321",
  "987654321",
  "0987654321",
  "11111111",
  "00000000",
  "99999999",
  "12341234",
  "12121212",
  "123123123",
  "password",
  "password1",
  "password12",
  "password123",
  "qwerty123",
  "qwertyui",
  "qwertyuiop",
  "admin123",
  "admin1234",
  "abc12345",
  "abcd1234",
  "iloveyou",
  "contrasena",
  "contrasena1",
  "contrasena123",
  "tripagent",
  "tripagent1",
  "tripagent123",
]);

const MIN_SEQUENCE_LENGTH = 8;
const DIGITS = "0123456789";
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const CONSECUTIVE_RUNS = [
  DIGITS,
  [...DIGITS].reverse().join(""),
  LETTERS,
  [...LETTERS].reverse().join(""),
];

/**
 * ¿Es una contraseña obvia? Recibe el valor ya recortado. Compara sin mayúsculas ni acentos contra
 * la lista, un solo carácter repetido o una secuencia consecutiva completa (dígitos o letras,
 * ascendente o descendente) de al menos 8 caracteres.
 */
export function isTrivialPassword(password: string): boolean {
  const normalized = password.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (TRIVIAL_PASSWORDS.has(normalized)) return true;
  if (normalized.length > 0 && new Set(normalized).size === 1) return true;
  return (
    normalized.length >= MIN_SEQUENCE_LENGTH &&
    CONSECUTIVE_RUNS.some((run) => run.includes(normalized))
  );
}
