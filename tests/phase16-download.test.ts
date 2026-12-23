process.env.NODE_ENV = "test";
process.env.PORT = "4000";
process.env.CLIENT_ORIGINS = "http://localhost:3000,http://127.0.0.1:4000";
process.env.MONGODB_DB = "pixelmart_test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.RATE_LIMIT_MAX = "10000";
process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Express } from "express";
import { ObjectId, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

let connectDb: () => Promise<Db>;
let closeDb: () => Promise<void>;
let ensureIndexes: (db: Db) => Promise<void>;
let ensureDefaultCategories: (db: Db) => Promise<void>;
let initAuth: () => void;
let createApp: () => Express;

let mongo: MongoMemoryServer;
const baseUrl = "http://127.0.0.1:4000";
let db: Db;
let server: Server;

function cookieFrom(setCookie: string | null): string | null {
  if (!setCookie) return null;
  return setCookie.split(";")[0] ?? null;
}

async function call<T = unknown>(path: string, options: { method?: string; body?: unknown; token?: string; cookie?: string | null } = {}) {
  const headers: Record<string, string> = { origin: baseUrl };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? "GET", headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await response.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* non-JSON response kept as text */ }
  return { status: response.status, json: json as T, headers: response.headers, text, cookie: cookieFrom(response.headers.get("set-cookie")) };
}

async function uploadFile(token: string, filename: string, mimeType: string, contents: string, purpose: "asset" | "preview" = "asset") {
  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", new File([Buffer.from(contents)], filename, { type: mimeType }));
  const response = await fetch(`${baseUrl}/api/seller/files`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
  return { status: response.status, json: (await response.json()) as { file?: { id: string } } };
}

async function signUp(name: string, email: string, role: "buyer" | "seller" | "admin" = "buyer") {
  const r = await call<Record<string, unknown>>("/api/auth/sign-up/email", { method: "POST", body: { name, email, password: "Password123!" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const tokenRes = await call<Record<string, unknown>>("/api/auth/session-token", { cookie: r.cookie });
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenRes.json));
  if (role !== "buyer") {
    await db.collection("user").updateOne({ _id: new ObjectId((tokenRes.json.user as Record<string, unknown>).id) } as never, { $set: { role, status: "active" } });
    // refresh token so role is reflected in JWT
    const refreshed = await call<Record<string, unknown>>("/api/auth/session-token", { cookie: r.cookie });
    assert.equal(refreshed.status, 200);
    return { id: (refreshed.json.user as Record<string, unknown>).id as string, token: (refreshed.json.token as string) as string, cookie: r.cookie };
  }
  return { id: (tokenRes.json.user as Record<string, unknown>).id as string, token: (tokenRes.json.token as string) as string, cookie: r.cookie };
}

async function createPaidOrderForBuyer(sellerToken: string, buyerId: string, sellerId: string) {
  const cat = await db.collection("categories").findOne({ slug: "ui-kits" } as never);
  assert.ok(cat);
  const file = await uploadFile(sellerToken, "pack.zip", "application/zip", "PK\x03\x04fakezipcontent");
  assert.equal(file.status, 201, JSON.stringify(file.json));
  const preview = await uploadFile(sellerToken, "cover.png", "image/png", "fakepng", "preview");
  assert.equal(preview.status, 201, JSON.stringify(preview.json));
  const productRes = await call<Record<string, unknown>>("/api/seller/products", { method: "POST", token: sellerToken, body: { title: "DL Product " + Date.now(), summary: "Download test product", description: "Download test product description long enough.", categoryId: String((cat as { _id: unknown })._id), priceCents: 100, fileId: (file.json.file as Record<string, unknown> | undefined)?.id, previewFileId: (preview.json.file as Record<string, unknown> | undefined)?.id, whatsIncluded: ["Source files"] } });
  assert.equal(productRes.status, 201, JSON.stringify(productRes.json));
  const productId = (productRes.json.product as Record<string, unknown>).id as string;
  await db.collection("products").updateOne({ _id: new ObjectId(productId) } as never, { $set: { status: "approved" } });
  const orderRes = await db.collection("orders").insertOne({ buyerId, sellerId, productId: new ObjectId(productId), amountCents: 100, commissionCents: 10, sellerShareCents: 90, status: "paid", createdAt: new Date(), updatedAt: new Date() } as never);
  return { orderId: String(orderRes.insertedId), productId, fileId: (file.json.file as Record<string, unknown> | undefined)?.id as string };
}

describe("Phase 16: secure paid-product download", () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.MONGODB_DB = "pixelmart_test";
    ({ connectDb, closeDb } = await import("../src/config/db.js"));
    ({ ensureIndexes } = await import("../src/config/indexes.js"));
    ({ ensureDefaultCategories } = await import("../src/config/categories.js"));
    ({ initAuth } = await import("../src/config/auth.js"));
    ({ createApp } = await import("../src/app.js"));
    db = await connectDb();
    await ensureIndexes(db);
    await ensureDefaultCategories(db);
    initAuth();
    const app = createApp();
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(4000, "127.0.0.1", resolve));
  });

  after(async () => {
    try {
      if (server) {
        (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    } finally {
      await closeDb?.();
      await mongo?.stop();
    }
  });

  beforeEach(async () => {
    await db.collection("orders").deleteMany({});
    await db.collection("products").deleteMany({});
    await db.collection("files").deleteMany({});
  });

  it("allows authenticated buyer to download a paid order product", async () => {
    const seller = await signUp("Seller", "seller-dl@example.com", "seller");
    const buyer = await signUp("Buyer", "buyer-dl@example.com", "buyer");
    const { orderId } = await createPaidOrderForBuyer(seller.token, buyer.id, seller.id);
    const res = await fetch(`${baseUrl}/api/buyer/orders/${orderId}/download`, { headers: { authorization: `Bearer ${buyer.token}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition") || "", /attachment;/);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.length > 0);
  });

  it("rejects unauthenticated download", async () => {
    const res = await fetch(`${baseUrl}/api/buyer/orders/507f1f77bcf86cd799439011/download`);
    assert.equal(res.status, 401);
  });

  it("rejects another buyer (IDOR)", async () => {
    const seller = await signUp("Seller2", "seller2-dl@example.com", "seller");
    const buyer = await signUp("Buyer2", "buyer2-dl@example.com", "buyer");
    const other = await signUp("Other", "other-dl@example.com", "buyer");
    const { orderId } = await createPaidOrderForBuyer(seller.token, buyer.id, seller.id);
    const res = await call<Record<string, unknown>>(`/api/buyer/orders/${orderId}/download`, { token: other.token });
    assert.equal(res.status, 403);
  });

  it("rejects unpaid order", async () => {
    const seller = await signUp("Seller3", "seller3-dl@example.com", "seller");
    const buyer = await signUp("Buyer3", "buyer3-dl@example.com", "buyer");
    const { orderId } = await createPaidOrderForBuyer(seller.token, buyer.id, seller.id);
    await db.collection("orders").updateOne({ _id: new ObjectId(orderId) } as never, { $set: { status: "pending" } });
    const res = await call<Record<string, unknown>>(`/api/buyer/orders/${orderId}/download`, { token: buyer.token });
    assert.equal(res.status, 403);
  });

  it("rejects invalid order id and missing file safely", async () => {
    const buyer = await signUp("Buyer4", "buyer4-dl@example.com", "buyer");
    const bad = await call<Record<string, unknown>>(`/api/buyer/orders/not-an-id/download`, { token: buyer.token });
    assert.equal(bad.status, 404);
    const missing = await call<Record<string, unknown>>(`/api/buyer/orders/507f1f77bcf86cd799439011/download`, { token: buyer.token });
    assert.equal(missing.status, 404);
  });
});
