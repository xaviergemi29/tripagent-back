import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { db } from "../src/db/index.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import {
  changePasswordBodySchema,
  loginBodySchema,
  registerAgencyBodySchema,
} from "../src/modules/auth/auth.schema.js";
import { isTrivialPassword } from "../src/shared/utils/password-strength.util.js";
import { AGENCY_A, USER_A, createTestApp, sessionCookie, type TestApp } from "./helpers.js";

// Contrato de contraseñas (2026-11-29): los tres flujos recortan y exigen 8–72 caracteres y 72
// bytes; registro y cambio rechazan además las triviales; el login no.

const TRIVIAL_LIST = [
  "12345678", "123456789", "1234567890", "87654321", "987654321", "0987654321", "11111111",
  "00000000", "99999999", "12341234", "12121212", "123123123", "password", "password1",
  "password12", "password123", "qwerty123", "qwertyui", "qwertyuiop", "admin123", "admin1234",
  "abc12345", "abcd1234", "iloveyou", "contrasena", "contrasena1", "contrasena123", "tripagent",
  "tripagent1", "tripagent123",
]; // prettier-ignore

const registerBody = {
  fullName: "Carlos Mendoza",
  agencyName: "Viajes Aventureros MX",
  whatsapp: "+522281234567",
  whatsappCountry: "MX",
  email: "carlos@tuagencia.com",
  plan: "todo-incluido",
};

const TOO_SHORT = "La contraseña debe tener al menos 8 caracteres";
const TOO_LONG = "La contraseña no puede superar los 72 caracteres";
const TRIVIAL_MSG = "Elige una contraseña menos común: evita secuencias o palabras obvias.";

const messagesOf = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((i) => i.message) ?? [];

describe("isTrivialPassword", () => {
  it("rechaza la lista exacta, sin importar mayúsculas ni acentos", () => {
    for (const p of TRIVIAL_LIST) {
      assert.equal(isTrivialPassword(p), true, p);
      assert.equal(isTrivialPassword(p.toUpperCase()), true, p);
    }
    assert.equal(isTrivialPassword("Contraseña"), true);
    assert.equal(isTrivialPassword("TripAgent"), true);
  });

  it("rechaza un solo carácter repetido y secuencias consecutivas completas de 8 o más", () => {
    for (const p of ["aaaaaaaa", "zzzzzzzzzz", "55555555", "23456789", "abcdefgh", "hgfedcba", "ABCDEFGHIJ", "9876543210"])
      assert.equal(isTrivialPassword(p), true, p);
  }); // prettier-ignore

  it("acepta frases y valores que solo contienen una secuencia", () => {
    for (const p of [
      "mi perro come croquetas",
      "Viaje a Zacatlán",
      "abcdefg1",
      "12345679",
      "1234567a",
      "nueva123456",
      "abcdefg",
    ])
      assert.equal(isTrivialPassword(p), false, p);
  });
});

describe("schemas de contraseña", () => {
  it("login: recorta, exige 8–72 caracteres y 72 bytes, sin lista de triviales", () => {
    const parse = (password: string) => loginBodySchema.safeParse({ email: "a@b.mx", password });
    const ok = parse("  12345678  ");
    assert.equal(ok.success, true);
    assert.equal(ok.data?.password, "12345678");
    assert.deepEqual(messagesOf(parse("   ")), [TOO_SHORT]);
    assert.deepEqual(messagesOf(parse("corta12")), [TOO_SHORT]);
    assert.deepEqual(messagesOf(parse("ab".repeat(37))), [TOO_LONG]);
    assert.deepEqual(messagesOf(parse("ñe".repeat(25))), [TOO_LONG]); // 50 caracteres, 75 bytes
    assert.equal(parse("a".repeat(72)).success, true);
    assert.equal(parse("ñe".repeat(24)).success, true); // 72 bytes
  });

  it("registro: recorta y rechaza corta, larga, bytes y triviales", () => {
    const parse = (password: string) =>
      registerAgencyBodySchema.safeParse({ ...registerBody, password });
    const ok = parse("  mi perro come croquetas  ");
    assert.equal(ok.success, true);
    assert.equal(ok.data?.password, "mi perro come croquetas");
    assert.deepEqual(messagesOf(parse("  1234567  ")), [TOO_SHORT]);
    assert.deepEqual(messagesOf(parse("ab".repeat(37))), [TOO_LONG]);
    assert.deepEqual(messagesOf(parse("ñe".repeat(25))), [TOO_LONG]);
    for (const p of [...TRIVIAL_LIST, "aaaaaaaa", "23456789", "abcdefgh"])
      assert.ok(messagesOf(parse(p)).includes(TRIVIAL_MSG), p);
    assert.equal(parse("Viaje a Zacatlán").success, true);
  });

  it("cambio: currentPassword 8–72 sin lista; newPassword con lista; confirmación y distinta", () => {
    const parse = (data: Record<string, string>) =>
      changePasswordBodySchema.safeParse({
        currentPassword: "vieja12345",
        newPassword: "nueva123456",
        confirmPassword: "nueva123456",
        ...data,
      });
    assert.equal(parse({}).success, true);
    // La actual no pasa por la lista de triviales (el usuario puede tener una así guardada).
    assert.equal(parse({ currentPassword: "12345678" }).success, true);
    assert.deepEqual(messagesOf(parse({ currentPassword: "corta12" })), [TOO_SHORT]);
    assert.deepEqual(messagesOf(parse({ currentPassword: "ab".repeat(37) })), [TOO_LONG]);
    assert.ok(
      messagesOf(parse({ newPassword: "12345678", confirmPassword: "12345678" })).includes(
        TRIVIAL_MSG,
      ),
    );
    assert.deepEqual(messagesOf(parse({ newPassword: "ñe".repeat(25), confirmPassword: "ñe".repeat(25) })), [TOO_LONG]); // prettier-ignore
    assert.ok(messagesOf(parse({ confirmPassword: "otra123456" })).includes("Las contraseñas no coinciden")); // prettier-ignore
    // Se comparan los valores recortados.
    const trimmed = parse({ newPassword: "  nueva123456 ", confirmPassword: "nueva123456" });
    assert.equal(trimmed.success, true);
    assert.equal(trimmed.data?.newPassword, "nueva123456");
    assert.ok(
      messagesOf(parse({ currentPassword: " nueva123456", newPassword: "nueva123456 " })).includes(
        "La nueva contraseña no puede ser igual a la actual",
      ),
    );
  });
});

describe("rutas de contraseña", () => {
  let app: TestApp;

  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const registerWith = async (password: string) => {
    // App propia por intento: el límite de altas (5/h) es por instancia.
    const fresh = await createTestApp();
    try {
      return await fresh.inject({
        method: "POST",
        url: "/api/auth/register-agency",
        payload: { ...registerBody, password },
      });
    } finally {
      await fresh.close();
    }
  };

  it("registro: 400 sin escribir y sin repetir la contraseña en el cuerpo", async () => {
    const tx = mock.method(db, "transaction", (async () => {
      throw new Error("no debe llegar a la transacción");
    }) as never);
    for (const password of [
      "corta12",
      "ab".repeat(37),
      "ñe".repeat(25),
      "87654321",
      "tripagent123",
    ]) {
      const res = await registerWith(password);
      assert.equal(res.statusCode, 400, password);
      assert.ok(!res.body.includes(password), "la respuesta no repite la contraseña");
    }
    assert.equal(tx.mock.callCount(), 0);
  });

  it("cambio: 400 sin llamar al servicio y sin repetir las contraseñas", async () => {
    const service = mock.method(AuthService, "changePassword", async () => 2);
    const change = (payload: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/api/auth/change-password",
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload,
      });
    const cases = [
      { currentPassword: "corta12", newPassword: "nueva123456", confirmPassword: "nueva123456" },
      { currentPassword: "vieja12345", newPassword: "12345678", confirmPassword: "12345678" },
      { currentPassword: "vieja12345", newPassword: "ab".repeat(37), confirmPassword: "ab".repeat(37) },
      { currentPassword: "vieja12345", newPassword: "nueva123456", confirmPassword: "otra123456" },
      { currentPassword: "vieja12345", newPassword: " vieja12345 ", confirmPassword: "vieja12345" },
    ]; // prettier-ignore
    for (const c of cases) {
      const res = await change(c);
      assert.equal(res.statusCode, 400);
      for (const value of Object.values(c).filter((v) => v.length > 8))
        assert.ok(!res.body.includes(value.trim()), "la respuesta no repite la contraseña");
    }
    assert.equal(service.mock.callCount(), 0);
  });

  it("cambio: acepta una frase y entrega la nueva contraseña recortada al servicio", async () => {
    const service = mock.method(AuthService, "changePassword", async () => 2);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload: {
        currentPassword: " vieja12345 ",
        newPassword: "  mi viaje a oaxaca  ",
        confirmPassword: "mi viaje a oaxaca",
      },
    });
    assert.equal(res.statusCode, 200);
    const [, body] = service.mock.calls[0]!.arguments as [
      string,
      { currentPassword: string; newPassword: string },
    ];
    assert.equal(body.newPassword, "mi viaje a oaxaca");
    assert.equal(body.currentPassword, "vieja12345");
  });

  it("login: compara la contraseña recortada, rechaza < 8 con 400 y no enumera correos", async () => {
    const passwordHash = await bcrypt.hash("abc12345x", 4);
    const user = {
      id: USER_A,
      agencyId: AGENCY_A,
      email: "ana@agencia.mx",
      fullName: "Ana",
      role: "ADMIN",
      passwordHash,
      sessionVersion: 1,
      agency: { isActive: true, deletedAt: null },
    };
    const find = mock.method(db.query.agencyUsers, "findFirst", (async () => user) as never);
    const fresh = await createTestApp();
    try {
      const send = (email: string, password: string) =>
        fresh.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
      assert.equal((await send("ana@agencia.mx", "  abc12345x  ")).statusCode, 200);
      const short = await send("ana@agencia.mx", "abc12");
      assert.equal(short.statusCode, 400);
      assert.ok(!short.body.includes("abc12"), "no repite el valor recibido");

      const wrong = await send("ana@agencia.mx", "incorrecta1");
      find.mock.mockImplementation((async () => undefined) as never);
      const unknown = await send("nadie@agencia.mx", "incorrecta1");
      assert.equal(wrong.statusCode, 401);
      assert.equal(unknown.statusCode, 401);
      assert.equal(wrong.body, unknown.body);
    } finally {
      await fresh.close();
    }
  });
});
