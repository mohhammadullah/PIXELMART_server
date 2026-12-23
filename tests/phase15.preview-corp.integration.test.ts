import assert from "node:assert/strict";
import { type AddressInfo, createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;
let db: import("mongodb").Db;
let tempUploadDir: string;

async function call(pathname: string, options: { method?: string; token?: string; headers?: Record<string,string> } = {}) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  return fetch(`${baseUrl}${pathname}`, { method: options.method ?? "GET", headers });
}
async function seedUserAndToken(user: { id: string; role: "buyer"|"seller"|"admin"; status: "active"|"blocked"; email: string; name: string }) {
  const { issueAccessToken } = await import("../src/utils/jwt.js");
  const now = new Date();
  const sessionId = `sess_${user.id}`;
  await db.collection("user").updateOne(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { _id: user.id } as any,
    { $set: { _id: user.id, name: user.name, email: user.email, role: user.role, status: user.status, emailVerified: true, createdAt: now, updatedAt: now } },
    { upsert: true },
  );
  await db.collection("session").updateOne(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { _id: sessionId } as any,
    { $set: { _id: sessionId, userId: user.id, token: `tok_${user.id}`, expiresAt: new Date(Date.now() + 60 * 60 * 1000), createdAt: now, updatedAt: now } },
    { upsert: true },
  );
  return issueAccessToken(user.id, sessionId);
}

describe("Phase 15: preview CORP regression", { concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    tempUploadDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-p15-"));
    process.env.NODE_ENV = "test";
    process.env.PORT = "4015";
    process.env.MONGO_TRANSACTIONS = "false";
    process.env.MONGODB_URI = mongo.getUri();
    process.env.MONGODB_DB = "pixelmart_phase15_test";
    process.env.JWT_SECRET = "phase15_jwt_secret_1234567890_abcdef";
    process.env.BETTER_AUTH_SECRET = "phase15_auth_secret_1234567890_abcd";
    process.env.CLIENT_URL = "http://localhost:3000";
    process.env.CLIENT_ORIGINS = "http://localhost:3000";
    process.env.UPLOAD_MAX_BYTES = "5242880";
    process.env.UPLOAD_DIR = tempUploadDir;
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";

    const { connectDb, closeDb, getDb } = await import("../src/config/db.js");
    const { ensureIndexes } = await import("../src/config/indexes.js");
    const { ensureDefaultCategories } = await import("../src/config/categories.js");
    const { initAuth } = await import("../src/config/auth.js");
    const { createApp } = await import("../src/app.js");
    await connectDb();
    db = getDb();
    await ensureIndexes(db);
    await ensureDefaultCategories(db);
    initAuth();
    server = createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    (globalThis as Record<string, unknown>).__p15close = closeDb;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server?.close((e) => e ? reject(e) : resolve()));
    const closeDb = (globalThis as Record<string, unknown>).__p15close as () => Promise<void>;
    if (closeDb) await closeDb();
    if (mongo) await mongo.stop();
    await rm(tempUploadDir, { recursive: true, force: true });
  });

  it("serves approved public preview with Cross-Origin-Resource-Policy cross-origin", async () => {
    const { savePrivateFile } = await import("../src/services/storage.service.js");
    const sellerId = "seller-preview-1";
    const now = new Date();
    const stored = await savePrivateFile({ purpose: "preview", originalName: "preview.png", mimeType: "image/png", bytes: Buffer.from([137,80,78,71]) });
    const file = await db.collection("files").insertOne({
      ownerId: sellerId, purpose: "preview", storageProvider: stored.storageProvider, storageKey: stored.storageKey,
      originalName: stored.originalName, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes, checksumSha256: stored.checksumSha256, createdAt: now,
    });
    const cat = await db.collection("categories").findOne({ slug: "ui-kits" });
    const product = await db.collection("products").insertOne({
      sellerId, title: "P", slug: "p-preview", summary: "s", description: "d", whatsIncluded: ["f"], categoryId: cat._id,
      tags: ["t"], priceCents: 100, currency: "usd", fileId: file.insertedId, previewFileId: file.insertedId,
      status: "approved", ratingAvg: 0, ratingCount: 0, salesCount: 0, createdAt: now, updatedAt: now,
    });

    const res = await call(`/api/products/${product.insertedId.toString()}/preview`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(res.headers.get("content-type"), "image/png");
  });

  it("keeps seller preview owner-gated but sets CORP for cross-origin frontend rendering", async () => {
    const { savePrivateFile } = await import("../src/services/storage.service.js");
    const sellerId = "seller-preview-2";
    const now = new Date();
    const stored = await savePrivateFile({ purpose: "preview", originalName: "preview.png", mimeType: "image/png", bytes: Buffer.from([137,80,78,71]) });
    const file = await db.collection("files").insertOne({
      ownerId: sellerId, purpose: "preview", storageProvider: stored.storageProvider, storageKey: stored.storageKey,
      originalName: stored.originalName, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes, checksumSha256: stored.checksumSha256, createdAt: now,
    });
    const ownerToken = await seedUserAndToken({ id: sellerId, role: "seller", status: "active", email: "s@example.com", name: "S" });
    const otherToken = await seedUserAndToken({ id: "other-seller", role: "seller", status: "active", email: "o@example.com", name: "O" });

    const ownerRes = await call(`/api/seller/files/${file.insertedId.toString()}/preview`, { token: ownerToken });
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get("cross-origin-resource-policy"), "cross-origin");

    const otherRes = await call(`/api/seller/files/${file.insertedId.toString()}/preview`, { token: otherToken });
    assert.equal(otherRes.status, 403);
  });
});
