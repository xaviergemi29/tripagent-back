import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { getTableName, type Table } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { fillEmptyTravelerFields } from "../src/shared/utils/traveler-merge.util.js";
import {
  AGENCY_A,
  USER_A,
  chain,
  createTestApp,
  holderHeaders,
  sessionCookie,
  type TestApp,
} from "./helpers.js";

// Decisiones del PM (2026-11-14):
// A1. Casilla obligatoria "Acepto el aviso de privacidad" (LFPDPPP), con fecha de aceptación.
// A2. El registro público solo completa campos vacíos de un viajero que ya existía.
// B1. Desactivar a un usuario corta su sesión en la siguiente petición.

describe("A2. fillEmptyTravelerFields: solo completa campos vacíos", () => {
  it("respeta los datos existentes y llena los vacíos", () => {
    assert.deepEqual(
      fillEmptyTravelerFields(
        {
          fullName: "Ana Torres",
          email: "ana@correo.mx",
          emergencyContactName: null,
          emergencyContactPhone: "",
          medicalNotes: "Alergia a la penicilina",
          birthDate: null,
        },
        {
          fullName: "Bromista",
          email: "otro@correo.mx",
          emergencyContactName: "Luis Torres",
          emergencyContactPhone: "+522281112222",
          medicalNotes: "",
          birthDate: "1990-05-01",
        },
      ),
      {
        emergencyContactName: "Luis Torres",
        emergencyContactPhone: "+522281112222",
        birthDate: "1990-05-01",
      },
    );
  });

  it('el correo "N/A" de un menor cuenta como vacío', () => {
    assert.deepEqual(fillEmptyTravelerFields({ email: "N/A" }, { email: "mateo@correo.mx" }), {
      email: "mateo@correo.mx",
    });
  });
});

describe("A1 y A2. Registro público del Magic Link", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const payload = {
    token: "tok",
    mainClient: {
      fullName: "Nombre Distinto",
      whatsappPhone: "+522281234567",
      email: "nuevo@correo.mx",
      emergencyContactName: "Luis Torres",
      emergencyContactPhone: "+522281112222",
      birthDate: "1990-05-01",
      boardingPoint: "Plaza (06:00)",
    },
    hasCompanions: false,
    companions: [],
  };

  /** Transacción falsa del registro: el titular ya existe en la agencia con nombre y correo. */
  function fakeRegistration(
    opts: {
      bookingStatus?: string;
      titularBirthDate?: string | null;
      bankAccounts?: unknown[];
      // WhatsApp guardado del titular (el verificado con X-Holder-Token); por defecto el del payload.
      holderPhone?: string | null;
    } = {},
  ) {
    const updates: { table: string; values: Record<string, unknown> }[] = [];
    const inserts: { table: string; values: Record<string, unknown> }[] = [];
    const tx = {
      query: {
        magicTokens: {
          findFirst: async () => ({
            id: "mt-1",
            token: "tok",
            bookingId: "booking-1",
            tourId: "tour-1",
            agencyId: AGENCY_A,
            numberPassengers: 1,
            currentUses: 1,
          }),
        },
        tours: {
          findFirst: async () => ({
            id: "tour-1",
            title: "Sierra Gorda",
            price: 1000,
            depositPerPerson: 0,
            agency: { name: "Viajes Xalapa", bankAccounts: opts.bankAccounts ?? [] },
          }),
        },
        bookings: {
          findFirst: async () => ({
            id: "booking-1",
            status: opts.bookingStatus ?? "AWAITING_REGISTRATION",
            travelerId: "titular-1",
            totalPrice: 1000,
            amountPaid: 0,
            magicToken: { numberPassengers: 1 },
            tour: { price: 1000, depositPerPerson: 0 },
          }),
        },
        travelers: {
          findFirst: async () => ({
            id: "titular-1",
            fullName: "Ana Torres",
            whatsappPhone: opts.holderPhone === undefined ? "+522281234567" : opts.holderPhone,
            email: "ana@correo.mx",
            emergencyContactName: null,
            emergencyContactPhone: null,
            medicalNotes: null,
            birthDate: opts.titularBirthDate ?? null,
          }),
        },
        bookingPassengers: { findMany: async () => [], findFirst: async () => null },
      },
      update: (table: Table) => ({
        set: (values: Record<string, unknown>) => {
          updates.push({ table: getTableName(table), values });
          return chain([]);
        },
      }),
      insert: (table: Table) => ({
        values: (values: Record<string, unknown>) => {
          inserts.push({ table: getTableName(table), values });
          return chain([{ id: "nuevo" }]);
        },
      }),
      select: () => chain([]),
    };
    mock.method(db, "transaction", (async (fn: (t: unknown) => unknown) => fn(tx)) as never);
    return { updates, inserts };
  }

  const register = (body: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/bookings/public/register",
      headers: holderHeaders(String(body.token)),
      payload: body,
    });

  it("titular ya registrado con fecha guardada de menor de edad → 400 sin escribir", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { updates, inserts } = fakeRegistration({
      titularBirthDate: `${Number(today.slice(0, 4)) - 10}-01-01`,
    });
    // La fecha enviada (adulto) no manda: se respeta la guardada (regla 3).
    const res = await register({ ...payload, privacyNoticeAccepted: true });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /mayor de edad/);
    assert.equal(updates.length, 0);
    assert.equal(inserts.length, 0);
  });

  it("sin aceptar el aviso de privacidad → 400 sin escribir", async () => {
    const { updates } = fakeRegistration();

    const res = await register(payload);

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /aviso de privacidad/);
    assert.equal(updates.length, 0);
  });

  it("aceptándolo: guarda la fecha de aceptación y no sobrescribe el nombre ni el correo", async () => {
    const { updates } = fakeRegistration();

    const res = await register({ ...payload, privacyNoticeAccepted: true });

    assert.equal(res.statusCode, 201);
    const travelerUpdate = updates.find((u) => u.table === "travelers")!;
    assert.equal(travelerUpdate.values.fullName, undefined); // "Ana Torres" se respeta
    assert.equal(travelerUpdate.values.email, undefined); // el correo del CRM se respeta
    assert.equal(travelerUpdate.values.emergencyContactName, "Luis Torres"); // estaba vacío
    const bookingUpdate = updates.find(
      (u) => u.table === "bookings" && "privacyNoticeAcceptedAt" in u.values,
    );
    assert.ok(bookingUpdate, "la reserva guarda privacyNoticeAcceptedAt");
  });

  it("la respuesta trae las cuentas bancarias de la agencia (bankAccounts) con su tarjeta y sin campos sueltos", async () => {
    const account = {
      bankName: "BBVA",
      accountHolder: "Viajes Xalapa SA",
      clabeNumber: "012180015549201823",
    };
    fakeRegistration({ bankAccounts: [{ ...account, cardNumber: "4152313412345678" }] });

    const res = await register({ ...payload, privacyNoticeAccepted: true });

    assert.equal(res.statusCode, 201);
    const data = res.json();
    // OBS-030 reabierto (2026-11-29): la tarjeta llega para mostrarse en pantalla.
    assert.deepEqual(data.bankAccounts, [{ ...account, cardNumber: "4152313412345678" }]);
    for (const key of ["bankName", "accountHolder", "clabeNumber"]) {
      assert.equal(key in data, false, key);
    }
  });

  it("crea el aviso BOOKING_COMPLETED para la agencia del token, en la misma transacción", async () => {
    const { inserts } = fakeRegistration();

    const res = await register({ ...payload, privacyNoticeAccepted: true });

    assert.equal(res.statusCode, 201);
    const notification = inserts.find((i) => i.table === "notifications")!.values;
    assert.equal(notification.type, "BOOKING_COMPLETED");
    assert.equal(notification.bookingId, "booking-1");
    assert.equal(notification.tourId, "tour-1");
    assert.equal(notification.tourTitle, "Sierra Gorda");
    // El nombre que capturó el titular en el formulario (foto del momento).
    assert.equal(notification.travelerName, "Nombre Distinto");
    assert.equal(notification.seatsCount, 1);
  });

  it("WhatsApp del titular distinto al verificado → 403 HOLDER_PHONE_MISMATCH sin escribir", async () => {
    const { inserts, updates } = fakeRegistration({ holderPhone: "+522289998877" });

    const res = await register({ ...payload, privacyNoticeAccepted: true });

    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "HOLDER_PHONE_MISMATCH");
    assert.equal(inserts.length, 0);
    assert.equal(updates.length, 0);
  });

  it("el mismo número en 10 dígitos (registro anterior) y en E.164 cuenta como el verificado", async () => {
    fakeRegistration({ holderPhone: "+522281234567" });

    const res = await register({
      ...payload,
      mainClient: { ...payload.mainClient, whatsappPhone: "+522281234567" },
      privacyNoticeAccepted: true,
    });

    assert.equal(res.statusCode, 201);
  });

  it("si el registro se rechaza (reserva ya registrada → 409) no se crea el aviso", async () => {
    const { inserts } = fakeRegistration({ bookingStatus: "PENDING" });

    const res = await register({ ...payload, privacyNoticeAccepted: true });

    assert.equal(res.statusCode, 409);
    assert.ok(!inserts.some((i) => i.table === "notifications"));
  });
});

describe("B1. Sesión revocable al desactivar al usuario", () => {
  it("usuario desactivado: 401 en su siguiente petición, aunque la cookie siga vigente", async () => {
    const app = await createTestApp({ isSessionActive: async () => false });
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/agencies",
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });

      assert.equal(res.statusCode, 401);
      assert.match(res.json().error, /desactivado/);
    } finally {
      await app.close();
    }
  });

  it("la verificación recibe el usuario y la agencia del token", async () => {
    const calls: [string, string][] = [];
    const app = await createTestApp({
      isSessionActive: async (userId, agencyId) => {
        calls.push([userId, agencyId]);
        return true;
      },
    });
    try {
      mock.method(db.query.agencies, "findFirst", (async () => ({ id: AGENCY_A })) as never);
      await app.inject({
        method: "GET",
        url: "/api/agencies",
        cookies: sessionCookie(app, AGENCY_A, USER_A),
      });

      assert.deepEqual(calls, [[USER_A, AGENCY_A]]);
    } finally {
      mock.restoreAll();
      await app.close();
    }
  });
});
