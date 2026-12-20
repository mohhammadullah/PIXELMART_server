process.env.NODE_ENV = "test";
process.env.CLIENT_ORIGINS = "http://localhost:3000,http://127.0.0.1:4000";
process.env.MONGODB_DB = "pixelmart_phase11_test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.RATE_LIMIT_MAX = "10000";
process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";
process.env.AI_ENABLED = "false";
process.env.AI_PROVIDER = "groq";
process.env.ANALYTICS_CACHE_TTL_MS = "0";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Express } from "express";
import { ObjectId, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let db: Db;
let server: Server;
let baseUrl: string;
let tempUploadDir: string;

let closeDb: () => Promise<void>;
let ensureIndexes: (database: Db) => Promise<void>;
let ensureDefaultCategories: (database: Db) => Promise<void>;
let createApp: () => Express;
let csvMod: typeof import("../src/services/analytics/csv.js");
let cacheMod: typeof import("../src/services/analytics/cache.js");
let schemaMod: typeof import("../src/schemas/analytics.js");

let adminToken: string;
let sellerAToken: string;
let sellerBToken: string;
let buyerAToken: string;
let buyerBToken: string;
let buyerCToken: string;
let buyerDToken: string;

let adminId: string;
let sellerAId: string;
let sellerBId: string;
let buyerAId: string;
let buyerBId: string;

const ADMIN_EMAIL = "phase11-admin@phase11.test";
const SELLER_A_EMAIL = "phase11-seller-a@phase11.test";
const SELLER_B_EMAIL = "phase11-seller-b@phase11.test";
const BUYER_A_EMAIL = "phase11-buyer-a@phase11.test";
const BUYER_B_EMAIL = "phase11-buyer-b@phase11.test";
const BUYER_C_EMAIL = "phase11-buyer-c@phase11.test";
const BUYER_D_EMAIL = "phase11-buyer-d@phase11.test";
const ALL_EMAILS = [
  ADMIN_EMAIL,
  SELLER_A_EMAIL,
  SELLER_B_EMAIL,
  BUYER_A_EMAIL,
  BUYER_B_EMAIL,
  BUYER_C_EMAIL,
  BUYER_D_EMAIL,
];

/* -------------------------------------------------------------------------- */
/* DTO types used by assertions                                               */
/* -------------------------------------------------------------------------- */

interface StatusCount {
  status: string;
  count: number;
}

interface MoneySummary {
  currency: string;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
  paidOrders: number;
  averageOrderValueCents: number;
}

interface SalesSeriesPoint {
  bucket: string;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
  paidOrders: number;
}

interface OrderProductSummary {
  id: string;
  title: string;
  slug: string | null;
}

interface AdminOrderDto {
  id: string;
  status: string;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
  createdAt: string;
  product: OrderProductSummary | null;
}

interface AdminOverview {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  users: { total: number; buyers: number; sellers: number; admins: number; active: number; blocked: number };
  products: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    draft: number;
    statusDistribution: StatusCount[];
  };
  orders: {
    total: number;
    paid: number;
    pending: number;
    failed: number;
    cancelled: number;
    expired: number;
    statusDistribution: StatusCount[];
  };
  financials: MoneySummary;
  recentOrders: AdminOrderDto[];
}

interface AdminSales {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  interval: string;
  summary: MoneySummary;
  series: SalesSeriesPoint[];
  orders: {
    items: AdminOrderDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  statusDistribution: StatusCount[];
}

interface AdminProducts {
  products: Array<{
    productId: string;
    title: string;
    slug: string | null;
    status: string | null;
    category: { id: string; name: string; slug: string } | null;
    paidOrders: number;
    grossSalesCents: number;
    platformCommissionCents: number;
    sellerEarningsCents: number;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  categories: Array<{
    categoryId: string | null;
    name: string;
    slug: string | null;
    paidOrders: number;
    grossSalesCents: number;
    platformCommissionCents: number;
    sellerEarningsCents: number;
  }>;
}

interface SellerOverview {
  range: { from: string | null; to: string | null };
  products: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    draft: number;
    statusDistribution: StatusCount[];
  };
  orders: {
    total: number;
    paid: number;
    pending: number;
    failed: number;
    cancelled: number;
    expired: number;
    statusDistribution: StatusCount[];
    fulfillment: { paid: number; shipped: number; out_for_delivery: number; delivered: number };
  };
  financials: MoneySummary;
  recentOrders: AdminOrderDto[];
}

interface SellerSales {
  interval: string;
  summary: MoneySummary;
  series: SalesSeriesPoint[];
  orders: { items: AdminOrderDto[]; total: number; page: number; limit: number; totalPages: number };
  statusDistribution: StatusCount[];
}

interface SellerProducts {
  statusSummary: { total: number; approved: number; pending: number; rejected: number; draft: number };
  products: Array<{
    productId: string;
    title: string;
    slug: string | null;
    status: string | null;
    priceCents: number;
    category: { id: string; name: string; slug: string } | null;
    paidOrders: number;
    grossSalesCents: number;
    platformCommissionCents: number;
    sellerEarningsCents: number;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  categories: AdminProducts["categories"];
}

interface BuyerOverview {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  interval: string;
  summary: {
    currency: string;
    totalOrders: number;
    successfulPurchases: number;
    totalSpendingCents: number;
    averageOrderValueCents: number;
    pendingOrders: number;
    failedOrders: number;
    cancelledOrders: number;
    expiredOrders: number;
  };
  statusDistribution: StatusCount[];
  spendingSeries: Array<{ bucket: string; spendingCents: number; paidOrders: number }>;
  categories: Array<{
    categoryId: string | null;
    name: string;
    slug: string | null;
    paidOrders: number;
    spendingCents: number;
  }>;
  wishlist: {
    total: number;
    recent: Array<{
      productId: string;
      title: string;
      slug: string | null;
      priceCents: number;
      status: string | null;
      categoryName: string | null;
      addedAt: string;
    }>;
  };
  recentOrders: Array<{
    id: string;
    status: string;
    amountCents: number;
    createdAt: string;
    product: OrderProductSummary | null;
  }>;
}

/* -------------------------------------------------------------------------- */
/* HTTP + fixture helpers                                                     */
/* -------------------------------------------------------------------------- */

interface ApiResponse<T> {
  status: number;
  json: T;
  text: string;
  headers: Headers;
  cookie: string | null;
}

async function call<T = unknown>(
  route: string,
  options: { method?: string; body?: unknown; token?: string; cookie?: string | null } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;

  const response = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "manual",
  });

  const text = await response.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON (CSV) responses stay as text in `json`; assertions use `text`.
  }

  const setCookie = response.headers.get("set-cookie");
  const match = setCookie?.match(/(pixelmart\.session_token)=([^;]+)/);
  return {
    status: response.status,
    json: json as T,
    text,
    headers: response.headers,
    cookie: match ? `${match[1]}=${match[2]}` : null,
  };
}

async function registerWithRole(
  email: string,
  role: "buyer" | "seller" | "admin",
  name: string,
): Promise<{ token: string; userId: string }> {
  const res = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name, email, password: "Password123!" },
  });
  let cookie = res.cookie;
  if (!cookie) {
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      body: { email, password: "Password123!" },
    });
    cookie = signIn.cookie;
  }
  assert.ok(cookie, `auth failed for ${email}`);
  if (role !== "buyer") {
    await db.collection("user").updateOne({ email }, { $set: { role, updatedAt: new Date() } });
  }
  const tokenRes = await call<{ token?: string; user?: { id?: string } }>("/api/auth/session-token", {
    cookie,
  });
  assert.ok(tokenRes.json.token && tokenRes.json.user?.id, `session token failed for ${email}`);
  return { token: tokenRes.json.token, userId: tokenRes.json.user.id };
}

async function getCategory(slug: string): Promise<{ id: string; name: string; slug: string }> {
  const res = await call<{ categories?: Array<{ id: string; name: string; slug: string }> }>(
    "/api/categories",
  );
  const category = (res.json.categories ?? []).find((item) => item.slug === slug);
  assert.ok(category, `category not found: ${slug}`);
  return category;
}

async function uploadAsset(token: string, filename: string): Promise<string> {
  const form = new FormData();
  form.append("purpose", "asset");
  form.append("file", new File([Buffer.from("PKdata")], filename, { type: "application/zip" }));
  const response = await fetch(`${baseUrl}/api/seller/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  const json = (await response.json()) as { file?: { id?: string } };
  assert.ok(response.ok, `asset upload failed: ${JSON.stringify(json)}`);
  assert.ok(json.file?.id, "asset upload returned no file id");
  return json.file.id;
}

let productSequence = 0;

async function createProductAs(
  sellerToken: string,
  options: {
    title: string;
    categorySlug: string;
    priceCents: number;
    moderation?: "approve" | "reject" | "pending" | "draft";
    tags?: string[];
  },
): Promise<string> {
  productSequence += 1;
  const category = await getCategory(options.categorySlug);
  const assetId = await uploadAsset(
    sellerToken,
    `phase11-${productSequence}-${Date.now()}.zip`,
  );
  const moderation = options.moderation ?? "approve";
  const createRes = await call<{ product?: { id?: string } }>("/api/seller/products", {
    method: "POST",
    token: sellerToken,
    body: {
      title: options.title,
      summary: `Summary for ${options.title} with useful details.`,
      description: `Description for ${options.title} containing enough detail to satisfy validation rules.`,
      whatsIncluded: ["Zip file"],
      categoryId: category.id,
      priceCents: options.priceCents,
      fileId: assetId,
      tags: (options.tags ?? ["phase11"]).map((tag) => tag.toLowerCase()),
      submitForReview: moderation !== "draft",
    },
  });
  assert.equal(createRes.status, 201, `product creation failed: ${JSON.stringify(createRes.json)}`);
  const productId = createRes.json.product?.id;
  assert.ok(productId, "product creation returned no id");

  if (moderation === "approve" || moderation === "reject") {
    const modRes = await call(`/api/admin/products/${productId}/moderation`, {
      method: "PATCH",
      token: adminToken,
      body: {
        decision: moderation,
        reason: moderation === "approve" ? "OK" : "Not suitable for the catalog",
      },
    });
    assert.equal(modRes.status, 200, `moderation ${moderation} failed: ${JSON.stringify(modRes.json)}`);
  }
  return productId;
}

async function seedOrder(
  buyerToken: string,
  productId: string,
  status: string,
  createdAtIso: string,
  quantity = 1,
): Promise<string> {
  const res = await call<{
    order?: { _id?: string; amountCents?: number; commissionCents?: number; sellerShareCents?: number };
  }>("/api/buyer/orders", {
    method: "POST",
    token: buyerToken,
    body: { productId, quantity },
  });
  assert.equal(res.status, 201, `order creation failed: ${JSON.stringify(res.json)}`);
  const orderId = res.json.order?._id;
  assert.ok(orderId, "order creation returned no id");
  const createdAt = new Date(createdAtIso);
  await db.collection("orders").updateOne(
    { _id: new ObjectId(orderId) },
    { $set: { status, createdAt, updatedAt: createdAt } },
  );
  return orderId;
}

async function addWishlist(token: string, productId: string): Promise<void> {
  const res = await call("/api/buyer/wishlist", { method: "POST", token, body: { productId } });
  assert.equal(res.status, 201, `wishlist add failed: ${JSON.stringify(res.json)}`);
}

interface Fixture {
  products: { p1: string; p2: string; p3: string; p4: string; p5: string; p6: string };
  orders: { o1: string; o2: string; o3: string; o4: string; o5: string; o6: string; o7: string; o8: string; o9: string };
  categories: {
    uiKits: { id: string; name: string; slug: string };
    templates: { id: string; name: string; slug: string };
    developerTools: { id: string; name: string; slug: string };
  };
}

/**
 * Deterministic marketplace fixture:
 * - Seller A: P1 UI Kit 2000, P2 Templates 1000, P4 draft 500, P6 rejected 800.
 * - Seller B: P3 Developer Toolkit 3001, P5 pending 700.
 * - Paid-like: O1 (Jan 10, paid, 2000/200/1800), O2 (Jan 12, shipped, qty 2 = 2000/200/1800),
 *   O3 (Feb 3, delivered, 3001/300/2701), O4 (Feb 5, out_for_delivery, 2000/200/1800).
 * - Excluded: O5 pending, O6 failed, O7 cancelled, O8 expired, O9 pending.
 */
async function seedMarketplace(): Promise<Fixture> {
  const uiKits = await getCategory("ui-kits");
  const templates = await getCategory("templates");
  const developerTools = await getCategory("developer-tools");

  const p1 = await createProductAs(sellerAToken, {
    title: "PixelMart UI Kit Pro",
    categorySlug: "ui-kits",
    priceCents: 2000,
    tags: ["ui"],
  });
  const p2 = await createProductAs(sellerAToken, {
    title: "PixelMart Landing Templates",
    categorySlug: "templates",
    priceCents: 1000,
    tags: ["landing"],
  });
  const p3 = await createProductAs(sellerBToken, {
    title: "PixelMart Developer Toolkit",
    categorySlug: "developer-tools",
    priceCents: 3001,
    tags: ["dev"],
  });
  const p4 = await createProductAs(sellerAToken, {
    title: "PixelMart Draft Notes",
    categorySlug: "ui-kits",
    priceCents: 500,
    moderation: "draft",
  });
  const p5 = await createProductAs(sellerBToken, {
    title: "PixelMart Pending Pack",
    categorySlug: "templates",
    priceCents: 700,
    moderation: "pending",
  });
  const p6 = await createProductAs(sellerAToken, {
    title: "PixelMart Rejected Pack",
    categorySlug: "ui-kits",
    priceCents: 800,
    moderation: "reject",
  });

  const orders = {
    o1: await seedOrder(buyerAToken, p1, "paid", "2026-01-10T09:00:00.000Z", 1),
    o2: await seedOrder(buyerBToken, p2, "shipped", "2026-01-12T09:00:00.000Z", 2),
    o3: await seedOrder(buyerAToken, p3, "delivered", "2026-02-03T09:00:00.000Z", 1),
    o4: await seedOrder(buyerCToken, p1, "out_for_delivery", "2026-02-05T09:00:00.000Z", 1),
    o5: await seedOrder(buyerBToken, p1, "pending", "2026-01-11T09:00:00.000Z", 1),
    o6: await seedOrder(buyerCToken, p2, "failed", "2026-01-14T09:00:00.000Z", 1),
    o7: await seedOrder(buyerAToken, p2, "cancelled", "2026-02-01T09:00:00.000Z", 1),
    o8: await seedOrder(buyerBToken, p3, "expired", "2026-02-02T09:00:00.000Z", 1),
    o9: await seedOrder(buyerCToken, p3, "pending", "2026-02-06T09:00:00.000Z", 1),
  };

  return {
    products: { p1, p2, p3, p4, p5, p6 },
    orders,
    categories: { uiKits, templates, developerTools },
  };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (char !== "\r") {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((entry) => !(entry.length === 1 && entry[0] === ""));
}

const EXPECTED_ALL_FINANCIALS: MoneySummary = {
  currency: "usd",
  grossSalesCents: 9001,
  platformCommissionCents: 900,
  sellerEarningsCents: 8101,
  paidOrders: 4,
  averageOrderValueCents: 2250,
};

async function resetDatabase(): Promise<void> {
  const collections = await db.collections();
  for (const collection of collections) {
    if (
      collection.collectionName !== "user" &&
      collection.collectionName !== "account" &&
      collection.collectionName !== "session"
    ) {
      await collection.deleteMany({});
    }
  }
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  tempUploadDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-phase11-"));
  process.env.MONGODB_URI = mongo.getUri();
  process.env.STORAGE_LOCAL_DIR = tempUploadDir;

  const dbMod = await import("../src/config/db.js");
  const indexesMod = await import("../src/config/indexes.js");
  const categoriesMod = await import("../src/config/categories.js");
  const authMod = await import("../src/config/auth.js");
  const appMod = await import("../src/app.js");
  csvMod = await import("../src/services/analytics/csv.js");
  cacheMod = await import("../src/services/analytics/cache.js");
  schemaMod = await import("../src/schemas/analytics.js");

  closeDb = dbMod.closeDb;
  ensureIndexes = indexesMod.ensureIndexes;
  ensureDefaultCategories = categoriesMod.ensureDefaultCategories;
  createApp = appMod.createApp;

  db = await dbMod.connectDb();
  await ensureIndexes(db);
  await ensureDefaultCategories(db);
  authMod.initAuth();

  const app = createApp();
  server = await new Promise<Server>((resolve) => {
    const created = createServer(app);
    created.listen(0, "127.0.0.1", () => resolve(created));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const admin = await registerWithRole(ADMIN_EMAIL, "admin", "Phase Eleven Admin");
  adminToken = admin.token;
  adminId = admin.userId;
  const sellerA = await registerWithRole(SELLER_A_EMAIL, "seller", "Seller Alpha");
  sellerAToken = sellerA.token;
  sellerAId = sellerA.userId;
  const sellerB = await registerWithRole(SELLER_B_EMAIL, "seller", "Seller Beta");
  sellerBToken = sellerB.token;
  sellerBId = sellerB.userId;
  const buyerA = await registerWithRole(BUYER_A_EMAIL, "buyer", "Buyer Alpha");
  buyerAToken = buyerA.token;
  buyerAId = buyerA.userId;
  const buyerB = await registerWithRole(BUYER_B_EMAIL, "buyer", "Buyer Beta");
  buyerBToken = buyerB.token;
  buyerBId = buyerB.userId;
  const buyerC = await registerWithRole(BUYER_C_EMAIL, "buyer", "Buyer Gamma");
  buyerCToken = buyerC.token;
  const buyerD = await registerWithRole(BUYER_D_EMAIL, "buyer", "Buyer Delta");
  buyerDToken = buyerD.token;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (db) await db.collection("user").updateMany({}, { $set: { status: "active" } });
  if (closeDb) await closeDb();
  if (mongo) await mongo.stop();
  await rm(tempUploadDir, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(async () => {
  await resetDatabase();
  await ensureDefaultCategories(db);
  await db
    .collection("user")
    .updateMany({ email: { $regex: /@phase11\.test$/ } }, { $set: { status: "active" } });
  cacheMod.clearAnalyticsCache();
});

describe("Phase 11: Analytics & advanced features", () => {
  describe("1. Access control, validation, and privacy boundaries", () => {
    const ADMIN_ROUTES = [
      "/api/admin/analytics/overview",
      "/api/admin/analytics/sales",
      "/api/admin/analytics/products",
      "/api/admin/analytics/export",
    ];
    const SELLER_ROUTES = [
      "/api/seller/analytics/overview",
      "/api/seller/analytics/sales",
      "/api/seller/analytics/products",
      "/api/seller/analytics/export",
    ];
    const BUYER_ROUTES = ["/api/buyer/analytics/overview", "/api/buyer/analytics/export"];

    it("rejects unauthenticated requests to every analytics and export endpoint", async () => {
      for (const route of [...ADMIN_ROUTES, ...SELLER_ROUTES, ...BUYER_ROUTES]) {
        const res = await call<{ code?: string }>(route);
        assert.equal(res.status, 401, `${route} must require authentication`);
        assert.equal(res.json.code, "UNAUTHORIZED");
      }
    });

    it("enforces strict role gates on admin, seller, and buyer analytics", async () => {
      for (const route of ADMIN_ROUTES) {
        for (const [label, token] of [
          ["buyer", buyerAToken],
          ["seller", sellerAToken],
        ] as const) {
          const res = await call<{ code?: string }>(route, { token });
          assert.equal(res.status, 403, `${label} must be denied ${route}`);
          assert.equal(res.json.code, "FORBIDDEN");
        }
        const adminRes = await call(route, { token: adminToken });
        assert.equal(adminRes.status, 200, `admin must access ${route}`);
      }

      for (const route of SELLER_ROUTES) {
        const buyerRes = await call<{ code?: string }>(route, { token: buyerAToken });
        assert.equal(buyerRes.status, 403, `buyer must be denied ${route}`);
        assert.equal(buyerRes.json.code, "FORBIDDEN");
        const sellerRes = await call(route, { token: sellerAToken });
        assert.equal(sellerRes.status, 200, `seller must access ${route}`);
      }

      for (const route of BUYER_ROUTES) {
        for (const [label, token] of [
          ["seller", sellerAToken],
          ["admin", adminToken],
        ] as const) {
          const res = await call<{ code?: string }>(route, { token });
          assert.equal(res.status, 403, `${label} must be denied ${route}`);
          assert.equal(res.json.code, "FORBIDDEN");
        }
        const buyerRes = await call(route, { token: buyerAToken });
        assert.equal(buyerRes.status, 200, `buyer must access ${route}`);
      }
    });

    it("rejects blocked accounts on analytics JSON and CSV export routes", async () => {
      await db.collection("user").updateOne({ _id: new ObjectId(buyerAId) }, { $set: { status: "blocked" } });
      for (const route of BUYER_ROUTES) {
        const res = await call<{ code?: string }>(route, { token: buyerAToken });
        assert.equal(res.status, 403, `blocked buyer on ${route}`);
        assert.equal(res.json.code, "ACCOUNT_BLOCKED");
      }

      await db.collection("user").updateOne({ _id: new ObjectId(sellerAId) }, { $set: { status: "blocked" } });
      for (const route of SELLER_ROUTES) {
        const res = await call<{ code?: string }>(route, { token: sellerAToken });
        assert.equal(res.status, 403, `blocked seller on ${route}`);
        assert.equal(res.json.code, "ACCOUNT_BLOCKED");
      }

      await db.collection("user").updateOne({ _id: new ObjectId(adminId) }, { $set: { status: "blocked" } });
      for (const route of ADMIN_ROUTES) {
        const res = await call<{ code?: string }>(route, { token: adminToken });
        assert.equal(res.status, 403, `blocked admin on ${route}`);
        assert.equal(res.json.code, "ACCOUNT_BLOCKED");
      }
    });

    it("validates date ranges, intervals, datasets, and pagination bounds", async () => {
      assert.equal(schemaMod.isValidAnalyticsDateKey("2024-02-29"), true);
      assert.equal(schemaMod.isValidAnalyticsDateKey("2025-02-29"), false);
      assert.equal(schemaMod.isValidAnalyticsDateKey("2026-13-01"), false);
      assert.equal(schemaMod.isValidAnalyticsDateKey("2026-1-1"), false);

      const invalidRequests: Array<[string, string]> = [
        ["admin", "/api/admin/analytics/overview?from=2026-02-31"],
        ["admin", "/api/admin/analytics/overview?to=2026-1-1"],
        ["admin", "/api/admin/analytics/overview?from=2026-05-10&to=2026-05-01"],
        ["admin", "/api/admin/analytics/overview?from=2020-01-01&to=2026-01-01"],
        ["admin", "/api/admin/analytics/sales?limit=0"],
        ["admin", "/api/admin/analytics/sales?limit=51"],
        ["admin", "/api/admin/analytics/sales?page=0"],
        ["admin", "/api/admin/analytics/sales?limit=many"],
        ["admin", "/api/admin/analytics/sales?interval=year"],
        ["admin", "/api/admin/analytics/products?limit=100"],
        ["admin", "/api/admin/analytics/export?dataset=secrets"],
        ["seller", "/api/seller/analytics/products?from=2026-02-30"],
        ["seller", "/api/seller/analytics/sales?interval=forever"],
        ["seller", "/api/seller/analytics/export?dataset=categories"],
        ["buyer", "/api/buyer/analytics/overview?interval=quarter"],
        ["buyer", "/api/buyer/analytics/overview?from=2026-03-01&to=2026-02-01"],
        ["buyer", "/api/buyer/analytics/export?dataset=sales"],
      ];

      for (const [scope, url] of invalidRequests) {
        const token = scope === "admin" ? adminToken : scope === "seller" ? sellerAToken : buyerAToken;
        const res = await call<{ code?: string }>(url, { token });
        assert.equal(res.status, 400, `${url} must be rejected with 400`);
        assert.equal(res.json.code, "VALIDATION_ERROR", `${url} must return VALIDATION_ERROR`);
      }

      // 1096 inclusive days is rejected; exactly 1095 inclusive days is accepted.
      const tooLong = await call<{ code?: string }>(
        "/api/admin/analytics/overview?from=2023-01-01&to=2025-12-31",
        { token: adminToken },
      );
      assert.equal(tooLong.status, 400);
      const maxAllowed = await call(
        "/api/admin/analytics/overview?from=2023-01-02&to=2025-12-31",
        { token: adminToken },
      );
      assert.equal(maxAllowed.status, 200);

      const salesDefaults = await call<AdminSales>("/api/admin/analytics/sales", { token: adminToken });
      assert.equal(salesDefaults.status, 200);
      assert.equal(salesDefaults.json.interval, "day");
      assert.equal(salesDefaults.json.orders.page, 1);
      assert.equal(salesDefaults.json.orders.limit, 20);
      assert.equal(salesDefaults.json.orders.totalPages, 1);

      const buyerDefaults = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerAToken,
      });
      assert.equal(buyerDefaults.status, 200);
      assert.equal(buyerDefaults.json.interval, "month");
    });

    it("ignores client-supplied owner ids instead of trusting sellerId or buyerId", async () => {
      await seedMarketplace();

      const sellerOverview = await call<SellerOverview>("/api/seller/analytics/overview", {
        token: sellerAToken,
      });
      const sellerOverride = await call<SellerOverview>(
        `/api/seller/analytics/overview?sellerId=${sellerBId}&ownerId=${sellerBId}&userId=${sellerBId}&role=admin`,
        { token: sellerAToken },
      );
      assert.equal(sellerOverride.status, 200);
      assert.deepEqual(sellerOverride.json.financials, sellerOverview.json.financials);
      assert.deepEqual(sellerOverride.json.orders, sellerOverview.json.orders);
      assert.deepEqual(sellerOverride.json.products, sellerOverview.json.products);
      assert.deepEqual(sellerOverride.json.recentOrders, sellerOverview.json.recentOrders);
      assert.equal(sellerOverride.json.financials.grossSalesCents, 6000);

      const sellerSalesOverride = await call<SellerSales>(
        `/api/seller/analytics/sales?interval=month&sellerId=${sellerBId}`,
        { token: sellerAToken },
      );
      assert.equal(sellerSalesOverride.status, 200);
      assert.equal(sellerSalesOverride.json.summary.grossSalesCents, 6000);
      assert.deepEqual(
        sellerSalesOverride.json.series.map((point) => point.bucket),
        ["2026-01", "2026-02"],
      );

      const buyerOverview = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerAToken,
      });
      const buyerOverride = await call<BuyerOverview>(
        `/api/buyer/analytics/overview?buyerId=${buyerBId}&userId=${buyerBId}&role=admin`,
        { token: buyerAToken },
      );
      assert.equal(buyerOverride.status, 200);
      assert.deepEqual(buyerOverride.json.summary, buyerOverview.json.summary);
      assert.deepEqual(buyerOverride.json.categories, buyerOverview.json.categories);
      assert.deepEqual(buyerOverride.json.recentOrders, buyerOverview.json.recentOrders);
      assert.equal(buyerOverride.json.summary.totalSpendingCents, 5001);
    });
  });

  describe("2. Admin analytics (real persisted data)", () => {
    it("returns real marketplace overview metrics and status distributions from persisted records", async () => {
      const fx = await seedMarketplace();
      const res = await call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.deepEqual(res.json.range, { from: null, to: null });

      assert.deepEqual(res.json.users, {
        total: 7,
        buyers: 4,
        sellers: 2,
        admins: 1,
        active: 7,
        blocked: 0,
      });
      assert.equal(res.json.products.total, 6);
      assert.equal(res.json.products.approved, 3);
      assert.equal(res.json.products.pending, 1);
      assert.equal(res.json.products.rejected, 1);
      assert.equal(res.json.products.draft, 1);
      assert.deepEqual(res.json.products.statusDistribution, [
        { status: "draft", count: 1 },
        { status: "pending", count: 1 },
        { status: "approved", count: 3 },
        { status: "rejected", count: 1 },
      ]);

      assert.equal(res.json.orders.total, 9);
      assert.equal(res.json.orders.paid, 4);
      assert.equal(res.json.orders.pending, 2);
      assert.equal(res.json.orders.failed, 1);
      assert.equal(res.json.orders.cancelled, 1);
      assert.equal(res.json.orders.expired, 1);
      assert.deepEqual(res.json.orders.statusDistribution, [
        { status: "pending", count: 2 },
        { status: "paid", count: 1 },
        { status: "failed", count: 1 },
        { status: "cancelled", count: 1 },
        { status: "expired", count: 1 },
        { status: "shipped", count: 1 },
        { status: "out_for_delivery", count: 1 },
        { status: "delivered", count: 1 },
      ]);
      assert.equal(
        res.json.orders.statusDistribution.reduce((sum, row) => sum + row.count, 0),
        9,
      );

      assert.deepEqual(res.json.financials, EXPECTED_ALL_FINANCIALS);

      // Recent orders are bounded to 5, newest first, and carry safe product summaries only.
      assert.deepEqual(
        res.json.recentOrders.map((order) => order.id),
        [fx.orders.o9, fx.orders.o4, fx.orders.o3, fx.orders.o8, fx.orders.o7],
      );
      assert.deepEqual(Object.keys(res.json.recentOrders[0] ?? {}).sort(), [
        "amountCents",
        "commissionCents",
        "createdAt",
        "id",
        "product",
        "sellerShareCents",
        "status",
      ]);
      assert.deepEqual(res.json.recentOrders[1]?.product, {
        id: fx.products.p1,
        title: "PixelMart UI Kit Pro",
        slug: "pixelmart-ui-kit-pro",
      });
      assert.equal(res.json.recentOrders[1]?.amountCents, 2000);
      assert.equal(res.json.recentOrders[1]?.commissionCents, 200);
      assert.equal(res.json.recentOrders[1]?.sellerShareCents, 1800);
      assert.equal(res.json.generatedAt.endsWith("Z"), true);
    });

    it("applies inclusive date ranges to orders and financials while catalog/user counts stay lifetime", async () => {
      await seedMarketplace();

      const january = await call<AdminOverview>(
        "/api/admin/analytics/overview?from=2026-01-01&to=2026-01-31",
        { token: adminToken },
      );
      assert.equal(january.status, 200);
      assert.deepEqual(january.json.range, { from: "2026-01-01", to: "2026-01-31" });
      // Lifetime user and catalog totals are unchanged.
      assert.equal(january.json.users.total, 7);
      assert.equal(january.json.products.total, 6);
      // Orders restricted to January: O1, O5, O2, O6.
      assert.equal(january.json.orders.total, 4);
      assert.equal(january.json.orders.paid, 2);
      assert.equal(january.json.orders.pending, 1);
      assert.equal(january.json.orders.failed, 1);
      assert.equal(january.json.orders.cancelled, 0);
      assert.equal(january.json.orders.expired, 0);
      assert.deepEqual(january.json.financials, {
        currency: "usd",
        grossSalesCents: 4000,
        platformCommissionCents: 400,
        sellerEarningsCents: 3600,
        paidOrders: 2,
        averageOrderValueCents: 2000,
      });

      // Single-day inclusive boundary captures exactly the order on that UTC date.
      const singleDay = await call<AdminOverview>(
        "/api/admin/analytics/overview?from=2026-01-10&to=2026-01-10",
        { token: adminToken },
      );
      assert.equal(singleDay.json.orders.total, 1);
      assert.equal(singleDay.json.orders.paid, 1);
      assert.equal(singleDay.json.financials.grossSalesCents, 2000);
      assert.equal(singleDay.json.financials.paidOrders, 1);

      // Range with zero orders yields truthful zeros, never fabricated data.
      const empty = await call<AdminOverview>(
        "/api/admin/analytics/overview?from=2025-01-01&to=2025-12-31",
        { token: adminToken },
      );
      assert.equal(empty.status, 200);
      assert.equal(empty.json.orders.total, 0);
      assert.equal(empty.json.orders.paid, 0);
      assert.deepEqual(empty.json.financials, {
        currency: "usd",
        grossSalesCents: 0,
        platformCommissionCents: 0,
        sellerEarningsCents: 0,
        paidOrders: 0,
        averageOrderValueCents: 0,
      });
      assert.deepEqual(empty.json.recentOrders, []);
      assert.equal(empty.json.orders.statusDistribution.every((row) => row.count === 0), true);
    });

    it("excludes pending, failed, cancelled, and expired orders from paid revenue and reconciles 10/90 persisted splits", async () => {
      const fx = await seedMarketplace();

      // Persisted order amounts are authoritative: qty 2 = 2000 with 200/1800 split;
      // 3001 rounds commission to 300 with seller remainder 2701.
      const o2 = await db.collection("orders").findOne({ _id: new ObjectId(fx.orders.o2) });
      assert.equal(o2?.amountCents, 2000);
      assert.equal(o2?.commissionCents, 200);
      assert.equal(o2?.sellerShareCents, 1800);
      const o3 = await db.collection("orders").findOne({ _id: new ObjectId(fx.orders.o3) });
      assert.equal(o3?.amountCents, 3001);
      assert.equal(o3?.commissionCents, 300);
      assert.equal(o3?.sellerShareCents, 2701);

      // Confirm excluded-status rows carry non-zero persisted amounts so exclusion is meaningful.
      const excludedDocs = await db
        .collection("orders")
        .find({ _id: { $in: [fx.orders.o5, fx.orders.o6, fx.orders.o7, fx.orders.o8, fx.orders.o9].map((id) => new ObjectId(id)) } })
        .toArray();
      assert.equal(excludedDocs.length, 5);
      assert.equal(excludedDocs.every((doc) => Number(doc.amountCents) > 0), true);
      // O5=2000, O6=1000, O7=1000, O8=3001, O9=3001.
      assert.equal(excludedDocs.reduce((sum, doc) => sum + Number(doc.amountCents), 0), 10002);

      const overview = await call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken });
      assert.deepEqual(overview.json.financials, EXPECTED_ALL_FINANCIALS);
      const sales = await call<AdminSales>("/api/admin/analytics/sales?interval=month", {
        token: adminToken,
      });
      assert.deepEqual(sales.json.summary, EXPECTED_ALL_FINANCIALS);

      // 10% platform commission + 90% seller share reconcile to gross paid revenue.
      for (const summary of [overview.json.financials, sales.json.summary]) {
        assert.equal(
          summary.platformCommissionCents + summary.sellerEarningsCents,
          summary.grossSalesCents,
        );
      }
      assert.equal(EXPECTED_ALL_FINANCIALS.platformCommissionCents, 900);
      assert.equal(EXPECTED_ALL_FINANCIALS.sellerEarningsCents, 8101);

      // Sales series must also exclude non-paid statuses in every interval.
      const seriesTotal = sales.json.series.reduce(
        (accumulator, point) => ({
          grossSalesCents: accumulator.grossSalesCents + point.grossSalesCents,
          platformCommissionCents: accumulator.platformCommissionCents + point.platformCommissionCents,
          sellerEarningsCents: accumulator.sellerEarningsCents + point.sellerEarningsCents,
          paidOrders: accumulator.paidOrders + point.paidOrders,
        }),
        { grossSalesCents: 0, platformCommissionCents: 0, sellerEarningsCents: 0, paidOrders: 0 },
      );
      assert.deepEqual(seriesTotal, {
        grossSalesCents: EXPECTED_ALL_FINANCIALS.grossSalesCents,
        platformCommissionCents: EXPECTED_ALL_FINANCIALS.platformCommissionCents,
        sellerEarningsCents: EXPECTED_ALL_FINANCIALS.sellerEarningsCents,
        paidOrders: EXPECTED_ALL_FINANCIALS.paidOrders,
      });
    });

    it("groups paid sales trends by day, week, and month in UTC and paginates the order log", async () => {
      const fx = await seedMarketplace();

      const monthly = await call<AdminSales>("/api/admin/analytics/sales?interval=month", {
        token: adminToken,
      });
      assert.equal(monthly.status, 200);
      assert.equal(monthly.json.interval, "month");
      assert.deepEqual(monthly.json.series, [
        {
          bucket: "2026-01",
          grossSalesCents: 4000,
          platformCommissionCents: 400,
          sellerEarningsCents: 3600,
          paidOrders: 2,
        },
        {
          bucket: "2026-02",
          grossSalesCents: 5001,
          platformCommissionCents: 500,
          sellerEarningsCents: 4501,
          paidOrders: 2,
        },
      ]);
      assert.equal(monthly.json.orders.total, 9);
      assert.equal(monthly.json.orders.totalPages, 1);

      const daily = await call<AdminSales>("/api/admin/analytics/sales?interval=day", {
        token: adminToken,
      });
      assert.deepEqual(
        daily.json.series.map((point) => point.bucket),
        ["2026-01-10", "2026-01-12", "2026-02-03", "2026-02-05"],
      );
      assert.deepEqual(
        daily.json.series.map((point) => point.grossSalesCents),
        [2000, 2000, 3001, 2000],
      );

      const weekly = await call<AdminSales>("/api/admin/analytics/sales?interval=week", {
        token: adminToken,
      });
      assert.deepEqual(weekly.json.series, [
        {
          bucket: "2026-W02",
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
          paidOrders: 1,
        },
        {
          bucket: "2026-W03",
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
          paidOrders: 1,
        },
        {
          bucket: "2026-W06",
          grossSalesCents: 5001,
          platformCommissionCents: 500,
          sellerEarningsCents: 4501,
          paidOrders: 2,
        },
      ]);

      // Admin order log includes every status, newest first, bounded per page.
      const pageOne = await call<AdminSales>(
        "/api/admin/analytics/sales?interval=day&limit=2&page=1",
        { token: adminToken },
      );
      assert.equal(pageOne.json.orders.total, 9);
      assert.equal(pageOne.json.orders.totalPages, 5);
      assert.equal(pageOne.json.orders.limit, 2);
      assert.deepEqual(
        pageOne.json.orders.items.map((order) => order.id),
        [fx.orders.o9, fx.orders.o4],
      );

      const lastPage = await call<AdminSales>(
        "/api/admin/analytics/sales?interval=day&limit=2&page=5",
        { token: adminToken },
      );
      assert.deepEqual(
        lastPage.json.orders.items.map((order) => order.id),
        [fx.orders.o1],
      );

      const beyond = await call<AdminSales>(
        "/api/admin/analytics/sales?interval=day&limit=2&page=6",
        { token: adminToken },
      );
      assert.equal(beyond.status, 200);
      assert.deepEqual(beyond.json.orders.items, []);
      assert.equal(beyond.json.orders.total, 9);

      // Range filters both summary and series. January paid = O1 + O2; O5/O6 excluded.
      const january = await call<AdminSales>(
        "/api/admin/analytics/sales?interval=month&from=2026-01-01&to=2026-01-31",
        { token: adminToken },
      );
      assert.equal(january.json.summary.grossSalesCents, 4000);
      assert.equal(january.json.summary.paidOrders, 2);
      assert.deepEqual(january.json.series.map((point) => point.bucket), ["2026-01"]);
      assert.equal(january.json.orders.total, 4);
      assert.equal(january.json.statusDistribution.find((row) => row.status === "paid")?.count, 1);
      assert.equal(january.json.statusDistribution.find((row) => row.status === "failed")?.count, 1);
    });

    it("ranks best-selling products and top-performing categories from paid orders only", async () => {
      const fx = await seedMarketplace();

      const products = await call<AdminProducts>("/api/admin/analytics/products", {
        token: adminToken,
      });
      assert.equal(products.status, 200);
      assert.equal(products.headers.get("cache-control"), "no-store");
      assert.equal(products.json.total, 3);
      assert.equal(products.json.page, 1);
      assert.equal(products.json.limit, 20);
      assert.equal(products.json.totalPages, 1);
      assert.deepEqual(
        products.json.products.map((product) => product.productId),
        [fx.products.p1, fx.products.p3, fx.products.p2],
      );
      const topProduct = products.json.products[0];
      assert.equal(topProduct?.title, "PixelMart UI Kit Pro");
      assert.equal(topProduct?.status, "approved");
      assert.equal(topProduct?.paidOrders, 2);
      assert.equal(topProduct?.grossSalesCents, 4000);
      assert.equal(topProduct?.platformCommissionCents, 400);
      assert.equal(topProduct?.sellerEarningsCents, 3600);
      assert.deepEqual(topProduct?.category, {
        id: fx.categories.uiKits.id,
        name: "UI Kits",
        slug: "ui-kits",
      });
      const devProduct = products.json.products[1];
      assert.equal(devProduct?.productId, fx.products.p3);
      assert.equal(devProduct?.paidOrders, 1);
      assert.equal(devProduct?.grossSalesCents, 3001);
      assert.equal(devProduct?.platformCommissionCents, 300);
      assert.equal(devProduct?.sellerEarningsCents, 2701);

      assert.deepEqual(products.json.categories, [
        {
          categoryId: fx.categories.uiKits.id,
          name: "UI Kits",
          slug: "ui-kits",
          paidOrders: 2,
          grossSalesCents: 4000,
          platformCommissionCents: 400,
          sellerEarningsCents: 3600,
        },
        {
          categoryId: fx.categories.developerTools.id,
          name: "Developer Tools",
          slug: "developer-tools",
          paidOrders: 1,
          grossSalesCents: 3001,
          platformCommissionCents: 300,
          sellerEarningsCents: 2701,
        },
        {
          categoryId: fx.categories.templates.id,
          name: "Templates",
          slug: "templates",
          paidOrders: 1,
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
        },
      ]);

      const paginated = await call<AdminProducts>(
        "/api/admin/analytics/products?limit=2&page=2",
        { token: adminToken },
      );
      assert.equal(paginated.json.total, 3);
      assert.equal(paginated.json.totalPages, 2);
      assert.deepEqual(
        paginated.json.products.map((product) => product.productId),
        [fx.products.p2],
      );
      assert.equal(paginated.json.categories.length, 3);

      // February excludes O7 (cancelled), leaving P3 and P1 only.
      const february = await call<AdminProducts>(
        "/api/admin/analytics/products?from=2026-02-01&to=2026-02-28",
        { token: adminToken },
      );
      assert.equal(february.status, 200);
      assert.deepEqual(
        february.json.products.map((product) => product.productId),
        [fx.products.p3, fx.products.p1],
      );
      assert.deepEqual(
        february.json.categories.map((category) => category.categoryId),
        [fx.categories.developerTools.id, fx.categories.uiKits.id],
      );

      // Empty range returns no ranked rows and zeroed categories (never fake leaders).
      const empty = await call<AdminProducts>(
        "/api/admin/analytics/products?from=2025-01-01&to=2025-01-31",
        { token: adminToken },
      );
      assert.equal(empty.status, 200);
      assert.equal(empty.json.total, 0);
      assert.deepEqual(empty.json.products, []);
      assert.deepEqual(empty.json.categories, []);
    });

    it("never exposes buyer PII, seller ids, tokens, or Stripe identifiers in admin analytics", async () => {
      await seedMarketplace();
      const overview = await call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken });
      const sales = await call<AdminSales>("/api/admin/analytics/sales?interval=day", { token: adminToken });
      const products = await call<AdminProducts>("/api/admin/analytics/products", { token: adminToken });

      // Simulate stored Stripe references to prove projections never emit them.
      // Unique indexes exist on these fields, so each row receives a distinct value.
      const stripeDocs = await db.collection("orders").find({}).toArray();
      for (const doc of stripeDocs) {
        await db.collection("orders").updateOne(
          { _id: doc._id },
          {
            $set: {
              stripeCheckoutSessionId: `cs_test_secret_phase11_${String(doc._id)}`,
              stripePaymentIntentId: `pi_test_secret_phase11_${String(doc._id)}`,
            },
          },
        );
      }

      const raw = [
        overview.text,
        sales.text,
        products.text,
        (await call("/api/admin/analytics/overview", { token: adminToken })).text,
      ]
        .join("\n")
        .toLowerCase();
      // The haystack is lowercased, so even `buyerId`/`sellerId` keys would match these needles.
      const forbidden = [
        ...ALL_EMAILS,
        adminToken,
        sellerAToken,
        buyerAToken,
        "stripe",
        "cs_test_secret",
        "pi_test_secret",
        "buyerid",
        "sellerid",
        "ai_api_key",
        "groq",
        "password",
      ];
      for (const needle of forbidden) {
        assert.equal(raw.includes(needle.toLowerCase()), false, `admin analytics leaked ${needle}`);
      }
    });

    it("reconciles admin marketplace totals to independent seller totals without double counting", async () => {
      const fx = await seedMarketplace();
      const [adminOverview, adminSales, sellerA, sellerB] = await Promise.all([
        call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken }),
        call<AdminSales>("/api/admin/analytics/sales?interval=month", { token: adminToken }),
        call<SellerSales>("/api/seller/analytics/sales?interval=month", { token: sellerAToken }),
        call<SellerSales>("/api/seller/analytics/sales?interval=month", { token: sellerBToken }),
      ]);

      const adminFin = adminOverview.json.financials;
      const summaryA = sellerA.json.summary;
      const summaryB = sellerB.json.summary;
      assert.equal(adminFin.grossSalesCents, summaryA.grossSalesCents + summaryB.grossSalesCents);
      assert.equal(
        adminFin.platformCommissionCents,
        summaryA.platformCommissionCents + summaryB.platformCommissionCents,
      );
      assert.equal(
        adminFin.sellerEarningsCents,
        summaryA.sellerEarningsCents + summaryB.sellerEarningsCents,
      );
      assert.equal(adminFin.paidOrders, summaryA.paidOrders + summaryB.paidOrders);
      assert.deepEqual(adminSales.json.summary, adminFin);

      // Cross-check every summary against raw persisted order rows.
      const paidDocs = await db
        .collection("orders")
        .find({ status: { $in: ["paid", "shipped", "out_for_delivery", "delivered"] } })
        .toArray();
      assert.equal(paidDocs.length, adminFin.paidOrders);
      assert.equal(paidDocs.reduce((sum, doc) => sum + Number(doc.amountCents), 0), adminFin.grossSalesCents);
      assert.equal(
        paidDocs.reduce((sum, doc) => sum + Number(doc.commissionCents), 0),
        adminFin.platformCommissionCents,
      );
      assert.equal(
        paidDocs.reduce((sum, doc) => sum + Number(doc.sellerShareCents), 0),
        adminFin.sellerEarningsCents,
      );
      assert.equal(paidDocs.every((doc) => Number(doc.commissionCents) + Number(doc.sellerShareCents) === Number(doc.amountCents)), true);

      // Admin monthly series equals the merged seller series bucket-by-bucket.
      const combined = new Map<string, Omit<SalesSeriesPoint, "bucket">>();
      for (const point of [...sellerA.json.series, ...sellerB.json.series]) {
        const current = combined.get(point.bucket) ?? {
          grossSalesCents: 0,
          platformCommissionCents: 0,
          sellerEarningsCents: 0,
          paidOrders: 0,
        };
        current.grossSalesCents += point.grossSalesCents;
        current.platformCommissionCents += point.platformCommissionCents;
        current.sellerEarningsCents += point.sellerEarningsCents;
        current.paidOrders += point.paidOrders;
        combined.set(point.bucket, current);
      }
      const expectedSeries = [...combined.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([bucket, totals]) => ({ bucket, ...totals }));
      assert.deepEqual(adminSales.json.series, expectedSeries);

      // Product and category performance sums equal the marketplace totals.
      const adminProducts = await call<AdminProducts>("/api/admin/analytics/products", { token: adminToken });
      assert.equal(
        adminProducts.json.products.reduce((sum, product) => sum + product.grossSalesCents, 0),
        adminFin.grossSalesCents,
      );
      assert.equal(
        adminProducts.json.products.reduce((sum, product) => sum + product.platformCommissionCents, 0),
        adminFin.platformCommissionCents,
      );
      assert.equal(
        adminProducts.json.products.reduce((sum, product) => sum + product.sellerEarningsCents, 0),
        adminFin.sellerEarningsCents,
      );
      assert.equal(
        adminProducts.json.categories.reduce((sum, category) => sum + category.grossSalesCents, 0),
        adminFin.grossSalesCents,
      );
      assert.equal(
        adminProducts.json.categories.reduce((sum, category) => sum + category.paidOrders, 0),
        adminFin.paidOrders,
      );

      // Each order belongs to exactly one seller: seller order logs are disjoint.
      const sellerAOrderIds = new Set(sellerA.json.orders.items.map((order) => order.id));
      const sellerBOrderIds = new Set(sellerB.json.orders.items.map((order) => order.id));
      assert.equal(sellerAOrderIds.size, 6);
      assert.equal(sellerBOrderIds.size, 3);
      for (const id of sellerAOrderIds) assert.equal(sellerBOrderIds.has(id), false);
      assert.equal(sellerAOrderIds.size + sellerBOrderIds.size, adminSales.json.orders.total);
      assert.equal(sellerAOrderIds.has(fx.orders.o1), true);
      assert.equal(sellerBOrderIds.has(fx.orders.o3), true);
    });

    it("does not double count revenue when duplicate order creation is attempted", async () => {
      const fx = await seedMarketplace();
      const beforeRes = await call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken });

      const duplicate = await call<{ code?: string }>("/api/buyer/orders", {
        method: "POST",
        token: buyerAToken,
        body: { productId: fx.products.p1, quantity: 1 },
      });
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.json.code, "DUPLICATE_ORDER");

      const afterRes = await call<AdminOverview>("/api/admin/analytics/overview", { token: adminToken });
      assert.deepEqual(afterRes.json.financials, beforeRes.json.financials);
      assert.equal(afterRes.json.orders.total, beforeRes.json.orders.total);
      assert.equal(await db.collection("orders").countDocuments(), 9);
    });
  });

  describe("3. Seller analytics (own data only)", () => {
    it("returns own store overview, product status breakdown, fulfillment counts, and recent orders", async () => {
      const fx = await seedMarketplace();

      const sellerA = await call<SellerOverview>("/api/seller/analytics/overview", {
        token: sellerAToken,
      });
      assert.equal(sellerA.status, 200);
      assert.equal(sellerA.headers.get("cache-control"), "no-store");
      assert.deepEqual(sellerA.json.products, {
        total: 4,
        approved: 2,
        pending: 0,
        rejected: 1,
        draft: 1,
        statusDistribution: [
          { status: "draft", count: 1 },
          { status: "pending", count: 0 },
          { status: "approved", count: 2 },
          { status: "rejected", count: 1 },
        ],
      });
      assert.equal(sellerA.json.orders.total, 6);
      assert.equal(sellerA.json.orders.paid, 3);
      assert.equal(sellerA.json.orders.pending, 1);
      assert.equal(sellerA.json.orders.failed, 1);
      assert.equal(sellerA.json.orders.cancelled, 1);
      assert.equal(sellerA.json.orders.expired, 0);
      assert.deepEqual(sellerA.json.orders.fulfillment, {
        paid: 1,
        shipped: 1,
        out_for_delivery: 1,
        delivered: 0,
      });
      assert.deepEqual(sellerA.json.financials, {
        currency: "usd",
        grossSalesCents: 6000,
        platformCommissionCents: 600,
        sellerEarningsCents: 5400,
        paidOrders: 3,
        averageOrderValueCents: 2000,
      });
      const recentA = sellerA.json.recentOrders;
      assert.deepEqual(
        recentA.map((order) => order.id),
        [fx.orders.o4, fx.orders.o7, fx.orders.o6, fx.orders.o2, fx.orders.o5],
      );
      assert.equal(
        recentA.every((order) => order.product && [fx.products.p1, fx.products.p2].includes(order.product.id)),
        true,
      );
      for (const foreign of [
        fx.orders.o3,
        fx.orders.o8,
        fx.orders.o9,
        fx.products.p3,
        fx.products.p5,
        "PixelMart Developer Toolkit",
        "PixelMart Pending Pack",
        BUYER_A_EMAIL,
        BUYER_B_EMAIL,
      ]) {
        assert.equal(sellerA.text.includes(foreign), false, `seller A overview leaked ${foreign}`);
      }

      const sellerB = await call<SellerOverview>("/api/seller/analytics/overview", {
        token: sellerBToken,
      });
      assert.equal(sellerB.status, 200);
      assert.equal(sellerB.json.products.total, 2);
      assert.equal(sellerB.json.products.approved, 1);
      assert.equal(sellerB.json.products.pending, 1);
      assert.equal(sellerB.json.products.rejected, 0);
      assert.equal(sellerB.json.products.draft, 0);
      assert.equal(sellerB.json.orders.total, 3);
      assert.equal(sellerB.json.orders.paid, 1);
      assert.equal(sellerB.json.orders.pending, 1);
      assert.equal(sellerB.json.orders.expired, 1);
      assert.equal(sellerB.json.orders.cancelled, 0);
      assert.deepEqual(sellerB.json.orders.fulfillment, {
        paid: 0,
        shipped: 0,
        out_for_delivery: 0,
        delivered: 1,
      });
      assert.deepEqual(sellerB.json.financials, {
        currency: "usd",
        grossSalesCents: 3001,
        platformCommissionCents: 300,
        sellerEarningsCents: 2701,
        paidOrders: 1,
        averageOrderValueCents: 3001,
      });
      assert.deepEqual(
        sellerB.json.recentOrders.map((order) => order.id),
        [fx.orders.o9, fx.orders.o3, fx.orders.o8],
      );
      for (const foreign of [
        fx.orders.o1,
        fx.orders.o2,
        fx.orders.o4,
        fx.orders.o5,
        fx.orders.o6,
        fx.orders.o7,
        "PixelMart UI Kit Pro",
        "PixelMart Landing Templates",
        BUYER_A_EMAIL,
      ]) {
        assert.equal(sellerB.text.includes(foreign), false, `seller B overview leaked ${foreign}`);
      }
    });

    it("computes seller revenue trends and product/category performance for the authenticated seller only", async () => {
      const fx = await seedMarketplace();

      const salesA = await call<SellerSales>("/api/seller/analytics/sales?interval=month", {
        token: sellerAToken,
      });
      assert.equal(salesA.status, 200);
      assert.deepEqual(salesA.json.summary, {
        currency: "usd",
        grossSalesCents: 6000,
        platformCommissionCents: 600,
        sellerEarningsCents: 5400,
        paidOrders: 3,
        averageOrderValueCents: 2000,
      });
      assert.deepEqual(salesA.json.series, [
        {
          bucket: "2026-01",
          grossSalesCents: 4000,
          platformCommissionCents: 400,
          sellerEarningsCents: 3600,
          paidOrders: 2,
        },
        {
          bucket: "2026-02",
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
          paidOrders: 1,
        },
      ]);
      assert.equal(salesA.json.orders.total, 6);
      assert.deepEqual(
        new Set(salesA.json.orders.items.map((order) => order.id)),
        new Set([fx.orders.o1, fx.orders.o2, fx.orders.o4, fx.orders.o5, fx.orders.o6, fx.orders.o7]),
      );
      for (const foreign of [fx.orders.o3, fx.orders.o8, fx.orders.o9, fx.products.p3]) {
        assert.equal(salesA.text.includes(foreign), false, `seller A sales leaked ${foreign}`);
      }

      const salesADay = await call<SellerSales>(
        "/api/seller/analytics/sales?interval=day&limit=2&page=2",
        { token: sellerAToken },
      );
      assert.equal(salesADay.json.orders.total, 6);
      assert.equal(salesADay.json.orders.totalPages, 3);
      assert.deepEqual(
        salesADay.json.orders.items.map((order) => order.id),
        [fx.orders.o6, fx.orders.o2],
      );
      assert.deepEqual(
        salesADay.json.series.map((point) => point.bucket),
        ["2026-01-10", "2026-01-12", "2026-02-05"],
      );

      const productsA = await call<SellerProducts>("/api/seller/analytics/products", {
        token: sellerAToken,
      });
      assert.equal(productsA.status, 200);
      assert.equal(productsA.headers.get("cache-control"), "no-store");
      assert.deepEqual(productsA.json.statusSummary, {
        total: 4,
        approved: 2,
        pending: 0,
        rejected: 1,
        draft: 1,
      });
      assert.equal(productsA.json.total, 4);
      assert.equal(productsA.json.totalPages, 1);
      assert.deepEqual(
        productsA.json.products.map((product) => product.productId),
        [fx.products.p1, fx.products.p2, fx.products.p4, fx.products.p6],
      );
      const p1Stats = productsA.json.products[0];
      assert.equal(p1Stats?.title, "PixelMart UI Kit Pro");
      assert.equal(p1Stats?.status, "approved");
      assert.equal(p1Stats?.priceCents, 2000);
      assert.equal(p1Stats?.paidOrders, 2);
      assert.equal(p1Stats?.grossSalesCents, 4000);
      assert.equal(p1Stats?.platformCommissionCents, 400);
      assert.equal(p1Stats?.sellerEarningsCents, 3600);
      assert.deepEqual(p1Stats?.category, {
        id: fx.categories.uiKits.id,
        name: "UI Kits",
        slug: "ui-kits",
      });
      const p2Stats = productsA.json.products[1];
      assert.equal(p2Stats?.productId, fx.products.p2);
      assert.equal(p2Stats?.paidOrders, 1);
      assert.equal(p2Stats?.grossSalesCents, 2000);
      assert.equal(p2Stats?.platformCommissionCents, 200);
      assert.equal(p2Stats?.sellerEarningsCents, 1800);
      for (const zeroSale of productsA.json.products.slice(2)) {
        assert.equal(zeroSale.paidOrders, 0);
        assert.equal(zeroSale.grossSalesCents, 0);
        assert.equal(zeroSale.platformCommissionCents, 0);
        assert.equal(zeroSale.sellerEarningsCents, 0);
      }
      assert.deepEqual(
        new Set(productsA.json.products.slice(2).map((product) => product.productId)),
        new Set([fx.products.p4, fx.products.p6]),
      );
      assert.deepEqual(productsA.json.categories, [
        {
          categoryId: fx.categories.uiKits.id,
          name: "UI Kits",
          slug: "ui-kits",
          paidOrders: 2,
          grossSalesCents: 4000,
          platformCommissionCents: 400,
          sellerEarningsCents: 3600,
        },
        {
          categoryId: fx.categories.templates.id,
          name: "Templates",
          slug: "templates",
          paidOrders: 1,
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
        },
      ]);
      for (const foreign of [
        fx.products.p3,
        fx.products.p5,
        "PixelMart Developer Toolkit",
        fx.orders.o3,
      ]) {
        assert.equal(productsA.text.includes(foreign), false, `seller A products leaked ${foreign}`);
      }

      // February range: only O4 is paid-like for seller A; O7 is cancelled and excluded.
      const salesAFeb = await call<SellerSales>(
        "/api/seller/analytics/sales?interval=month&from=2026-02-01&to=2026-02-28",
        { token: sellerAToken },
      );
      assert.deepEqual(salesAFeb.json.summary, {
        currency: "usd",
        grossSalesCents: 2000,
        platformCommissionCents: 200,
        sellerEarningsCents: 1800,
        paidOrders: 1,
        averageOrderValueCents: 2000,
      });
      assert.deepEqual(salesAFeb.json.series, [
        {
          bucket: "2026-02",
          grossSalesCents: 2000,
          platformCommissionCents: 200,
          sellerEarningsCents: 1800,
          paidOrders: 1,
        },
      ]);
      assert.equal(salesAFeb.json.orders.total, 2);

      const productsAFeb = await call<SellerProducts>(
        "/api/seller/analytics/products?from=2026-02-01&to=2026-02-28",
        { token: sellerAToken },
      );
      assert.equal(productsAFeb.json.total, 4);
      const febById = new Map(productsAFeb.json.products.map((product) => [product.productId, product]));
      assert.equal(febById.get(fx.products.p1)?.paidOrders, 1);
      assert.equal(febById.get(fx.products.p1)?.grossSalesCents, 2000);
      assert.equal(febById.get(fx.products.p1)?.sellerEarningsCents, 1800);
      assert.equal(febById.get(fx.products.p2)?.paidOrders, 0);
      assert.equal(febById.get(fx.products.p2)?.grossSalesCents, 0);
      assert.deepEqual(
        productsAFeb.json.categories.map((category) => category.categoryId),
        [fx.categories.uiKits.id],
      );

      // Seller B sees only its own product and category performance.
      const productsB = await call<SellerProducts>("/api/seller/analytics/products", {
        token: sellerBToken,
      });
      assert.equal(productsB.status, 200);
      assert.equal(productsB.json.total, 2);
      assert.deepEqual(
        productsB.json.products.map((product) => product.productId),
        [fx.products.p3, fx.products.p5],
      );
      assert.equal(productsB.json.products[0]?.paidOrders, 1);
      assert.equal(productsB.json.products[0]?.grossSalesCents, 3001);
      assert.equal(productsB.json.products[0]?.platformCommissionCents, 300);
      assert.equal(productsB.json.products[0]?.sellerEarningsCents, 2701);
      assert.equal(productsB.json.products[1]?.paidOrders, 0);
      assert.deepEqual(
        productsB.json.categories.map((category) => category.categoryId),
        [fx.categories.developerTools.id],
      );
      for (const foreign of [fx.products.p1, fx.products.p2, fx.products.p4, fx.products.p6]) {
        assert.equal(productsB.text.includes(foreign), false, `seller B products leaked ${foreign}`);
      }
      const salesB = await call<SellerSales>("/api/seller/analytics/sales?interval=month", {
        token: sellerBToken,
      });
      assert.deepEqual(salesB.json.series, [
        {
          bucket: "2026-02",
          grossSalesCents: 3001,
          platformCommissionCents: 300,
          sellerEarningsCents: 2701,
          paidOrders: 1,
        },
      ]);
      assert.deepEqual(
        new Set(salesB.json.orders.items.map((order) => order.id)),
        new Set([fx.orders.o3, fx.orders.o8, fx.orders.o9]),
      );
      for (const foreign of [fx.orders.o1, fx.orders.o2, fx.orders.o4, fx.orders.o5, fx.orders.o6, fx.orders.o7]) {
        assert.equal(salesB.text.includes(foreign), false, `seller B sales leaked ${foreign}`);
      }
    });

    it("prevents cross-seller reads and treats admin seller-analytics access as an empty own scope", async () => {
      const fx = await seedMarketplace();

      const sellerBViewingAScope = await call<SellerProducts>(
        `/api/seller/analytics/products?sellerId=${sellerAId}&ownerId=${sellerAId}`,
        { token: sellerBToken },
      );
      assert.equal(sellerBViewingAScope.status, 200);
      assert.deepEqual(
        sellerBViewingAScope.json.products.map((product) => product.productId),
        [fx.products.p3, fx.products.p5],
      );
      assert.equal(sellerBViewingAScope.text.includes(fx.products.p1), false);
      assert.equal(sellerBViewingAScope.text.includes(fx.products.p2), false);

      const sellerAProducts = await call<SellerProducts>("/api/seller/analytics/products", {
        token: sellerAToken,
      });
      for (const foreignProduct of [fx.products.p3, fx.products.p5]) {
        assert.equal(sellerAProducts.text.includes(foreignProduct), false);
      }

      const adminSellerOverview = await call<SellerOverview>("/api/seller/analytics/overview", {
        token: adminToken,
      });
      assert.equal(adminSellerOverview.status, 200);
      assert.equal(adminSellerOverview.json.products.total, 0);
      assert.equal(adminSellerOverview.json.orders.total, 0);
      assert.equal(adminSellerOverview.json.financials.grossSalesCents, 0);
      assert.deepEqual(adminSellerOverview.json.recentOrders, []);
      assert.equal(adminSellerOverview.text.includes(fx.orders.o1), false);
      assert.equal(adminSellerOverview.text.includes(fx.orders.o3), false);

      const adminSellerExport = await call<string>("/api/seller/analytics/export?dataset=orders", {
        token: adminToken,
      });
      assert.equal(adminSellerExport.status, 200);
      assert.equal(adminSellerExport.headers.get("x-export-row-count"), "0");
      assert.equal(adminSellerExport.text.includes(fx.orders.o1), false);
      assert.equal(adminSellerExport.text.includes(fx.orders.o3), false);
    });
  });

  describe("4. Buyer insights (own data only)", () => {
    it("returns own spending summary, order history, categories, trend, wishlist summary, and recent orders", async () => {
      const fx = await seedMarketplace();
      const productIds = [
        fx.products.p1,
        fx.products.p2,
        fx.products.p3,
        fx.products.p4,
        fx.products.p5,
        fx.products.p6,
      ];
      for (const productId of productIds) await addWishlist(buyerAToken, productId);
      for (const [index, productId] of productIds.entries()) {
        const day = String(index + 5).padStart(2, "0");
        await db.collection("wishlist").updateOne(
          { userId: new ObjectId(buyerAId), productId: new ObjectId(productId) },
          { $set: { createdAt: new Date(`2026-01-${day}T08:00:00.000Z`) } },
        );
      }

      const res = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerAToken,
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.json.interval, "month");
      assert.deepEqual(res.json.range, { from: null, to: null });
      assert.deepEqual(res.json.summary, {
        currency: "usd",
        totalOrders: 3,
        successfulPurchases: 2,
        totalSpendingCents: 5001,
        averageOrderValueCents: 2501,
        pendingOrders: 0,
        failedOrders: 0,
        cancelledOrders: 1,
        expiredOrders: 0,
      });
      assert.deepEqual(res.json.statusDistribution, [
        { status: "pending", count: 0 },
        { status: "paid", count: 1 },
        { status: "failed", count: 0 },
        { status: "cancelled", count: 1 },
        { status: "expired", count: 0 },
        { status: "shipped", count: 0 },
        { status: "out_for_delivery", count: 0 },
        { status: "delivered", count: 1 },
      ]);
      assert.deepEqual(res.json.spendingSeries, [
        { bucket: "2026-01", spendingCents: 2000, paidOrders: 1 },
        { bucket: "2026-02", spendingCents: 3001, paidOrders: 1 },
      ]);
      assert.deepEqual(res.json.categories, [
        {
          categoryId: fx.categories.developerTools.id,
          name: "Developer Tools",
          slug: "developer-tools",
          paidOrders: 1,
          spendingCents: 3001,
        },
        {
          categoryId: fx.categories.uiKits.id,
          name: "UI Kits",
          slug: "ui-kits",
          paidOrders: 1,
          spendingCents: 2000,
        },
      ]);

      assert.equal(res.json.wishlist.total, 6);
      assert.deepEqual(
        res.json.wishlist.recent.map((item) => item.productId),
        [fx.products.p6, fx.products.p5, fx.products.p4, fx.products.p3, fx.products.p2],
      );
      const newestWish = res.json.wishlist.recent[0];
      assert.deepEqual(Object.keys(newestWish ?? {}).sort(), [
        "addedAt",
        "categoryName",
        "priceCents",
        "productId",
        "slug",
        "status",
        "title",
      ]);
      assert.equal(newestWish?.title, "PixelMart Rejected Pack");
      assert.equal(newestWish?.priceCents, 800);
      assert.equal(newestWish?.status, "rejected");
      assert.equal(newestWish?.categoryName, "UI Kits");
      assert.equal(newestWish?.addedAt, "2026-01-10T08:00:00.000Z");
      assert.equal(typeof newestWish?.slug, "string");

      assert.deepEqual(
        res.json.recentOrders.map((order) => order.id),
        [fx.orders.o3, fx.orders.o7, fx.orders.o1],
      );
      assert.deepEqual(Object.keys(res.json.recentOrders[0] ?? {}).sort(), [
        "amountCents",
        "createdAt",
        "id",
        "product",
        "status",
      ]);
      assert.equal(res.json.recentOrders[0]?.status, "delivered");
      assert.equal(res.json.recentOrders[0]?.amountCents, 3001);
      assert.equal(res.json.recentOrders[0]?.createdAt, "2026-02-03T09:00:00.000Z");
      assert.deepEqual(res.json.recentOrders[0]?.product, {
        id: fx.products.p3,
        title: "PixelMart Developer Toolkit",
        slug: "pixelmart-developer-toolkit",
      });
      assert.equal(res.json.recentOrders[1]?.status, "cancelled");
      assert.equal(res.json.recentOrders[1]?.amountCents, 1000);
      assert.equal(res.json.recentOrders[2]?.status, "paid");
      assert.equal(res.json.recentOrders[2]?.amountCents, 2000);

      // No internal financial splits, seller/buyer identifiers, payment secrets, or other buyers' rows.
      const raw = res.text.toLowerCase();
      for (const needle of [
        "commission",
        "sellershare",
        "sellerearnings",
        "sellerid",
        "buyerid",
        "stripe",
        "ai_api_key",
        "groq",
        buyerAId,
        buyerBId,
        buyerAToken,
        BUYER_A_EMAIL,
        fx.orders.o2,
        fx.orders.o4,
        fx.orders.o5,
        fx.orders.o6,
        fx.orders.o8,
        fx.orders.o9,
      ]) {
        assert.equal(raw.includes(needle.toLowerCase()), false, `buyer analytics leaked ${needle}`);
      }
    });

    it("scopes buyer insights to the session owner and ignores buyerId overrides", async () => {
      const fx = await seedMarketplace();

      const buyerA = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerAToken,
      });
      assert.equal(buyerA.status, 200);
      assert.equal(buyerA.json.summary.totalSpendingCents, 5001);
      const buyerAOverride = await call<BuyerOverview>(
        `/api/buyer/analytics/overview?buyerId=${buyerBId}&userId=${buyerBId}&role=admin`,
        { token: buyerAToken },
      );
      assert.deepEqual(buyerAOverride.json.summary, buyerA.json.summary);
      assert.deepEqual(buyerAOverride.json.recentOrders, buyerA.json.recentOrders);
      assert.equal(buyerAOverride.text.includes(fx.orders.o2), false);

      const buyerB = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerBToken,
      });
      assert.equal(buyerB.status, 200);
      assert.equal(buyerB.json.summary.totalOrders, 3);
      assert.equal(buyerB.json.summary.successfulPurchases, 1);
      assert.equal(buyerB.json.summary.totalSpendingCents, 2000);
      assert.equal(buyerB.json.summary.averageOrderValueCents, 2000);
      assert.equal(buyerB.json.summary.pendingOrders, 1);
      assert.equal(buyerB.json.summary.expiredOrders, 1);
      assert.deepEqual(buyerB.json.spendingSeries, [
        { bucket: "2026-01", spendingCents: 2000, paidOrders: 1 },
      ]);
      assert.deepEqual(buyerB.json.categories, [
        {
          categoryId: fx.categories.templates.id,
          name: "Templates",
          slug: "templates",
          paidOrders: 1,
          spendingCents: 2000,
        },
      ]);
      assert.deepEqual(
        buyerB.json.recentOrders.map((order) => order.id),
        [fx.orders.o8, fx.orders.o2, fx.orders.o5],
      );
      assert.deepEqual(buyerB.json.wishlist, { total: 0, recent: [] });
      for (const foreign of [fx.orders.o1, fx.orders.o3, fx.orders.o7]) {
        assert.equal(buyerB.text.includes(foreign), false, `buyer B leaked ${foreign}`);
      }

      const buyerC = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerCToken,
      });
      assert.equal(buyerC.status, 200);
      assert.equal(buyerC.json.summary.successfulPurchases, 1);
      assert.equal(buyerC.json.summary.totalSpendingCents, 2000);
      assert.equal(buyerC.json.summary.pendingOrders, 1);
      assert.equal(buyerC.json.summary.failedOrders, 1);
      assert.deepEqual(
        buyerC.json.recentOrders.map((order) => order.id),
        [fx.orders.o9, fx.orders.o4, fx.orders.o6],
      );
      assert.deepEqual(
        buyerC.json.categories.map((category) => category.categoryId),
        [fx.categories.uiKits.id],
      );
    });

    it("applies date ranges and returns truthful empty states for quiet or brand-new accounts", async () => {
      const fx = await seedMarketplace();

      const february = await call<BuyerOverview>(
        "/api/buyer/analytics/overview?interval=day&from=2026-02-01&to=2026-02-28",
        { token: buyerAToken },
      );
      assert.equal(february.status, 200);
      assert.equal(february.json.interval, "day");
      assert.deepEqual(february.json.range, { from: "2026-02-01", to: "2026-02-28" });
      assert.deepEqual(february.json.summary, {
        currency: "usd",
        totalOrders: 2,
        successfulPurchases: 1,
        totalSpendingCents: 3001,
        averageOrderValueCents: 3001,
        pendingOrders: 0,
        failedOrders: 0,
        cancelledOrders: 1,
        expiredOrders: 0,
      });
      assert.deepEqual(february.json.spendingSeries, [
        { bucket: "2026-02-03", spendingCents: 3001, paidOrders: 1 },
      ]);
      assert.deepEqual(february.json.categories, [
        {
          categoryId: fx.categories.developerTools.id,
          name: "Developer Tools",
          slug: "developer-tools",
          paidOrders: 1,
          spendingCents: 3001,
        },
      ]);
      assert.deepEqual(
        february.json.recentOrders.map((order) => order.id),
        [fx.orders.o3, fx.orders.o7],
      );

      const emptyRange = await call<BuyerOverview>(
        "/api/buyer/analytics/overview?from=2025-01-01&to=2025-12-31",
        { token: buyerAToken },
      );
      assert.equal(emptyRange.status, 200);
      assert.deepEqual(emptyRange.json.summary, {
        currency: "usd",
        totalOrders: 0,
        successfulPurchases: 0,
        totalSpendingCents: 0,
        averageOrderValueCents: 0,
        pendingOrders: 0,
        failedOrders: 0,
        cancelledOrders: 0,
        expiredOrders: 0,
      });
      assert.equal(
        emptyRange.json.statusDistribution.reduce((sum, row) => sum + row.count, 0),
        0,
      );
      assert.deepEqual(emptyRange.json.spendingSeries, []);
      assert.deepEqual(emptyRange.json.categories, []);
      assert.deepEqual(emptyRange.json.recentOrders, []);

      const fresh = await call<BuyerOverview>("/api/buyer/analytics/overview", {
        token: buyerDToken,
      });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.json.summary.totalOrders, 0);
      assert.equal(fresh.json.summary.successfulPurchases, 0);
      assert.equal(fresh.json.summary.totalSpendingCents, 0);
      assert.equal(fresh.json.summary.averageOrderValueCents, 0);
      assert.deepEqual(fresh.json.spendingSeries, []);
      assert.deepEqual(fresh.json.categories, []);
      assert.deepEqual(fresh.json.wishlist, { total: 0, recent: [] });
      assert.deepEqual(fresh.json.recentOrders, []);
      assert.equal(fresh.json.statusDistribution.every((row) => row.count === 0), true);
    });
  });

  describe("5. CSV exports, formula-injection hardening, and bounded output", () => {
    it("exports authorized admin sales, orders, products, and category CSVs with safe headers and filenames", async () => {
      const fx = await seedMarketplace();
      const exportUrl = (dataset: string, extra = "") =>
        `/api/admin/analytics/export?dataset=${dataset}&from=2026-01-01&to=2026-01-31${extra}`;

      // Sales export: monthly buckets, January paid orders only (O1 + O2 = 4000 cents).
      const salesRes = await call<string>(exportUrl("sales", "&interval=month"), {
        token: adminToken,
      });
      assert.equal(salesRes.status, 200);
      assert.equal(salesRes.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.equal(
        salesRes.headers.get("content-disposition"),
        'attachment; filename="pixelmart-admin-sales-2026-01-01_2026-01-31.csv"',
      );
      assert.equal(salesRes.headers.get("cache-control"), "no-store");
      assert.equal(salesRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(salesRes.headers.get("x-export-row-count"), "1");
      assert.equal(salesRes.headers.get("x-export-row-limit"), "1000");
      assert.deepEqual(parseCsv(salesRes.text), [
        [
          "Bucket (UTC)",
          "Gross Sales (USD)",
          "Platform Commission (USD)",
          "Seller Earnings (USD)",
          "Paid Orders",
        ],
        ["2026-01", "40.00", "4.00", "36.00", "2"],
      ]);

      // Orders export: all statuses in range, newest first, amounts from persisted splits.
      const ordersRes = await call<string>(exportUrl("orders"), { token: adminToken });
      assert.equal(ordersRes.status, 200);
      assert.equal(
        ordersRes.headers.get("content-disposition"),
        'attachment; filename="pixelmart-admin-orders-2026-01-01_2026-01-31.csv"',
      );
      assert.equal(ordersRes.headers.get("x-export-row-count"), "4");
      const orderRows = parseCsv(ordersRes.text);
      assert.deepEqual(orderRows[0], [
        "Order ID",
        "Created At (UTC)",
        "Status",
        "Product",
        "Category",
        "Amount (USD)",
        "Platform Commission (USD)",
        "Seller Earnings (USD)",
      ]);
      assert.equal(orderRows[1]?.[0], fx.orders.o6);
      assert.equal(orderRows[2]?.[0], fx.orders.o2);
      assert.deepEqual(orderRows[2], [
        fx.orders.o2,
        "2026-01-12T09:00:00.000Z",
        "shipped",
        "PixelMart Landing Templates",
        "Templates",
        "20.00",
        "2.00",
        "18.00",
      ]);
      assert.equal(orderRows[3]?.[0], fx.orders.o5);
      assert.equal(orderRows[4]?.[0], fx.orders.o1);
      assert.equal(orderRows[4]?.[5], "20.00");

      // Products export: ranked paid products in range; failed/cancelled orders ignored.
      const productsRes = await call<string>(exportUrl("products"), { token: adminToken });
      assert.equal(productsRes.status, 200);
      assert.equal(productsRes.headers.get("x-export-row-count"), "2");
      const productRows = parseCsv(productsRes.text);
      assert.deepEqual(productRows[0], [
        "Product ID",
        "Title",
        "Slug",
        "Status",
        "Category",
        "Paid Orders",
        "Gross Sales (USD)",
        "Platform Commission (USD)",
        "Seller Earnings (USD)",
      ]);
      const productByTitle = new Map(productRows.slice(1).map((row) => [row[1], row]));
      assert.deepEqual(productByTitle.get("PixelMart UI Kit Pro"), [
        fx.products.p1,
        "PixelMart UI Kit Pro",
        "pixelmart-ui-kit-pro",
        "approved",
        "UI Kits",
        "1",
        "20.00",
        "2.00",
        "18.00",
      ]);
      assert.deepEqual(productByTitle.get("PixelMart Landing Templates"), [
        fx.products.p2,
        "PixelMart Landing Templates",
        "pixelmart-landing-templates",
        "approved",
        "Templates",
        "1",
        "20.00",
        "2.00",
        "18.00",
      ]);

      // Category export: aggregated from category lookup with safe persisted names.
      const categoriesRes = await call<string>(exportUrl("categories"), { token: adminToken });
      assert.equal(categoriesRes.status, 200);
      assert.equal(categoriesRes.headers.get("x-export-row-count"), "2");
      const categoryRows = parseCsv(categoriesRes.text);
      assert.deepEqual(categoryRows[0], [
        "Category ID",
        "Category",
        "Slug",
        "Paid Orders",
        "Gross Sales (USD)",
        "Platform Commission (USD)",
        "Seller Earnings (USD)",
      ]);
      const categoryByName = new Map(categoryRows.slice(1).map((row) => [row[1], row]));
      assert.equal(categoryByName.get("UI Kits")?.[0], fx.categories.uiKits.id);
      assert.equal(categoryByName.get("UI Kits")?.[4], "20.00");
      assert.equal(categoryByName.get("Templates")?.[5], "2.00");

      // Unranged export uses the deterministic all-time filename and full row set.
      const allTime = await call<string>("/api/admin/analytics/export?dataset=orders", {
        token: adminToken,
      });
      assert.equal(allTime.status, 200);
      assert.equal(
        allTime.headers.get("content-disposition"),
        'attachment; filename="pixelmart-admin-orders-all-time.csv"',
      );
      assert.equal(allTime.headers.get("x-export-row-count"), "9");

      // Empty range still returns a valid header-only CSV.
      const empty = await call<string>(
        "/api/admin/analytics/export?dataset=sales&interval=month&from=2025-01-01&to=2025-01-31",
        { token: adminToken },
      );
      assert.equal(empty.status, 200);
      assert.equal(empty.headers.get("x-export-row-count"), "0");
      assert.equal(parseCsv(empty.text).length, 1);
    });

    it("scopes seller CSV exports to the authenticated seller only", async () => {
      const fx = await seedMarketplace();

      const salesA = await call<string>(
        "/api/seller/analytics/export?dataset=sales&interval=month",
        { token: sellerAToken },
      );
      assert.equal(salesA.status, 200);
      assert.equal(salesA.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.equal(
        salesA.headers.get("content-disposition"),
        'attachment; filename="pixelmart-seller-sales-all-time.csv"',
      );
      assert.equal(salesA.headers.get("cache-control"), "no-store");
      assert.equal(salesA.headers.get("x-export-row-count"), "2");
      assert.deepEqual(parseCsv(salesA.text).slice(1), [
        ["2026-01", "40.00", "4.00", "36.00", "2"],
        ["2026-02", "20.00", "2.00", "18.00", "1"],
      ]);

      const ordersA = await call<string>(
        "/api/seller/analytics/export?dataset=orders&from=2026-02-01&to=2026-02-28",
        { token: sellerAToken },
      );
      assert.equal(ordersA.status, 200);
      assert.equal(
        ordersA.headers.get("content-disposition"),
        'attachment; filename="pixelmart-seller-orders-2026-02-01_2026-02-28.csv"',
      );
      assert.equal(ordersA.headers.get("x-export-row-count"), "2");
      const febRowsA = parseCsv(ordersA.text);
      assert.deepEqual(febRowsA.slice(1).map((row) => row[0]), [fx.orders.o4, fx.orders.o7]);
      for (const foreign of [fx.orders.o3, fx.orders.o8, fx.orders.o9, fx.products.p3, "Developer Toolkit"]) {
        assert.equal(ordersA.text.includes(foreign), false, `seller A export leaked ${foreign}`);
      }

      const productsA = await call<string>("/api/seller/analytics/export?dataset=products", {
        token: sellerAToken,
      });
      assert.equal(productsA.status, 200);
      assert.equal(productsA.headers.get("x-export-row-count"), "4");
      const productRowsA = parseCsv(productsA.text);
      const productTitlesA = productRowsA.slice(1).map((row) => row[1]);
      for (const own of [
        "PixelMart UI Kit Pro",
        "PixelMart Landing Templates",
        "PixelMart Draft Notes",
        "PixelMart Rejected Pack",
      ]) {
        assert.equal(productTitlesA.includes(own), true);
      }
      for (const foreign of [
        "PixelMart Developer Toolkit",
        "PixelMart Pending Pack",
        fx.products.p3,
        fx.products.p5,
      ]) {
        assert.equal(productsA.text.includes(foreign), false, `seller A export leaked ${foreign}`);
      }
      const draftRow = productRowsA.find((row) => row[0] === fx.products.p4);
      assert.deepEqual(draftRow?.slice(1, 6), [
        "PixelMart Draft Notes",
        "pixelmart-draft-notes",
        "draft",
        "5.00",
        "UI Kits",
      ]);
      assert.deepEqual(draftRow?.slice(6, 10), ["0", "0.00", "0.00", "0.00"]);

      // Seller B's exports contain only Seller B's rows, and query overrides are ignored.
      const productsB = await call<string>(
        `/api/seller/analytics/export?dataset=products&sellerId=${sellerAId}`,
        { token: sellerBToken },
      );
      assert.equal(productsB.status, 200);
      assert.equal(productsB.headers.get("x-export-row-count"), "2");
      assert.equal(productsB.text.includes(fx.products.p3), true);
      assert.equal(productsB.text.includes(fx.products.p5), true);
      for (const foreign of [
        fx.products.p1,
        fx.products.p2,
        fx.products.p4,
        fx.products.p6,
        "PixelMart UI Kit Pro",
      ]) {
        assert.equal(productsB.text.includes(foreign), false, `seller B export leaked ${foreign}`);
      }

      const ordersB = await call<string>("/api/seller/analytics/export?dataset=orders", {
        token: sellerBToken,
      });
      assert.equal(ordersB.headers.get("x-export-row-count"), "3");
      assert.deepEqual(
        parseCsv(ordersB.text)
          .slice(1)
          .map((row) => row[0]),
        [fx.orders.o9, fx.orders.o3, fx.orders.o8],
      );
      assert.equal(ordersB.text.includes(fx.orders.o1), false);
    });

    it("scopes buyer CSV exports and marks only paid-like orders as counted spending", async () => {
      const fx = await seedMarketplace();

      const ordersA = await call<string>("/api/buyer/analytics/export?dataset=orders", {
        token: buyerAToken,
      });
      assert.equal(ordersA.status, 200);
      assert.equal(ordersA.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.equal(
        ordersA.headers.get("content-disposition"),
        'attachment; filename="pixelmart-buyer-orders-all-time.csv"',
      );
      assert.equal(ordersA.headers.get("cache-control"), "no-store");
      assert.equal(ordersA.headers.get("x-content-type-options"), "nosniff");
      assert.equal(ordersA.headers.get("x-export-row-count"), "3");
      assert.equal(ordersA.headers.get("x-export-row-limit"), "1000");
      const orderRows = parseCsv(ordersA.text);
      assert.deepEqual(orderRows[0], [
        "Order ID",
        "Created At (UTC)",
        "Status",
        "Product",
        "Amount (USD)",
        "Counted As Spending",
      ]);
      assert.deepEqual(orderRows.slice(1), [
        [fx.orders.o3, "2026-02-03T09:00:00.000Z", "delivered", "PixelMart Developer Toolkit", "30.01", "yes"],
        [fx.orders.o7, "2026-02-01T09:00:00.000Z", "cancelled", "PixelMart Landing Templates", "10.00", "no"],
        [fx.orders.o1, "2026-01-10T09:00:00.000Z", "paid", "PixelMart UI Kit Pro", "20.00", "yes"],
      ]);

      // No internal financial fields or other buyers' order ids appear in buyer CSV output.
      const lower = ordersA.text.toLowerCase();
      for (const needle of [
        "commission",
        "sellershare",
        "sellerearnings",
        "sellerid",
        "buyerid",
        "stripe",
        "buyer_a@phase11.test",
        buyerAId,
        fx.orders.o2,
        fx.orders.o4,
        fx.orders.o5,
        fx.orders.o6,
        fx.orders.o8,
        fx.orders.o9,
      ]) {
        assert.equal(lower.includes(needle.toLowerCase()), false, `buyer CSV leaked ${needle}`);
      }

      const spendingB = await call<string>(
        "/api/buyer/analytics/export?dataset=spending&interval=month",
        { token: buyerBToken },
      );
      assert.equal(spendingB.status, 200);
      assert.equal(
        spendingB.headers.get("content-disposition"),
        'attachment; filename="pixelmart-buyer-spending-all-time.csv"',
      );
      assert.equal(spendingB.headers.get("x-export-row-count"), "1");
      assert.deepEqual(parseCsv(spendingB.text), [
        ["Bucket (UTC)", "Spending (USD)", "Paid Purchases"],
        ["2026-01", "20.00", "1"],
      ]);
      assert.equal(spendingB.text.includes(fx.orders.o1), false);
      assert.equal(spendingB.text.includes(fx.orders.o3), false);

      // Empty/export for a brand-new buyer still emits only headers with zero rows.
      const fresh = await call<string>("/api/buyer/analytics/export?dataset=orders", {
        token: buyerDToken,
      });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.headers.get("x-export-row-count"), "0");
      assert.equal(parseCsv(fresh.text).length, 1);

      // Overriding ids in the query string cannot redirect export scope.
      const override = await call<string>(
        `/api/buyer/analytics/export?dataset=orders&buyerId=${buyerBId}&userId=${buyerBId}`,
        { token: buyerAToken },
      );
      assert.equal(override.status, 200);
      assert.equal(override.headers.get("x-export-row-count"), "3");
      assert.equal(override.text.includes(fx.orders.o2), false);
    });

    it("neutralizes spreadsheet formula injection in exported product titles without breaking CSV structure", async () => {
      const fx = await seedMarketplace();
      await db.collection("products").updateOne(
        { _id: new ObjectId(fx.products.p1) },
        {
          $set: {
            title: '=HYPERLINK("http://evil.invalid","Click")\nSecond line',
            slug: "@SUM(1,2)",
          },
        },
      );

      const res = await call<string>("/api/buyer/analytics/export?dataset=orders", {
        token: buyerAToken,
      });
      assert.equal(res.status, 200);
      const rows = parseCsv(res.text);
      const p1Row = rows.find((row) => row[0] === fx.orders.o1);
      assert.ok(p1Row, "p1 order row missing from export");
      // Formula trigger neutralized with a leading apostrophe, newlines preserved inside
      // a quoted cell so they cannot start a new record.
      assert.equal(
        p1Row[3],
        "'=HYPERLINK(\"http://evil.invalid\",\"Click\")\nSecond line",
      );
      assert.equal(rows.length, 4);
      assert.equal(res.headers.get("x-export-row-count"), "3");
      assert.ok(res.text.includes('"\'=HYPERLINK(""http://evil.invalid"",""Click"")\nSecond line"'));

      const sellerExport = await call<string>("/api/seller/analytics/export?dataset=products", {
        token: sellerAToken,
      });
      assert.equal(sellerExport.status, 200);
      const sellerRows = parseCsv(sellerExport.text);
      const productRow = sellerRows.find((row) => row[0] === fx.products.p1);
      assert.ok(productRow, "p1 product row missing from seller export");
      assert.equal(productRow[1], "'=HYPERLINK(\"http://evil.invalid\",\"Click\")\nSecond line");
      assert.equal(productRow[2], "'@SUM(1,2)");

      const adminExport = await call<string>("/api/admin/analytics/export?dataset=categories", {
        token: adminToken,
      });
      assert.equal(adminExport.status, 200);
      assert.equal(adminExport.headers.get("content-type"), "text/csv; charset=utf-8");
      // Raw cells never begin with an unescaped formula character after a delimiter/newline.
      for (const line of sellerExport.text.split("\r\n").slice(1)) {
        if (!line) continue;
        assert.equal(/^[=+\-@]/.test(line), false);
      }
    });

    it("sanitizes CSV cells and filenames as pure helpers", () => {
      assert.equal(csvMod.sanitizeCsvCell(null), "");
      assert.equal(csvMod.sanitizeCsvCell(undefined), "");
      assert.equal(csvMod.sanitizeCsvCell(42), "42");
      assert.equal(csvMod.sanitizeCsvCell(Number.NaN), "");
      assert.equal(csvMod.sanitizeCsvCell(Number.POSITIVE_INFINITY), "");
      assert.equal(csvMod.sanitizeCsvCell(true), "true");
      assert.equal(csvMod.sanitizeCsvCell(new Date("2026-01-10T09:00:00.000Z")), "2026-01-10T09:00:00.000Z");
      assert.equal(csvMod.sanitizeCsvCell("a\u0000b\u0000c"), "abc");
      assert.equal(csvMod.sanitizeCsvCell("line1\r\nline2\rline3"), "line1\nline2\nline3");
      assert.equal(csvMod.sanitizeCsvCell("x".repeat(600)).length, 500);

      for (const dangerous of [
        "=1+1",
        "+1",
        "-1",
        "@SUM(A1:A2)",
        "  =CMD()",
        "\t=1",
        "\r=1",
        "\n=1",
      ]) {
        const sanitized = csvMod.sanitizeCsvCell(dangerous);
        assert.equal(sanitized.startsWith("'"), true, `${JSON.stringify(dangerous)} must be escaped`);
        assert.equal(sanitized.slice(1), dangerous.replace(/\r\n?/g, "\n"));
      }
      assert.equal(csvMod.sanitizeCsvCell("Plain product title"), "Plain product title");
      assert.equal(csvMod.sanitizeCsvCell("100% Cotton = Soft"), "100% Cotton = Soft");

      const csv = csvMod.toCsv(
        ["a,b", "=x"],
        [
          ['he said "hi"', "=SUM(1,2)", "  padded  "],
          ["line1\nline2", "a\u0000b", 7],
        ],
      );
      assert.equal(
        csv,
        '"a,b",\'=x\r\n"he said ""hi""","\'=SUM(1,2)","  padded  "\r\n"line1\nline2",ab,7\r\n',
      );

      assert.equal(csvMod.centsToCsvAmount(2000), "20.00");
      assert.equal(csvMod.centsToCsvAmount(3001), "30.01");
      assert.equal(csvMod.centsToCsvAmount(0), "0.00");
      assert.equal(csvMod.centsToCsvAmount(-100), "0.00");
      assert.equal(csvMod.centsToCsvAmount(Number.NaN), "0.00");
      assert.equal(csvMod.centsToCsvAmount(12.9), "0.13");

      assert.equal(
        csvMod.buildExportFilename("admin/../sales", { fromKey: "2026-01-01", toKey: "2026-01-31" }),
        "pixelmart-adminsales-2026-01-01_2026-01-31.csv",
      );
      assert.equal(
        csvMod.buildExportFilename("seller-orders", { fromKey: "2026-01-01", toKey: null }),
        "pixelmart-seller-orders-from-2026-01-01.csv",
      );
      assert.equal(
        csvMod.buildExportFilename("buyer-orders", { fromKey: null, toKey: "2026-01-31" }),
        "pixelmart-buyer-orders-to-2026-01-31.csv",
      );
      assert.equal(
        csvMod.buildExportFilename("buyer-spending", { fromKey: null, toKey: null }),
        "pixelmart-buyer-spending-all-time.csv",
      );
    });
  });

  describe("6. Scoped caching utility and schema guards", () => {
    it("builds owner- and scope-specific cache keys independent of parameter order", () => {
      const keyA = cacheMod.analyticsCacheKey("seller", "seller-a", "sales", {
        page: 1,
        limit: 20,
        interval: "month",
      });
      const keyReordered = cacheMod.analyticsCacheKey("seller", "seller-a", "sales", {
        interval: "month",
        limit: 20,
        page: 1,
      });
      const keyOtherOwner = cacheMod.analyticsCacheKey("seller", "seller-b", "sales", {
        page: 1,
        limit: 20,
        interval: "month",
      });
      const keyOtherScope = cacheMod.analyticsCacheKey("buyer", "seller-a", "sales", {
        page: 1,
        limit: 20,
        interval: "month",
      });
      const keyOtherResource = cacheMod.analyticsCacheKey("seller", "seller-a", "products", {
        page: 1,
        limit: 20,
        interval: "month",
      });
      assert.equal(keyA, keyReordered);
      assert.equal(keyA.includes("seller:seller-a:sales"), true);
      assert.notEqual(keyA, keyOtherOwner);
      assert.notEqual(keyA, keyOtherScope);
      assert.notEqual(keyA, keyOtherResource);
    });

    it("enforces TTL expiry, clone isolation, LRU-style eviction, and disabled mode", () => {
      let now = 1_000;
      const cache = cacheMod.createAnalyticsCache({
        ttlMs: 1_000,
        maxEntries: 2,
        now: () => now,
      });

      const input = { total: 1, nested: { currency: "usd" } };
      cache.set("k1", input);
      // Mutating the caller's object after caching must not alter the cached value.
      input.total = 99;
      input.nested.currency = "eur";
      assert.equal(cache.size, 1);

      const firstRead = cache.get<{ total: number; nested: { currency: string } }>("k1");
      assert.deepEqual(firstRead, { total: 1, nested: { currency: "usd" } });
      firstRead!.total = 500;
      firstRead!.nested.currency = "gbp";
      // Mutating a returned value must not alter the cached value.
      assert.deepEqual(cache.get("k1"), { total: 1, nested: { currency: "usd" } });

      // Fill capacity, then read k1 to refresh its recency so k2 becomes oldest.
      cache.set("k2", { total: 2 });
      assert.equal(cache.get<{ total: number }>("k1")?.total, 1);
      cache.set("k3", { total: 3 });
      assert.equal(cache.get("k2"), null);
      assert.equal(cache.get<{ total: number }>("k1")?.total, 1);
      assert.equal(cache.get<{ total: number }>("k3")?.total, 3);
      assert.equal(cache.size, 2);

      // TTL boundary: still valid at 999ms, expired exactly at 1000ms.
      now = 1_999;
      assert.equal(cache.get<{ total: number }>("k1")?.total, 1);
      now = 2_000;
      assert.equal(cache.get("k1"), null);
      assert.equal(cache.size, 1);
      assert.equal(cache.get<{ total: number }>("k3"), null);
      assert.equal(cache.size, 0);

      const disabled = cacheMod.createAnalyticsCache({ ttlMs: 0, maxEntries: 10 });
      disabled.set("anything", { total: 1 });
      assert.equal(disabled.size, 0);
      assert.equal(disabled.get("anything"), null);
    });

    it("keeps the shared analytics cache disabled under NODE_ENV=test", async () => {
      const fx = await seedMarketplace();
      assert.equal(cacheMod.analyticsCache.size, 0);
      const first = await call<AdminSales>("/api/admin/analytics/sales?interval=month", {
        token: adminToken,
      });
      assert.equal(first.status, 200);
      assert.equal(first.json.summary.grossSalesCents, 9001);
      // Test runs bypass caching so freshly persisted data is always observed.
      assert.equal(cacheMod.analyticsCache.size, 0);

      // Inserting another paid order is reflected on the very next request.
      const extra = await call<{ order?: { _id?: string } }>("/api/buyer/orders", {
        method: "POST",
        token: buyerDToken,
        body: { productId: fx.products.p1, quantity: 1 },
      });
      assert.equal(extra.status, 201);
      await db.collection("orders").updateOne(
        { _id: new ObjectId(extra.json.order?._id) },
        { $set: { status: "paid", createdAt: new Date("2026-03-01T10:00:00.000Z") } },
      );
      const second = await call<AdminSales>("/api/admin/analytics/sales?interval=month", {
        token: adminToken,
      });
      assert.equal(second.json.summary.grossSalesCents, 11001);
      assert.equal(second.json.summary.paidOrders, 5);
      assert.deepEqual(
        second.json.series.map((point) => point.bucket),
        ["2026-01", "2026-02", "2026-03"],
      );
      assert.equal(cacheMod.analyticsCache.size, 0);
    });

    it("rejects malformed query types and accepts boundary values", async () => {
      const boundary = await call<AdminSales>(
        "/api/admin/analytics/sales?from=2024-02-29&to=2024-02-29&interval=day&limit=50&page=1",
        { token: adminToken },
      );
      assert.equal(boundary.status, 200);
      assert.equal(boundary.json.interval, "day");
      assert.equal(boundary.json.orders.limit, 50);
      assert.equal(boundary.json.orders.page, 1);
      assert.deepEqual(boundary.json.range, { from: "2024-02-29", to: "2024-02-29" });

      const invalidRequests: Array<[string, string]> = [
        ["admin", "/api/admin/analytics/overview?from=2026-01-01&from=2026-01-02"],
        ["admin", "/api/admin/analytics/sales?limit=-1"],
        ["admin", "/api/admin/analytics/sales?page=abc"],
        ["admin", "/api/admin/analytics/products?page=0"],
        ["admin", "/api/admin/analytics/export?dataset=sales&interval=year&from=2026-01-01&to=2026-01-31"],
        ["buyer", "/api/buyer/analytics/export?from=2026-02-30"],
      ];
      for (const [scope, url] of invalidRequests) {
        const token = scope === "admin" ? adminToken : buyerAToken;
        const res = await call<{ code?: string }>(url, { token });
        assert.equal(res.status, 400, `${url} must fail validation`);
        assert.equal(res.json.code, "VALIDATION_ERROR");
      }
    });
  });

  // __PART6__
});
