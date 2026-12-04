import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  StorageConfigError,
  assertStorageConfigAtStartup,
  resolveR2Config,
} from "../src/shared/storage/uploads.js";

const FULL = {
  R2_ACCOUNT_ID: "cuenta",
  R2_ACCESS_KEY_ID: "llave",
  R2_SECRET_ACCESS_KEY: "secreto",
  R2_BUCKET_NAME: "tripagent",
  R2_PUBLIC_BASE_URL: "https://files.tripagent.mx",
};

describe("Configuración de Cloudflare R2", () => {
  it("normaliza R2_PUBLIC_BASE_URL sin diagonales finales ni espacios", () => {
    const config = resolveR2Config({
      ...FULL,
      R2_PUBLIC_BASE_URL: " https://files.tripagent.mx// ",
    });
    assert.equal(config.publicBaseUrl, "https://files.tripagent.mx");
    assert.equal(config.bucketName, "tripagent");
  });

  it("lista las variables faltantes", () => {
    assert.throws(
      () => resolveR2Config({ ...FULL, R2_BUCKET_NAME: " ", R2_SECRET_ACCESS_KEY: undefined }),
      (error: unknown) =>
        error instanceof StorageConfigError &&
        /R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME/.test(error.message),
    );
  });

  it("rechaza una URL pública inválida o con query", () => {
    for (const url of ["files.tripagent.mx", "ftp://files.tripagent.mx", "https://x.mx/?a=1"]) {
      assert.throws(
        () => resolveR2Config({ ...FULL, R2_PUBLIC_BASE_URL: url }),
        StorageConfigError,
        url,
      );
    }
  });

  it("al arrancar: producción sin R2 → falla; desarrollo o pruebas sin R2 → arranca", () => {
    assert.throws(
      () => assertStorageConfigAtStartup({ NODE_ENV: "production" }),
      StorageConfigError,
    );
    assert.doesNotThrow(() => assertStorageConfigAtStartup({ NODE_ENV: "development" }));
    assert.doesNotThrow(() => assertStorageConfigAtStartup({ NODE_ENV: "test" }));
    assert.doesNotThrow(() => assertStorageConfigAtStartup({ ...FULL, NODE_ENV: "production" }));
  });

  it("al arrancar: una configuración parcial falla aunque no sea producción", () => {
    assert.throws(
      () => assertStorageConfigAtStartup({ NODE_ENV: "development", R2_BUCKET_NAME: "x" }),
      StorageConfigError,
    );
  });
});
