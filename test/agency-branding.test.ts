import { after, afterEach, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { AgencyBrandingService } from "../src/modules/agencies/agency-branding.service.js";
import {
  AGENCY_A,
  AGENCY_B,
  R2_TEST_PUBLIC_BASE_URL,
  USER_A,
  createTestApp,
  mockObjectStorage,
  sessionCookie,
  type TestApp,
} from "./helpers.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Cuerpo multipart/form-data con un solo archivo `file`. */
function multipart(fileName: string, contentType: string, content: Buffer) {
  const boundary = "----tripagent-test";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

describe("Identidad visual de la agencia (colores + logotipo en Cloudflare R2)", () => {
  let app: TestApp;
  before(async () => {
    app = await createTestApp();
  });
  after(async () => {
    await app.close();
  });
  afterEach(() => mock.restoreAll());

  it("GET /branding sin sesión responde 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agencies/branding" });
    assert.equal(res.statusCode, 401);
  });

  it("GET /branding sin fila en agency_branding devuelve los colores por defecto de la agencia de la sesión", async () => {
    const find = mock.method(db.query.agencies, "findFirst", (async () => ({
      logoPath: null,
      branding: null,
    })) as never);

    const res = await app.inject({
      method: "GET",
      url: "/api/agencies/branding",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(find.mock.callCount(), 1);
    assert.deepEqual(res.json().data, {
      logoPath: null,
      primaryColor: "#4f46e5",
      secondaryColor: "#4338ca",
      accentColor: null,
    });
  });

  it("PATCH /branding normaliza el hex (#RGB → #rrggbb) y guarda en la agencia de la sesión", async () => {
    const update = mock.method(
      AgencyBrandingService,
      "updateColors",
      async (agencyId: string, _userId: string, body: Record<string, unknown>) =>
        ({ logoPath: null, accentColor: null, ...body, agencyId }) as never,
    );

    const res = await app.inject({
      method: "PATCH",
      url: "/api/agencies/branding",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload: { primaryColor: "#0F172A", secondaryColor: "#abc" },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(update.mock.calls[0]?.arguments[0], AGENCY_A);
    assert.equal(update.mock.calls[0]?.arguments[1], USER_A);
    assert.deepEqual(update.mock.calls[0]?.arguments[2], {
      primaryColor: "#0f172a",
      secondaryColor: "#aabbcc",
    });
  });

  it("PATCH /branding rechaza colores que no son hex (400) sin escribir", async () => {
    const update = mock.method(AgencyBrandingService, "updateColors", async () => null);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/agencies/branding",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      payload: { primaryColor: "indigo" },
    });

    assert.equal(res.statusCode, 400);
    assert.equal(update.mock.callCount(), 0);
  });

  it("POST /logo sube el PNG a R2 y guarda su URL pública en agencies.logoPath", async () => {
    const storage = mockObjectStorage();
    const previous = `${R2_TEST_PUBLIC_BASE_URL}/logos/agency-${AGENCY_A}-1.png`;
    const setPath = mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: previous,
    }));
    mock.method(AgencyBrandingService, "getBranding", async () => ({
      logoPath: "x",
      primaryColor: "#4f46e5",
      secondaryColor: "#4338ca",
      accentColor: null,
    }));

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart("logo.png", "image/png", PNG_BYTES),
    });

    assert.equal(res.statusCode, 200);
    const [agencyId, savedUrl, userId] = setPath.mock.calls[0]?.arguments ?? [];
    assert.equal(agencyId, AGENCY_A);
    assert.equal(userId, USER_A);
    assert.match(
      String(savedUrl),
      new RegExp(`^${R2_TEST_PUBLIC_BASE_URL}/logos/agency-${AGENCY_A}-\\d+\\.png$`),
    );
    assert.equal(storage.puts.length, 1);
    assert.equal(`${R2_TEST_PUBLIC_BASE_URL}/${storage.puts[0]?.key}`, savedUrl);
    assert.equal(storage.puts[0]?.contentType, "image/png");
    // El anterior se borra DESPUÉS de actualizar la base.
    assert.deepEqual(storage.deletes, [`logos/agency-${AGENCY_A}-1.png`]);
  });

  it("POST /logo JPEG → contenido image/jpeg y extensión .jpg", async () => {
    const storage = mockObjectStorage();
    mock.method(AgencyBrandingService, "setLogoPath", async () => ({ previousLogoPath: null }));
    mock.method(AgencyBrandingService, "getBranding", async () => null as never);

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart("logo.jpg", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2])),
    });

    assert.equal(res.statusCode, 200);
    assert.match(String(storage.puts[0]?.key), new RegExp(`^logos/agency-${AGENCY_A}-\\d+\\.jpg$`));
    assert.equal(storage.puts[0]?.contentType, "image/jpeg");
    assert.deepEqual(storage.deletes, []);
  });

  it("POST /logo nunca borra el logotipo de otra agencia aunque la base lo apunte", async () => {
    const storage = mockObjectStorage();
    mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: `${R2_TEST_PUBLIC_BASE_URL}/logos/agency-${AGENCY_B}-1.png`,
    }));
    mock.method(AgencyBrandingService, "getBranding", async () => null as never);

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart("logo.png", "image/png", PNG_BYTES),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(storage.deletes, []);
  });

  it("POST /logo: si la base no se actualiza, el objeto subido se borra de R2", async () => {
    const storage = mockObjectStorage();
    mock.method(AgencyBrandingService, "setLogoPath", async () => {
      throw new Error("falla de BD");
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart("logo.png", "image/png", PNG_BYTES),
    });

    assert.equal(res.statusCode, 500);
    assert.equal(storage.puts.length, 1);
    assert.deepEqual(storage.deletes, [storage.puts[0]?.key]);
  });

  it("POST /logo rechaza SVG (jsPDF no lo puede insertar) sin tocar la base ni R2", async () => {
    const storage = mockObjectStorage();
    const setPath = mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: null,
    }));

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart("logo.svg", "image/svg+xml", Buffer.from("<svg/>")),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(setPath.mock.callCount(), 0);
    assert.equal(storage.puts.length, 0);
  });

  it("POST /logo rechaza archivos de más de 2 MB y no sube nada", async () => {
    const storage = mockObjectStorage();
    const setPath = mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: null,
    }));

    const res = await app.inject({
      method: "POST",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
      ...multipart(
        "logo.png",
        "image/png",
        Buffer.concat([PNG_BYTES, Buffer.alloc(2 * 1024 * 1024 + 10)]),
      ),
    });

    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /2 MB/);
    assert.equal(setPath.mock.callCount(), 0);
    assert.equal(storage.puts.length, 0);
  });

  it("DELETE /logo quita la ruta y borra el objeto anterior de R2", async () => {
    const storage = mockObjectStorage();
    const setPath = mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: `${R2_TEST_PUBLIC_BASE_URL}/logos/agency-${AGENCY_A}-1.png`,
    }));
    mock.method(AgencyBrandingService, "getBranding", async () => null as never);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(setPath.mock.calls[0]?.arguments, [AGENCY_A, null, USER_A]);
    assert.deepEqual(storage.deletes, [`logos/agency-${AGENCY_A}-1.png`]);
  });

  it("DELETE /logo con una ruta local anterior (/uploads/…) no llama a R2", async () => {
    const storage = mockObjectStorage();
    mock.method(AgencyBrandingService, "setLogoPath", async () => ({
      previousLogoPath: `/uploads/logos/agency-${AGENCY_A}-1.png`,
    }));
    mock.method(AgencyBrandingService, "getBranding", async () => null as never);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/agencies/logo",
      cookies: sessionCookie(app, AGENCY_A, USER_A),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(storage.deletes, []);
  });

  it("las rutas locales anteriores (/public/uploads/…) siguen respondiendo con CORS", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/public/uploads/logos/agency-${AGENCY_A}-no-existe.png`,
      headers: { origin: "http://localhost:3000" },
    });

    assert.equal(res.headers["access-control-allow-origin"], "http://localhost:3000");
  });
});
