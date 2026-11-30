import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { BookingService } from "../src/modules/bookings/booking.service.js";
import {
  buildValidationIssues,
  parseInstancePath,
} from "../src/shared/utils/validation-issues.util.js";
import { createTestApp, type TestApp } from "./helpers.js";

// OBS-048: el 400 de validación trae `issues` con la ruta del campo y mensajes en español.

const validPerson = {
  fullName: "Carlos Ruiz",
  whatsappPhone: "+522281112233",
  emergencyContactName: "Rosa Ruiz",
  emergencyContactPhone: "+522289998877",
  birthDate: "1980-05-01",
  boardingPoint: "Plaza (06:00)",
};

const validBody = () => ({
  token: "token-prueba",
  hasCompanions: true,
  mainClient: { ...validPerson },
  companions: [
    { ...validPerson, fullName: "Ana Ruiz", whatsappPhone: "+522281112244" },
    { ...validPerson, fullName: "Luis Ruiz", whatsappPhone: "+522281112255" },
  ],
  privacyNoticeAccepted: true,
});

const ENGLISH = /expected|received|Required|Invalid input|must |string/;

describe("validation-issues.util", () => {
  it("convierte instancePath con índices numéricos y quita duplicados", () => {
    assert.deepEqual(parseInstancePath("/companions/1/fullName"), ["companions", 1, "fullName"]);
    assert.deepEqual(parseInstancePath("/"), []);
    assert.deepEqual(
      buildValidationIssues([
        { instancePath: "/a/0", message: "x" },
        { instancePath: "/a/0", message: "otro" },
        { instancePath: "/", message: "y" },
      ]),
      [
        { path: ["a", 0], message: "x" },
        { path: [], message: "y" },
      ],
    );
  });
});

describe("POST /api/bookings/public/register: validación", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const post = (payload: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/bookings/public/register",
      payload: payload as object,
    });

  it("campo inválido del titular: issue con ruta mainClient y texto en español", async () => {
    const body = validBody();
    body.mainClient.emergencyContactPhone = "123";
    const res = await post(body);
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.statusCode, 400);
    assert.equal(json.code, "FST_ERR_VALIDATION");
    assert.equal(json.error, "Bad Request");
    assert.deepEqual(json.issues, [
      { path: ["mainClient", "emergencyContactPhone"], message: "Número de teléfono inválido" },
    ]);
    assert.equal(json.message, "Número de teléfono inválido");
    assert.doesNotMatch(JSON.stringify(json), ENGLISH);
  });

  it("acompañante: el índice del arreglo es numérico", async () => {
    const body = validBody();
    body.companions[1]!.fullName = "A";
    const res = await post(body);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json().issues, [
      {
        path: ["companions", 1, "fullName"],
        message: "El nombre debe tener al menos 3 caracteres",
      },
    ]);
  });

  it("varios errores a la vez devuelven varios issues", async () => {
    const body = validBody();
    body.mainClient.boardingPoint = "";
    body.companions[0]!.birthDate = "no-es-fecha";
    body.privacyNoticeAccepted = false;
    const res = await post(body);
    const paths = res.json().issues.map((i: { path: unknown[] }) => i.path);
    assert.deepEqual(paths, [
      ["mainClient", "boardingPoint"],
      ["companions", 0, "birthDate"],
      ["privacyNoticeAccepted"],
    ]);
    assert.doesNotMatch(JSON.stringify(res.json()), ENGLISH);
  });

  it("cuerpo vacío: todo en español, sin textos de Zod", async () => {
    const res = await post({});
    assert.equal(res.statusCode, 400);
    const json = res.json();
    const paths = json.issues.map((i: { path: string[] }) => i.path.join("."));
    for (const expected of [
      "token",
      "mainClient",
      "hasCompanions",
      "companions",
      "privacyNoticeAccepted",
    ]) {
      assert.ok(paths.includes(expected), `falta ${expected}`);
    }
    assert.doesNotMatch(JSON.stringify(json), ENGLISH);
  });

  it("campos omitidos del titular y acompañante tienen mensaje propio", async () => {
    const body = validBody() as Record<string, unknown>;
    body.mainClient = { fullName: "Carlos Ruiz", birthDate: "1980-05-01" };
    body.companions = [{}];
    const res = await post(body);
    assert.equal(res.statusCode, 400);
    assert.doesNotMatch(JSON.stringify(res.json()), ENGLISH);
    assert.ok(res.json().issues.length >= 8);
  });

  it("ningún issue contiene el valor enviado", async () => {
    const body = validBody();
    body.mainClient.emergencyContactPhone = "VALOR-SECRETO-999";
    body.mainClient.fullName = "Zz";
    const res = await post(body);
    assert.doesNotMatch(res.body, /VALOR-SECRETO-999/);
  });

  it("un body válido pasa la validación (el 409 de negocio conserva su forma)", async () => {
    const res = await post(validBody());
    // Sin X-Holder-Token la validación pasa y el preHandler responde 401.
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().issues, undefined);
  });
});

describe("otras rutas con validación Zod", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("login: conserva statusCode/code/error/message y agrega issues", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "no-es-correo", password: "x" },
    });
    assert.equal(res.statusCode, 400);
    const json = res.json();
    assert.equal(json.statusCode, 400);
    assert.equal(json.code, "FST_ERR_VALIDATION");
    assert.equal(json.error, "Bad Request");
    assert.equal(typeof json.message, "string");
    assert.ok(Array.isArray(json.issues) && json.issues.length > 0);
    assert.ok(json.issues.every((i: { path: unknown[] }) => Array.isArray(i.path)));
  });

  it("el 404 de negocio no cambia de forma", async () => {
    mock.method(BookingService, "processGroupBooking", async () => undefined);
    const res = await app.inject({ method: "GET", url: "/api/no-existe" });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().issues, undefined);
  });
});
