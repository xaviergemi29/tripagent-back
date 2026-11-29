import { afterEach, before, after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import type { SQL } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { db } from "../src/db/index.js";
import { AGENCY_A, USER_A, rowMatches, sessionCookie, type TestApp } from "./helpers.js";

// OBS-012: logout y cambio de contraseña revocan los JWT con `session_version`. Todo en memoria:
// `agency_users` se simula con un estado y un UPDATE que respeta el WHERE (id, agencia y versión).

describe("Revocación de sesiones por sessionVersion", () => {
  let app: TestApp;
  let readOnly = false;
  let state: { version: number; isActive: boolean };
  let updates: number;

  before(async () => {
    app = await buildApp({ isAgencyReadOnly: async () => readOnly });
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  const setup = () => {
    readOnly = false;
    updates = 0;
    state = { version: 1, isActive: true };
    mock.method(bcrypt, "compare", async () => true);
    mock.method(bcrypt, "hash", async () => "hash-nuevo");
    mock.method(db.query.agencyUsers, "findFirst", (async () => ({
      id: USER_A,
      agencyId: AGENCY_A,
      email: "ana@agencia.mx",
      fullName: "Ana",
      role: "ADMIN",
      passwordHash: "hash",
      isActive: state.isActive,
      sessionVersion: state.version,
      agency: { isActive: true, deletedAt: null, name: "Agencia", logoPath: null },
    })) as never);
    mock.method(db, "update", (() => {
      let values: Record<string, unknown> = {};
      let where: SQL | undefined;
      const apply = () => {
        const matches = rowMatches(where, {
          id: USER_A,
          agencyId: AGENCY_A,
          sessionVersion: state.version,
        });
        if (matches && "sessionVersion" in values) {
          state.version += 1;
          updates += 1;
        }
        return matches ? [{ sessionVersion: state.version }] : [];
      };
      const builder = {
        set(v: Record<string, unknown>) {
          values = v;
          return builder;
        },
        where(w: SQL) {
          where = w;
          return builder;
        },
        returning: async () => apply(),
        then: (resolve: (v: unknown) => void) => resolve(apply()),
      };
      return builder;
    }) as never);
  };

  afterEach(() => mock.restoreAll());

  const me = (token: string) =>
    app.inject({ method: "GET", url: "/api/auth/me", cookies: { token } });
  const decode = (token: string) => app.jwt.decode<{ sessionVersion?: number }>(token);

  it("login y registro de agencia emiten el token con sessionVersion", async () => {
    setup();
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ana@agencia.mx", password: "secreta123" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(decode(res.cookies.find((c) => c.name === "token")!.value)?.sessionVersion, 1);
    // La versión no se filtra en el cuerpo de la respuesta.
    assert.equal("sessionVersion" in res.json().data.user, false);
  });

  it("registro de agencia: el token lleva la sessionVersion del usuario creado", async () => {
    setup();
    mock.method(db.query.agencyUsers, "findFirst", (async () => undefined) as never);
    mock.method(db, "transaction", (async () => ({
      id: USER_A,
      agencyId: AGENCY_A,
      email: "nueva@agencia.mx",
      fullName: "Nueva",
      role: "ADMIN",
      sessionVersion: 1,
    })) as never);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register-agency",
      remoteAddress: "198.51.100.77",
      payload: {
        fullName: "Nueva Dueña",
        agencyName: "Agencia Nueva",
        whatsapp: "+522281234567",
        whatsappCountry: "MX",
        email: "nueva@agencia.mx",
        password: "secreta1234",
      },
    });
    assert.equal(res.statusCode, 201);
    assert.equal(decode(res.cookies.find((c) => c.name === "token")!.value)?.sessionVersion, 1);
  });

  it("logout: el token anterior da 401, aunque se reenvíe la cookie manualmente", async () => {
    setup();
    const { token } = sessionCookie(app, AGENCY_A, USER_A);
    assert.equal((await me(token)).statusCode, 200);

    const res = await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { token } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { success: true, message: "Sesión cerrada correctamente" });
    assert.equal(state.version, 2);

    const after = await me(token);
    assert.equal(after.statusCode, 401);
    assert.ok(typeof after.json().error === "string");
  });

  it("logout repetido con el mismo token no incrementa dos veces", async () => {
    setup();
    const { token } = sessionCookie(app, AGENCY_A, USER_A);
    await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { token } });
    const again = await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { token } });
    assert.equal(again.statusCode, 200);
    assert.equal(state.version, 2);
    assert.equal(updates, 1);
  });

  it("logout con la agencia en Solo Lectura también revoca la sesión", async () => {
    setup();
    readOnly = true;
    const { token } = sessionCookie(app, AGENCY_A, USER_A);
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { token } });
    assert.equal(res.statusCode, 200);
    assert.equal(state.version, 2);
  });

  it("logout sin cookie, con token inválido o vencido responde 200 sin tocar la base", async () => {
    setup();
    const expired = app.jwt.sign(
      { id: USER_A, agencyId: AGENCY_A, role: "ADMIN" as const, sessionVersion: 1 },
      { expiresIn: -10 },
    );
    for (const cookies of [undefined, { token: "basura" }, { token: expired }]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        ...(cookies ? { cookies } : {}),
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { success: true, message: "Sesión cerrada correctamente" });
    }
    assert.equal(state.version, 1);
  });

  it("logout: si la base falla igual responde 200 y limpia la cookie", async () => {
    setup();
    mock.method(db, "update", (() => {
      throw new Error("BD caída");
    }) as never);
    const { token } = sessionCookie(app, AGENCY_A, USER_A);
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { token } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.cookies.find((c) => c.name === "token")?.value, "");
  });

  it("cambio de contraseña: invalida el token anterior y la cookie nueva sigue activa", async () => {
    setup();
    const { token: oldToken } = sessionCookie(app, AGENCY_A, USER_A);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      cookies: { token: oldToken },
      payload: {
        currentPassword: "vieja12345",
        newPassword: "nueva123456",
        confirmPassword: "nueva123456",
      },
    });
    assert.equal(res.statusCode, 200);
    const cookie = res.cookies.find((c) => c.name === "token")!;
    assert.equal(decode(cookie.value)?.sessionVersion, 2);
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, "Strict");
    assert.equal(cookie.maxAge, 60 * 60 * 24);
    assert.equal(cookie.path, "/");

    assert.equal((await me(oldToken)).statusCode, 401);
    assert.equal((await me(cookie.value)).statusCode, 200);
  });

  it("cambio de contraseña sigue permitido en Solo Lectura", async () => {
    setup();
    readOnly = true;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload: {
        currentPassword: "vieja12345",
        newPassword: "nueva123456",
        confirmPassword: "nueva123456",
      },
    });
    assert.equal(res.statusCode, 200);
  });

  it("token sin sessionVersion o desfasado: 401", async () => {
    setup();
    const legacy = app.jwt.sign({ id: USER_A, agencyId: AGENCY_A, role: "ADMIN" } as never);
    assert.equal((await me(legacy)).statusCode, 401);

    state.version = 5;
    assert.equal((await me(sessionCookie(app, AGENCY_A, USER_A, 1).token)).statusCode, 401);
    assert.equal((await me(sessionCookie(app, AGENCY_A, USER_A, 5).token)).statusCode, 200);

    const text = app.jwt.sign({
      id: USER_A,
      agencyId: AGENCY_A,
      role: "ADMIN",
      sessionVersion: "5",
    } as never);
    assert.equal((await me(text)).statusCode, 401);
  });

  it("la forma del 401 es { error: string }", async () => {
    setup();
    state.version = 2;
    const res = await me(sessionCookie(app, AGENCY_A, USER_A, 1).token);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(Object.keys(res.json()), ["error"]);
  });
});
