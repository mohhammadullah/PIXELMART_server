import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.PORT = "4000";
process.env.CLIENT_ORIGINS = "http://localhost:3000,http://127.0.0.1:4000";
process.env.MONGODB_DB = "pixelmart_test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";

import { _resetS3ClientForTests, _setS3ClientForTests, readPrivateFile, savePrivateFile } from "../src/services/storage.service.js";

const prev = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in prev)) delete process.env[k];
  }
  Object.assign(process.env, prev);
  _resetS3ClientForTests();
});

describe("Phase 16: S3-compatible storage provider", () => {
  it("saves and reads via S3 provider (private object)", async () => {
    process.env.STORAGE_PROVIDER = "s3";
    process.env.STORAGE_S3_BUCKET = "test-bucket";
    process.env.STORAGE_S3_REGION = "auto";
    process.env.STORAGE_S3_ENDPOINT = "https://example.r2.cloudflarestorage.com";
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    process.env.STORAGE_S3_FORCE_PATH_STYLE = "true";

    const puts: Array<Record<string, unknown>> = [];
    const bytes = Buffer.from("hello-asset");
    _setS3ClientForTests({
      send: async (cmd: unknown) => {
        const name = (cmd as { constructor: { name: string } }).constructor.name;
        if (name === "PutObjectCommand") { puts.push((cmd as { input: Record<string, unknown> }).input); return {}; }
        if (name === "GetObjectCommand") { return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } }; }
        throw new Error("unexpected " + name);
      },
    });

    const saved = await savePrivateFile({ purpose: "asset", originalName: "pack.zip", mimeType: "application/zip", bytes });
    assert.equal(saved.storageProvider, "s3");
    assert.match(saved.storageKey, /^asset\/[a-z0-9-]+\.zip$/);
    assert.equal(saved.sizeBytes, bytes.byteLength);
    assert.equal(saved.checksumSha256.length, 64);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].Bucket, "test-bucket");
    assert.equal(puts[0].Key, saved.storageKey);
    assert.equal(puts[0].ContentType, "application/zip");

    const read = await readPrivateFile("s3", saved.storageKey);
    assert.equal(Buffer.compare(read, bytes), 0);
  });

  it("maps missing S3 object to 404", async () => {
    process.env.STORAGE_PROVIDER = "s3";
    process.env.STORAGE_S3_BUCKET = "test-bucket";
    process.env.STORAGE_S3_REGION = "auto";
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    _setS3ClientForTests({
      send: async () => { const e = new Error("missing"); (e as { name: string }).name = "NoSuchKey"; throw e; },
    });
    await assert.rejects(() => readPrivateFile("s3", "asset/00000000-0000-0000-0000-000000000000.zip"), (err: unknown) => {
      const e = err as { statusCode?: number; code?: string };
      return e.statusCode === 404 && e.code === "FILE_NOT_FOUND";
    });
  });

  it("maps S3 provider errors to 503 and rejects bad config", async () => {
    process.env.STORAGE_PROVIDER = "s3";
    process.env.STORAGE_S3_BUCKET = "test-bucket";
    process.env.STORAGE_S3_REGION = "auto";
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    _setS3ClientForTests({ send: async () => { throw new Error("boom"); } });
    await assert.rejects(() => readPrivateFile("s3", "asset/00000000-0000-0000-0000-000000000000.zip"), (err: unknown) => {
      const e = err as { statusCode?: number; code?: string };
      return e.statusCode === 503 && e.code === "STORAGE_UNAVAILABLE";
    });

    // missing config
    delete process.env.STORAGE_S3_BUCKET;
    _resetS3ClientForTests();
    await assert.rejects(() => savePrivateFile({ purpose: "asset", originalName: "a.zip", mimeType: "application/zip", bytes: Buffer.from("x") }), (err: unknown) => {
      const e = err as { statusCode?: number; code?: string };
      return e.statusCode === 503 && e.code === "STORAGE_NOT_CONFIGURED";
    });
  });

  it("keeps local storage working", async () => {
    process.env.STORAGE_PROVIDER = "local";
    _resetS3ClientForTests();
    const saved = await savePrivateFile({ purpose: "asset", originalName: "note.txt", mimeType: "text/plain", bytes: Buffer.from("local-ok") });
    assert.equal(saved.storageProvider, "local");
    const read = await readPrivateFile("local", saved.storageKey);
    assert.equal(read.toString("utf8"), "local-ok");
  });
});
