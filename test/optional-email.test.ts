import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { BookingService } from "../src/modules/bookings/booking.service.js";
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

// Correo opcional (2026-11-25) en el registro del Magic Link y en "Editar viajero": ausente, null,
// "" o "N/A" → null; con texto, formato válido (400 si no). Un correo vacío no borra el guardado.

const TRAVELER_ID = "e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7";

const mainClient = {
  fullName: "Ana Torres",
  whatsappPhone: "+522281234567",
  whatsappCountry: "MX",
  emergencyContactName: "Luis Torres",
  emergencyContactPhone: "+522281112222",
  emergencyContactCountry: "MX",
  birthDate: "1990-05-10",
  boardingPoint: "Plaza (06:00)",
};

const adultCompanion = {
  fullName: "Rosa Torres",
  passengerType: "ADULT",
  whatsappPhone: "+522289998888",
  whatsappCountry: "MX",
  emergencyContactName: "Luis Torres",
  emergencyContactPhone: "+522281112222",
  emergencyContactCountry: "MX",
  birthDate: "1992-03-02",
  boardingPoint: "Plaza (06:00)",
};

describe("Correo opcional del viajero", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  const register = (holder: Record<string, unknown>, companion?: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/bookings/public/register",
      headers: holderHeaders("tok"),
      payload: {
        token: "tok",
        mainClient: holder,
        hasCompanions: companion !== undefined,
        companions: companion ? [companion] : [],
        privacyNoticeAccepted: true,
      },
    });

  const registered = () => {
    const process = mock.method(BookingService, "processGroupBooking", async () => ({}));
    return () =>
      process.mock.calls[0]?.arguments[0] as unknown as {
        mainClient: { email?: string | null };
        companions: { email?: string | null }[];
      };
  };

  describe("POST /bookings/public/register", () => {
    it("titular y acompañante adulto sin correo → 201 con correo ausente", async () => {
      const body = registered();
      const res = await register(mainClient, adultCompanion);
      assert.equal(res.statusCode, 201);
      assert.equal(body().mainClient.email, undefined);
      assert.equal(body().companions[0]?.email, undefined);
    });

    it('correo "" (o en blanco) → null', async () => {
      const body = registered();
      const res = await register({ ...mainClient, email: "  " }, { ...adultCompanion, email: "" });
      assert.equal(res.statusCode, 201);
      assert.equal(body().mainClient.email, null);
      assert.equal(body().companions[0]?.email, null);
    });

    it('menor con el marcador anterior "N/A" → null (compatibilidad)', async () => {
      const body = registered();
      const res = await register(mainClient, {
        ...adultCompanion,
        passengerType: "CHILD",
        whatsappPhone: undefined,
        birthDate: "2018-01-01",
        email: "N/A",
      });
      assert.equal(res.statusCode, 201);
      assert.equal(body().companions[0]?.email, null);
    });

    it("correo con texto se recorta y se valida", async () => {
      const body = registered();
      const res = await register({ ...mainClient, email: " ana@correo.mx " });
      assert.equal(res.statusCode, 201);
      assert.equal(body().mainClient.email, "ana@correo.mx");
    });

    it("formato inválido → 400 sin procesar (titular y acompañante)", async () => {
      const process = mock.method(BookingService, "processGroupBooking", async () => ({}));
      const holder = await register({ ...mainClient, email: "ana@" });
      const companion = await register(mainClient, { ...adultCompanion, email: "rosa" });
      assert.equal(holder.statusCode, 400);
      assert.equal(companion.statusCode, 400);
      assert.match(holder.body, /Correo electrónico inválido/);
      assert.equal(process.mock.callCount(), 0);
    });

    it("un correo vacío nunca borra el guardado (regla 3)", () => {
      assert.deepEqual(fillEmptyTravelerFields({ email: "ana@correo.mx" }, { email: null }), {});
      assert.deepEqual(fillEmptyTravelerFields({ email: "ana@correo.mx" }, {}), {});
      assert.deepEqual(fillEmptyTravelerFields({ email: null }, { email: "ana@correo.mx" }), {
        email: "ana@correo.mx",
      });
    });
  });

  describe("PATCH /travelers/:id", () => {
    const edit = (payload: Record<string, unknown>) => {
      const sets: Record<string, unknown>[] = [];
      mock.method(db, "update", () => ({
        set: (values: Record<string, unknown>) => {
          sets.push(values);
          return chain([{ id: TRAVELER_ID }]);
        },
      }));
      const response = app.inject({
        method: "PATCH",
        url: `/api/travelers/${TRAVELER_ID}`,
        cookies: sessionCookie(app, AGENCY_A, USER_A),
        payload,
      });
      return { response, sets };
    };

    it("sin correo → 200 y no toca el correo guardado", async () => {
      const { response, sets } = edit({ fullName: "Ana Torres" });
      assert.equal((await response).statusCode, 200);
      assert.equal("email" in (sets[0] ?? {}), false);
    });

    it('correo "" o null → se guarda null', async () => {
      for (const email of ["", null]) {
        const { response, sets } = edit({ email });
        assert.equal((await response).statusCode, 200);
        assert.equal(sets[0]?.email, null);
        mock.restoreAll();
      }
    });

    it("formato inválido → 400 sin escribir", async () => {
      const { response, sets } = edit({ email: "ana@@correo" });
      assert.equal((await response).statusCode, 400);
      assert.equal(sets.length, 0);
    });
  });
});
