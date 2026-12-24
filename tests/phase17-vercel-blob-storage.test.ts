import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.PORT = "4000";
process.env.CLIENT_ORIGINS = "http://localhost:3000,http://127.0.0.1:4000";
process.env.MONGODB_DB = "pixelmart_test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";

import {
  _resetVercelBlobClientForTests,
  _setVercelBlobClientForTests,
  deletePrivateFile,
  readPrivateFile,
  savePrivateFile,
} from "../src/services/storage.service.js";

const prev = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in prev)) delete process.env[k];
  }
  Object.assign(process.env, prev);
  _resetVercelBlobClientForTests();
});

function webStream(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

function configureBlobEnv(): void {
  process.env.STORAGE_PROVIDER = "vercel-blob";
  process.env.BLOB_READ_WRITE_TOKEN = "test-only-token";
  process.env.STORAGE_BLOB_QUOTA_BYTES = "1024";
}

type PutCall = {
  pathname: string;
  body: Buffer;
  options: { access: string; addRandomSuffix: boolean; allowOverwrite: boolean; contentType: string; token: string };
};

describe("Phase 17: Free Vercel Blob Hobby private storage provider", () => {
  it("saves and reads private blobs with enforced key, MIME, size, and quota", async () => {
    configureBlobEnv();
    const bytes = Buffer.from("authentic-asset-bytes");
    const store = new Map<string, Buffer>();
    const puts: PutCall[] = [];
    let deleted: string | null = null;

    _setVercelBlobClientForTests({
      put: async (pathname, body, options) => {
        puts.push({ pathname, body, options });
        store.set(pathname, body);
        return { pathname };
      },
      get: async (pathname) => {
        const b = store.get(pathname);
        return b ? { stream: webStream(b) } : null;
      },
      del: async (pathname) => {
        deleted = pathname;
        store.delete(pathname);
      },
      list: async () => ({ blobs: [...store.entries()].map(([pathname, b]) => ({ pathname, size: b.length })), hasMore: false }),
    });

    const saved = await savePrivateFile({
      purpose: "asset",
      originalName: "guide.txt",
      mimeType: "text/plain",
      bytes,
    });
    assert.equal(saved.storageProvider, "vercel-blob");
    assert.match(saved.storageKey, /^asset\/[a-z0-9-]+\.txt$/);
    assert.equal(saved.sizeBytes, bytes.length);
    assert.equal(saved.checksumSha256.length, 64);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].options.access, "private");
    assert.equal(puts[0].options.addRandomSuffix, false);
    assert.equal(puts[0].options.allowOverwrite, false);
    assert.equal(puts[0].options.contentType, "text/plain");
    assert.equal(puts[0].options.token, "test-only-token");
    assert.equal(puts[0].pathname, saved.storageKey);

    const read = await readPrivateFile("vercel-blob", saved.storageKey);
    assert.equal(Buffer.compare(read, bytes), 0);

    await deletePrivateFile("vercel-blob", saved.storageKey);
    assert.equal(deleted, saved.storageKey);
    await assert.rejects(() => readPrivateFile("vercel-blob", saved.storageKey), (err: unknown) => {
      const e = err as { statusCode?: number; code?: string };
      return e.statusCode === 404 && e.code === "FILE_NOT_FOUND";
    });
  });

  it("rejects uploads that would exceed the server-side quota without writing", async () => {
    configureBlobEnv();
    process.env.STORAGE_BLOB_QUOTA_BYTES = "20";
    let putCalls = 0;
    _setVercelBlobClientForTests({
      put: async () => { putCalls += 1; return {}; },
      get: async () => null,
      del: async () => {},
      list: async () => ({ blobs: [{ pathname: "asset/existing.zip", size: 15 }], hasMore: false }),
    });
    await assert.rejects(
      () => savePrivateFile({ purpose: "asset", originalName: "big.txt", mimeType: "text/plain", bytes: Buffer.from("more-than-5-bytes") }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        return e.statusCode === 413 && e.code === "STORAGE_QUOTA_EXCEEDED";
      },
    );
    assert.equal(putCalls, 0);
  });

  it("rejects unsupported file types and empty files before upload", async () => {
    configureBlobEnv();
    let putCalls = 0;
    _setVercelBlobClientForTests({
      put: async () => { putCalls += 1; return {}; },
      get: async () => null,
      del: async () => {},
      list: async () => ({ blobs: [], hasMore: false }),
    });
    await assert.rejects(
      () => savePrivateFile({ purpose: "asset", originalName: "payload.exe", mimeType: "application/octet-stream", bytes: Buffer.from("x") }),
      (err: unknown) => (err as { code?: string }).code === "UNSUPPORTED_FILE_TYPE",
    );
    await assert.rejects(
      () => savePrivateFile({ purpose: "asset", originalName: "empty.txt", mimeType: "text/plain", bytes: Buffer.alloc(0) }),
      (err: unknown) => (err as { code?: string }).code === "EMPTY_FILE",
    );
    assert.equal(putCalls, 0);
  });

  it("maps missing token to 503 STORAGE_NOT_CONFIGURED", async () => {
    configureBlobEnv();
    delete process.env.BLOB_READ_WRITE_TOKEN;
    _resetVercelBlobClientForTests();
    await assert.rejects(
      () => savePrivateFile({ purpose: "asset", originalName: "a.txt", mimeType: "text/plain", bytes: Buffer.from("x") }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        return e.statusCode === 503 && e.code === "STORAGE_NOT_CONFIGURED";
      },
    );
  });

  it("maps provider read/write/delete/list failures to 503 STORAGE_UNAVAILABLE", async () => {
    configureBlobEnv();
    _setVercelBlobClientForTests({
      put: async () => { throw new Error("blob-down"); },
      get: async () => { throw new Error("blob-down"); },
      del: async () => { throw new Error("blob-down"); },
      list: async () => { throw new Error("blob-down"); },
    });
    const key = "asset/00000000-0000-0000-0000-000000000000.txt";
    await assert.rejects(
      () => savePrivateFile({ purpose: "asset", originalName: "a.txt", mimeType: "text/plain", bytes: Buffer.from("x") }),
      (err: unknown) => (err as { statusCode?: number; code?: string }).statusCode === 503 && (err as { code?: string }).code === "STORAGE_UNAVAILABLE",
    );
    await assert.rejects(
      () => readPrivateFile("vercel-blob", key),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 503,
    );
    await assert.rejects(
      () => deletePrivateFile("vercel-blob", key),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 503,
    );
  });

  it("blocks storage-key traversal attempts", async () => {
    configureBlobEnv();
    let getCalls = 0;
    _setVercelBlobClientForTests({
      put: async () => { throw new Error("should not be called"); },
      get: async () => { getCalls += 1; return null; },
      del: async () => {},
      list: async () => ({ blobs: [] }),
    });
    await assert.rejects(
      () => readPrivateFile("vercel-blob", "../private/secret.txt"),
      (err: unknown) => (err as { statusCode?: number; code?: string }).code === "INVALID_STORAGE_KEY",
    );
    assert.equal(getCalls, 0);
  });
});
