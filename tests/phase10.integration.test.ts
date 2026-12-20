process.env.NODE_ENV = "test";
process.env.CLIENT_ORIGINS = "http://localhost:3000,http://127.0.0.1:4000";
process.env.MONGODB_DB = "pixelmart_phase10_test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.RATE_LIMIT_MAX = "10000";
process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";
// AI disabled with no real key by default; tests inject mock/local providers.
process.env.AI_ENABLED = "false";
process.env.AI_PROVIDER = "groq";
process.env.AI_MODEL = "openai/gpt-oss-20b";
process.env.AI_MAX_CANDIDATES = "5";
process.env.AI_TIMEOUT_MS = "250";
process.env.RECOMMENDATION_CACHE_TTL_MS = "60000";
process.env.RECOMMENDATION_RATE_LIMIT_MAX = "5";
process.env.RECOMMENDATION_RATE_LIMIT_WINDOW_MS = "60000";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Express } from "express";
import { ObjectId, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import type {
  AiRankingInput,
  RecommendationRankingProvider,
} from "../src/services/ai/recommendation-provider.js";

let mongo: MongoMemoryServer;
let db: Db;
let server: Server;
let baseUrl: string;
let tempUploadDir: string;

let ensureIndexes: (database: Db) => Promise<void>;
let ensureDefaultCategories: (database: Db) => Promise<void>;
let initAuth: () => void;
let createApp: () => Express;
let closeDb: () => Promise<void>;
let setProviderOverride: (provider: RecommendationRankingProvider | null | undefined) => void;
let resolveProvider: () => RecommendationRankingProvider | null;
let getConfiguredProvider: () => RecommendationRankingProvider | null;
let resetConfiguredProvider: () => void;
let createGroqProvider: typeof import("../src/services/ai/recommendation-provider.js").createGroqRecommendationProvider;
let AiProviderErrorClass: typeof import("../src/services/ai/recommendation-provider.js").AiProviderError;
let clearRecommendationCache: () => void;
let resetRecommendationRateLimits: () => Promise<void>;
let envConfig: typeof import("../src/config/env.js").env;

let adminToken: string;
let sellerToken: string;
let buyerAlphaToken: string;
let buyerBetaToken: string;
let buyerGammaToken: string;
let _buyerDeltaToken: string;
let buyerEpsilonToken: string;
let buyerRateToken: string;
let _sellerId: string;

const BUYER_ALPHA_EMAIL = "phase10-buyer-alpha@phase10.test";
const BUYER_BETA_EMAIL = "phase10-buyer-beta@phase10.test";
const ADMIN_EMAIL = "phase10-admin@phase10.test";
const SELLER_EMAIL = "phase10-seller@phase10.test";
const MOCK_API_KEY = "mock-groq-secret-token-phase10-never-expose";

interface RecProductDto {
  id: string;
  title: string;
  slug: string;
  status: string;
  priceCents: number;
  category: { id: string; name: string; slug: string } | null;
}

interface RecItem {
  product: RecProductDto;
  reason: { code: string; text: string };
}

interface RecResult {
  items: RecItem[];
  personalized: boolean;
  strategy: string;
  signalCategories?: Array<{ slug: string; name: string }>;
  generatedAt: string;
}

interface SimilarResult {
  productId: string;
  items: RecItem[];
  related: RecItem[];
  personalized: boolean;
  strategy: string;
  generatedAt: string;
}

interface ApiResponse<T> {
  status: number;
  json: T;
  cookie: string | null;
  headers: Headers;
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
    // non-JSON response kept as text
  }

  const setCookie = response.headers.get("set-cookie");
  const match = setCookie?.match(/(pixelmart\.session_token)=([^;]+)/);
  return {
    status: response.status,
    json: json as T,
    cookie: match ? `${match[1]}=${match[2]}` : null,
    headers: response.headers,
  };
}

async function uploadFile(
  token: string,
  filename: string,
  mimeType: string,
  contents: string,
): Promise<{ status: number; json: { file?: { id?: string } } }> {
  const form = new FormData();
  form.append("purpose", "asset");
  form.append("file", new File([Buffer.from(contents)], filename, { type: mimeType }));
  const response = await fetch(`${baseUrl}/api/seller/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: response.status, json: (await response.json()) as { file?: { id?: string } } };
}

async function registerWithRole(
  email: string,
  role: "buyer" | "seller" | "admin",
  name = "Phase Ten User",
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

let productCounter = 0;

async function createProduct(
  options: {
    title?: string;
    categorySlug?: string;
    tags?: string[];
    priceCents?: number;
    summary?: string;
    description?: string;
    moderation?: "approve" | "reject" | "pending" | "draft";
  } = {},
): Promise<string> {
  productCounter += 1;
  const title = options.title ?? `Phase10 Product ${productCounter}-${Date.now()}`;
  const category = await getCategory(options.categorySlug ?? "ui-kits");
  const asset = await uploadFile(
    sellerToken,
    `phase10-${productCounter}-${Date.now()}.zip`,
    "application/zip",
    "PKdata",
  );
  const assetId = asset.json.file?.id;
  assert.ok(assetId, `asset upload failed: ${JSON.stringify(asset.json)}`);
  const moderation = options.moderation ?? "approve";

  const createRes = await call<{ product?: { id?: string } }>("/api/seller/products", {
    method: "POST",
    token: sellerToken,
    body: {
      title,
      summary: options.summary ?? `Summary for ${title} with useful details.`,
      description:
        options.description ??
        `Description for ${title} containing enough detail to satisfy validation rules.`,
      whatsIncluded: ["Zip file"],
      categoryId: category.id,
      priceCents: options.priceCents ?? 1500,
      fileId: assetId,
      tags: (options.tags ?? ["phase10"]).map((tag) => tag.toLowerCase()),
      submitForReview: moderation !== "draft",
    },
  });
  assert.equal(createRes.status, 201, `product creation failed: ${JSON.stringify(createRes.json)}`);
  const productId = createRes.json.product?.id;
  assert.ok(productId, "product creation returned no id");

  if (moderation === "approve") {
    const modRes = await call(`/api/admin/products/${productId}/moderation`, {
      method: "PATCH",
      token: adminToken,
      body: { decision: "approve", reason: "OK" },
    });
    assert.equal(modRes.status, 200, `moderation approve failed: ${JSON.stringify(modRes.json)}`);
  } else if (moderation === "reject") {
    const modRes = await call(`/api/admin/products/${productId}/moderation`, {
      method: "PATCH",
      token: adminToken,
      body: { decision: "reject", reason: "Not suitable for the catalog" },
    });
    assert.equal(modRes.status, 200, `moderation reject failed: ${JSON.stringify(modRes.json)}`);
  }
  return productId;
}

async function setProductStats(
  productId: string,
  stats: Partial<{
    salesCount: number;
    ratingAvg: number;
    ratingCount: number;
    publishedAt: Date;
  }>,
): Promise<void> {
  await db
    .collection("products")
    .updateOne({ _id: new ObjectId(productId) }, { $set: { ...stats, updatedAt: new Date() } });
}

async function createOrderWithStatus(
  buyerToken: string,
  productId: string,
  status: string,
): Promise<string> {
  const res = await call<{ order?: { _id?: string } }>("/api/buyer/orders", {
    method: "POST",
    token: buyerToken,
    body: { productId, quantity: 1 },
  });
  assert.equal(res.status, 201, `order creation failed: ${JSON.stringify(res.json)}`);
  const orderId = res.json.order?._id;
  assert.ok(orderId, "order creation returned no id");
  await db.collection("orders").updateOne({ _id: new ObjectId(orderId) }, { $set: { status } });
  return orderId;
}

async function addWishlist(buyerToken: string, productId: string): Promise<void> {
  const res = await call("/api/buyer/wishlist", {
    method: "POST",
    token: buyerToken,
    body: { productId },
  });
  assert.equal(res.status, 201, `wishlist add failed: ${JSON.stringify(res.json)}`);
}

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

interface MockAiRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

type MockAiResponder = (req: MockAiRequest, res: ServerResponse) => void;

interface MockAiServer {
  url: string;
  requests: MockAiRequest[];
  close: () => Promise<void>;
}

async function startMockAiServer(responder: MockAiResponder): Promise<MockAiServer> {
  const requests: MockAiRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const record: MockAiRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: parsed,
      };
      requests.push(record);
      responder(record, res);
    });
  });
  mockServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const address = mockServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/openai/v1`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    },
  };
}

function aiCompletion(content: string): string {
  return JSON.stringify({ choices: [{ message: { content } }] });
}

function validAiCompletion(rankedIds: string[]): string {
  return aiCompletion(JSON.stringify({ rankedIds }));
}

function groqProviderForMock(
  url: string,
  options: { apiKey?: string; timeoutMs?: number; model?: string } = {},
): RecommendationRankingProvider {
  return createGroqProvider({
    apiKey: options.apiKey ?? MOCK_API_KEY,
    model: options.model ?? "openai/gpt-oss-20b",
    baseUrl: url,
    timeoutMs: options.timeoutMs ?? 300,
    maxOutputTokens: 400,
  });
}

function parseAiInput(record: MockAiRequest): AiRankingInput {
  const messages = record.body.messages as Array<{ role: string; content: string }> | undefined;
  assert.ok(Array.isArray(messages), "AI request missing messages");
  const system = messages.find((message) => message.role === "system");
  assert.ok(system, "AI request missing system message");
  assert.match(system.content, /untrusted catalog data/i);
  const user = messages.find((message) => message.role === "user");
  assert.ok(user, "AI request missing user message");
  return JSON.parse(user.content) as AiRankingInput;
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  tempUploadDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-phase10-"));
  process.env.MONGODB_URI = mongo.getUri();
  process.env.STORAGE_LOCAL_DIR = tempUploadDir;

  const dbMod = await import("../src/config/db.js");
  const indexesMod = await import("../src/config/indexes.js");
  const categoriesMod = await import("../src/config/categories.js");
  const authMod = await import("../src/config/auth.js");
  const appMod = await import("../src/app.js");
  const providerMod = await import("../src/services/ai/recommendation-provider.js");
  const serviceMod = await import("../src/services/recommendation.service.js");
  const rateLimitMod = await import("../src/middleware/recommendation-rate-limit.js");
  const envMod = await import("../src/config/env.js");

  ensureIndexes = indexesMod.ensureIndexes;
  ensureDefaultCategories = categoriesMod.ensureDefaultCategories;
  initAuth = authMod.initAuth;
  createApp = appMod.createApp;
  closeDb = dbMod.closeDb;
  setProviderOverride = providerMod.setRecommendationProviderOverride;
  resolveProvider = providerMod.resolveRecommendationProvider;
  getConfiguredProvider = providerMod.getConfiguredRecommendationProvider;
  resetConfiguredProvider = providerMod.resetConfiguredRecommendationProviderForTests;
  createGroqProvider = providerMod.createGroqRecommendationProvider;
  AiProviderErrorClass = providerMod.AiProviderError;
  clearRecommendationCache = serviceMod.clearRecommendationCache;
  resetRecommendationRateLimits = rateLimitMod.resetRecommendationRateLimitsForTests;
  envConfig = envMod.env;

  db = await dbMod.connectDb();
  await ensureIndexes(db);
  await ensureDefaultCategories(db);
  initAuth();

  const app = createApp();
  server = await new Promise<Server>((resolve) => {
    const created = createServer(app);
    created.listen(0, "127.0.0.1", () => resolve(created));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const admin = await registerWithRole(ADMIN_EMAIL, "admin", "Phase Ten Admin");
  adminToken = admin.token;
  const seller = await registerWithRole(SELLER_EMAIL, "seller", "Phase Ten Seller");
  sellerToken = seller.token;
  _sellerId = seller.userId;
  buyerAlphaToken = (await registerWithRole(BUYER_ALPHA_EMAIL, "buyer", "Buyer Alpha")).token;
  buyerBetaToken = (await registerWithRole(BUYER_BETA_EMAIL, "buyer", "Buyer Beta")).token;
  buyerGammaToken = (await registerWithRole("phase10-buyer-gamma@phase10.test", "buyer", "Buyer Gamma")).token;
  _buyerDeltaToken = (await registerWithRole("phase10-buyer-delta@phase10.test", "buyer", "Buyer Delta")).token;
  buyerEpsilonToken = (await registerWithRole("phase10-buyer-epsilon@phase10.test", "buyer", "Buyer Epsilon")).token;
  buyerRateToken = (await registerWithRole("phase10-buyer-rate@phase10.test", "buyer", "Buyer Rate")).token;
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
    .updateMany({ email: { $regex: /@phase10\.test$/ } }, { $set: { status: "active" } });
  setProviderOverride(null);
  clearRecommendationCache();
  await resetRecommendationRateLimits();
});

describe("Phase 10: AI-powered recommendations", () => {
  describe("1. Access control, validation, and privacy boundaries", () => {
    it("requires auth for personalized recommendations and rejects non-buyer or blocked accounts", async () => {
      const unauth = await call("/api/recommendations/for-you");
      assert.equal(unauth.status, 401);

      const sellerRes = await call("/api/recommendations/for-you", { token: sellerToken });
      assert.equal(sellerRes.status, 403);

      const adminRes = await call("/api/recommendations/for-you", { token: adminToken });
      assert.equal(adminRes.status, 403);

      const buyerRes = await call<RecResult>("/api/recommendations/for-you", {
        token: buyerAlphaToken,
      });
      assert.equal(buyerRes.status, 200);
      assert.equal(buyerRes.headers.get("cache-control"), "no-store");
      assert.equal(buyerRes.json.personalized, false);

      await db
        .collection("user")
        .updateOne({ email: BUYER_BETA_EMAIL }, { $set: { status: "blocked" } });
      const blockedRes = await call<{ code?: string }>("/api/recommendations/for-you", {
        token: buyerBetaToken,
      });
      assert.equal(blockedRes.status, 403);
      assert.equal(blockedRes.json.code, "ACCOUNT_BLOCKED");
    });

    it("validates query bounds and identifiers, and returns 404 for unknown targets", async () => {
      const targetId = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });

      const trending = await call<RecResult>("/api/recommendations/trending?limit=4");
      assert.equal(trending.status, 200);
      assert.equal(trending.json.personalized, false);
      assert.equal(trending.headers.get("cache-control"), "no-store");

      const similar = await call<SimilarResult>(
        `/api/recommendations/products/${targetId}/similar?limit=2&relatedLimit=2`,
      );
      assert.equal(similar.status, 200);
      assert.equal(similar.json.personalized, false);

      const zeroLimit = await call<{ code?: string }>("/api/recommendations/trending?limit=0");
      assert.equal(zeroLimit.status, 400);
      assert.equal(zeroLimit.json.code, "VALIDATION_ERROR");

      const hugeLimit = await call<{ code?: string }>("/api/recommendations/trending?limit=13");
      assert.equal(hugeLimit.status, 400);

      const nanLimit = await call<{ code?: string }>("/api/recommendations/trending?limit=many");
      assert.equal(nanLimit.status, 400);

      await resetRecommendationRateLimits();

      const invalidId = await call<{ code?: string }>(
        "/api/recommendations/products/not-an-object-id/similar",
      );
      assert.equal(invalidId.status, 400);
      assert.equal(invalidId.json.code, "VALIDATION_ERROR");

      const unknownProduct = await call<{ code?: string }>(
        "/api/recommendations/products/0123456789abcdef01234567/similar",
      );
      assert.equal(unknownProduct.status, 404);
      assert.equal(unknownProduct.json.code, "PRODUCT_NOT_FOUND");

      const unknownCategory = await call<{ code?: string }>(
        "/api/recommendations/categories/does-not-exist",
      );
      assert.equal(unknownCategory.status, 404);
      assert.equal(unknownCategory.json.code, "CATEGORY_NOT_FOUND");

      const category = await call<RecResult>("/api/recommendations/categories/ui-kits?limit=4");
      assert.equal(category.status, 200);
      assert.equal(category.json.personalized, false);

      const collections = await db.listCollections().toArray();
      assert.equal(
        collections.some((collection) => collection.name === "recommendations"),
        false,
        "recommendations must never be persisted as a collection",
      );
      assert.equal(await db.collection("products").countDocuments(), 1);
    });

    it("does not expose private order data or other users' signals in personalized output", async () => {
      const uiBought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const uiWish = await createProduct({ categorySlug: "ui-kits", tags: ["figma"] });
      await createProduct({
        title: "Alpha Private Candidate",
        categorySlug: "ui-kits",
        tags: ["dashboard", "figma", "design"],
      });
      const orderId = await createOrderWithStatus(buyerAlphaToken, uiBought, "paid");
      await addWishlist(buyerAlphaToken, uiWish);

      const alphaRes = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerAlphaToken,
      });
      assert.equal(alphaRes.status, 200);
      assert.equal(alphaRes.json.personalized, true);
      const rawAlpha = JSON.stringify(alphaRes.json);
      assert.equal(rawAlpha.includes(BUYER_ALPHA_EMAIL), false);
      assert.equal(rawAlpha.includes("Buyer Alpha"), false);
      assert.equal(rawAlpha.includes(orderId), false);
      assert.equal(rawAlpha.includes(buyerAlphaToken), false);
      assert.equal(rawAlpha.includes("orderId"), false);

      // Buyer Beta has no purchases/wishlist -> must be a cold start, never Alpha's signals.
      const betaCold = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerBetaToken,
      });
      assert.equal(betaCold.status, 200);
      assert.equal(betaCold.json.personalized, false);
      assert.equal(betaCold.json.strategy, "popular");
      assert.equal(
        betaCold.json.items.some((item) => item.reason.text.includes("purchase history")),
        false,
      );
      assert.equal(
        betaCold.json.items.some((item) => item.reason.text.includes("wishlist")),
        false,
      );

      // Buyer Gamma wishlists only in developer tools; nothing from Alpha leaks in.
      const devSaved = await createProduct({
        categorySlug: "developer-tools",
        tags: ["cli", "automation"],
      });
      await createProduct({
        title: "Gamma Dev Candidate",
        categorySlug: "developer-tools",
        tags: ["cli", "automation", "workflow"],
      });
      await addWishlist(buyerGammaToken, devSaved);
      const gammaRes = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerGammaToken,
      });
      assert.equal(gammaRes.status, 200);
      assert.equal(gammaRes.json.personalized, true);
      const gammaReasons = gammaRes.json.items.map((item) => item.reason);
      assert.equal(
        gammaReasons.some((reason) => reason.code === "purchase-category"),
        false,
      );
      assert.equal(
        gammaReasons.some((reason) => reason.text.includes("UI Kits")),
        false,
      );
      assert.equal(
        gammaRes.json.items.every((item) => item.product.id !== devSaved),
        true,
        "saved wishlist product should not be recommended back",
      );
      const devCandidate = gammaRes.json.items.find(
        (item) => item.reason.code === "wishlist-category",
      );
      assert.ok(devCandidate, "expected a wishlist-category explanation");
      assert.match(devCandidate.reason.text, /Matches items in your wishlist in Developer Tools/);
    });
  });

  describe("2. Cold start and genuine popularity", () => {
    it("returns truthful non-personalized popular picks to new buyers without calling AI", async () => {
      const top = await createProduct({ title: "Top Seller Kit", tags: ["design"] });
      const second = await createProduct({ title: "Second Seller Kit", tags: ["design"] });
      const rated = await createProduct({ title: "Rated Only Kit", tags: ["design"] });
      const fresh = await createProduct({ title: "Fresh Listing Kit", tags: ["design"] });
      await createProduct({ title: "Pending Not Approved", moderation: "pending" });
      await createProduct({ title: "Rejected Not Approved", moderation: "reject" });
      await createProduct({ title: "Draft Not Approved", moderation: "draft" });

      await setProductStats(top, { salesCount: 12, ratingAvg: 4.9, ratingCount: 8 });
      await setProductStats(second, { salesCount: 3, ratingAvg: 4.1, ratingCount: 2 });
      await setProductStats(rated, { salesCount: 0, ratingAvg: 4.5, ratingCount: 3 });
      await setProductStats(fresh, { salesCount: 0, ratingAvg: 0, ratingCount: 0, publishedAt: new Date() });

      let providerCalls = 0;
      setProviderOverride({
        name: "counting-provider",
        cacheKey: "counting:test",
        rankCandidates: async () => {
          providerCalls += 1;
          throw new Error("cold start must not call AI");
        },
      });

      const res = await call<RecResult>("/api/recommendations/for-you?limit=8", {
        token: buyerAlphaToken,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.personalized, false);
      assert.equal(res.json.strategy, "popular");
      assert.equal(providerCalls, 0);
      assert.equal(res.json.signalCategories, undefined);

      const ids = res.json.items.map((item) => item.product.id);
      assert.deepEqual(ids, [top, second, rated, fresh]);
      assert.equal(res.json.items[0]?.reason.code, "popular-sales");
      assert.equal(res.json.items[0]?.reason.text, "Popular: 12 sales");
      assert.equal(res.json.items[1]?.reason.text, "Popular: 3 sales");
      assert.equal(res.json.items[2]?.reason.code, "top-rated");
      assert.equal(res.json.items[2]?.reason.text, "Rated 4.5 by 3 reviews");
      assert.equal(res.json.items[3]?.reason.code, "new-release");
      assert.equal(res.json.items[3]?.reason.text, "Newly published in the catalog");
      for (const item of res.json.items) {
        assert.equal(item.product.status, "approved");
        assert.equal(
          ["purchase-category", "wishlist-category", "purchase-and-wishlist-category", "interest-tags"].includes(
            item.reason.code,
          ),
          false,
          "cold start must not claim personalization",
        );
      }

      const trending = await call<RecResult>("/api/recommendations/trending?limit=3");
      assert.equal(trending.status, 200);
      assert.deepEqual(
        trending.json.items.map((item) => item.product.id),
        [top, second, rated],
      );
      assert.equal(trending.json.personalized, false);
      assert.equal(providerCalls, 0);
    });
  });

  describe("3. Personalized signals", () => {
    it("personalizes from paid purchases, excludes bought items, and explains truthfully", async () => {
      const bought = await createProduct({
        title: "Purchased UI Kit",
        categorySlug: "ui-kits",
        tags: ["dashboard", "figma"],
      });
      const recA = await createProduct({
        title: "Recommended UI Kit A",
        categorySlug: "ui-kits",
        tags: ["dashboard", "components"],
      });
      const recB = await createProduct({
        title: "Recommended UI Kit B",
        categorySlug: "ui-kits",
        tags: ["figma", "design"],
      });
      const templateOnly = await createProduct({
        title: "Template Candidate",
        categorySlug: "templates",
        tags: ["landing", "nextjs"],
      });
      const pendingUi = await createProduct({
        title: "Pending UI Candidate",
        categorySlug: "ui-kits",
        tags: ["dashboard"],
        moderation: "pending",
      });
      await setProductStats(recA, { salesCount: 5 });
      await setProductStats(templateOnly, { salesCount: 50, ratingAvg: 5, ratingCount: 10 });
      await setProductStats(pendingUi, { salesCount: 500, ratingAvg: 5, ratingCount: 50 });

      await createOrderWithStatus(buyerAlphaToken, bought, "paid");

      const res = await call<RecResult>("/api/recommendations/for-you?limit=8", {
        token: buyerAlphaToken,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.personalized, true);
      assert.equal(res.json.strategy, "personalized");
      const ids = res.json.items.map((item) => item.product.id);
      assert.equal(ids.includes(bought), false, "purchased product must not be recommended back");
      assert.equal(ids.includes(pendingUi), false, "pending product must never be returned");
      assert.deepEqual(ids.slice(0, 2), [recA, recB]);
      assert.equal(res.json.items[0]?.reason.code, "purchase-category");
      assert.equal(
        res.json.items[0]?.reason.text,
        "Matches your purchase history in UI Kits",
      );
      assert.equal(res.json.items[1]?.reason.code, "purchase-category");
      assert.ok(res.json.signalCategories?.some((category) => category.slug === "ui-kits"));
      const templateItem = res.json.items.find((item) => item.product.id === templateOnly);
      assert.ok(templateItem, "popular fill candidate should still be available");
      assert.notEqual(templateItem.reason.code, "purchase-category");
      assert.equal(templateItem.reason.code, "popular-sales");
      for (const item of res.json.items) {
        assert.equal(item.product.status, "approved");
      }
    });

    it("ignores pending/failed/cancelled/expired orders and counts shipped/delivered orders", async () => {
      const pPending = await createProduct({ categorySlug: "templates" });
      const pFailed = await createProduct({ categorySlug: "templates" });
      const pCancelled = await createProduct({ categorySlug: "templates" });
      const pExpired = await createProduct({ categorySlug: "templates" });
      await createOrderWithStatus(buyerAlphaToken, pPending, "pending");
      await createOrderWithStatus(buyerAlphaToken, pFailed, "failed");
      await createOrderWithStatus(buyerAlphaToken, pCancelled, "cancelled");
      await createOrderWithStatus(buyerAlphaToken, pExpired, "expired");
      await createProduct({
        title: "Unpaid Signal Candidate",
        categorySlug: "templates",
        tags: ["starter"],
      });

      const unpaidRes = await call<RecResult>("/api/recommendations/for-you?limit=6", {
        token: buyerAlphaToken,
      });
      assert.equal(unpaidRes.status, 200);
      assert.equal(unpaidRes.json.personalized, false);
      assert.equal(unpaidRes.json.strategy, "popular");

      const boughtShipped = await createProduct({
        categorySlug: "fonts-type",
        tags: ["serif", "display"],
      });
      await createOrderWithStatus(buyerBetaToken, boughtShipped, "shipped");
      await createProduct({
        title: "Delivered Signal Candidate",
        categorySlug: "fonts-type",
        tags: ["serif", "type"],
      });
      const shippedRes = await call<RecResult>("/api/recommendations/for-you?limit=6", {
        token: buyerBetaToken,
      });
      assert.equal(shippedRes.status, 200);
      assert.equal(shippedRes.json.personalized, true);
      assert.equal(shippedRes.json.strategy, "personalized");
      assert.ok(shippedRes.json.items.some((item) => item.reason.code === "purchase-category"));
      assert.match(shippedRes.json.items[0]?.reason.text ?? "", /purchase history in Fonts & Type/);
    });

    it("uses wishlist signals, combines purchase and wishlist facts, and excludes saved items", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const saved = await createProduct({ categorySlug: "ui-kits", tags: ["figma"] });
      const candidateA = await createProduct({
        title: "Combined Signal Candidate A",
        categorySlug: "ui-kits",
        tags: ["dashboard", "figma"],
      });
      const candidateB = await createProduct({
        title: "Combined Signal Candidate B",
        categorySlug: "ui-kits",
        tags: ["components"],
      });
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");
      await addWishlist(buyerAlphaToken, saved);

      const res = await call<RecResult>("/api/recommendations/for-you?limit=6", {
        token: buyerAlphaToken,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.personalized, true);
      const ids = res.json.items.map((item) => item.product.id);
      assert.equal(ids.includes(bought), false);
      assert.equal(ids.includes(saved), false);
      assert.deepEqual(ids.slice(0, 2), [candidateA, candidateB]);
      for (const item of res.json.items.slice(0, 2)) {
        assert.equal(item.reason.code, "purchase-and-wishlist-category");
        assert.equal(
          item.reason.text,
          "Matches your purchases and wishlist in UI Kits",
        );
      }
      assert.ok(res.json.signalCategories?.some((category) => category.name === "UI Kits"));
    });
  });

  describe("4. AI provider integration, validation, and fallback", () => {
    it("ranks a bounded allowlist via mock Groq-compatible HTTP, caches results, and keeps secrets server-side", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const candidates: string[] = [];
      for (let index = 0; index < 7; index += 1) {
        candidates.push(
          await createProduct({
            title: `AI Pool Kit ${index}`,
            categorySlug: "ui-kits",
            tags: ["dashboard", "figma"],
            priceCents: 1000 + index * 100,
          }),
        );
      }
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");

      const mock = await startMockAiServer((req, res) => {
        const input = parseAiInput(req);
        const reversed = [...input.candidates].reverse().map((candidate) => candidate.id);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(validAiCompletion(reversed));
      });

      try {
        setProviderOverride(groqProviderForMock(mock.url));

        const res = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.strategy, "ai");
        assert.equal(res.json.personalized, true);
        assert.equal(mock.requests.length, 1);

        const request = mock.requests[0];
        assert.ok(request);
        assert.equal(request.method, "POST");
        assert.equal(request.url, "/openai/v1/chat/completions");
        assert.equal(request.headers.authorization, `Bearer ${MOCK_API_KEY}`);
        assert.equal(request.body.model, "openai/gpt-oss-20b");
        assert.deepEqual(request.body.response_format, { type: "json_object" });
        assert.equal(request.body.max_completion_tokens, 400);
        assert.equal(typeof request.body.temperature, "undefined");

        const input = parseAiInput(request);
        assert.equal(input.mode, "for-you");
        assert.equal(input.reference, null);
        assert.ok(input.candidates.length >= 2 && input.candidates.length <= 5);
        assert.equal(input.limit, input.candidates.length);
        for (const candidate of input.candidates) {
          assert.deepEqual(Object.keys(candidate).sort(), [
            "category",
            "currency",
            "id",
            "priceCents",
            "ratingAvg",
            "ratingCount",
            "salesCount",
            "summary",
            "tags",
            "title",
          ]);
        }
        const serializedBody = JSON.stringify(request.body);
        assert.equal(serializedBody.includes(BUYER_ALPHA_EMAIL), false);
        assert.equal(serializedBody.includes("Buyer Alpha"), false);
        assert.equal(serializedBody.includes(MOCK_API_KEY), false);
        assert.equal(serializedBody.includes(bought), false, "bought product must not be a candidate");

        // AI order is respected for returned IDs; the rest follows the deterministic pool.
        const expectedAiIds = [...input.candidates].reverse().map((candidate) => candidate.id);
        const returnedIds = res.json.items.map((item) => item.product.id);
        assert.deepEqual(returnedIds.slice(0, expectedAiIds.length), expectedAiIds);
        assert.equal(returnedIds.length, 6);
        assert.equal(new Set(returnedIds).size, 6);
        for (const item of res.json.items) {
          assert.equal(item.product.status, "approved");
          const stored = await db
            .collection("products")
            .findOne({ _id: new ObjectId(item.product.id) });
          assert.ok(stored);
          assert.equal(item.product.priceCents, stored.priceCents);
        }

        // Response never exposes the API key.
        assert.equal(JSON.stringify(res.json).includes(MOCK_API_KEY), false);
        assert.equal(res.headers.get("authorization"), null);
        assert.equal(res.headers.get("cache-control"), "no-store");

        // Second identical request is served from ranking cache without another AI call.
        const second = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(second.status, 200);
        assert.equal(second.json.strategy, "ai");
        assert.equal(mock.requests.length, 1);

        // Cached IDs are re-fetched authoritatively: a product that becomes unapproved disappears.
        await db
          .collection("products")
          .updateOne({ _id: new ObjectId(expectedAiIds[0]) }, { $set: { status: "rejected" } });
        const third = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(third.status, 200);
        // The pool changed (rejected product left the candidate pool), so a
        // fresh ranking may be requested; the rejected product must stay absent.
        assert.ok(mock.requests.length >= 1);
        assert.equal(
          third.json.items.some((item) => item.product.id === expectedAiIds[0]),
          false,
        );
        assert.ok(third.json.items.length <= 6);
        assert.ok(third.json.items.every((item) => item.product.status === "approved"));
      } finally {
        await mock.close();
      }
    });

    it("rejects unknown, duplicate, and unapproved AI IDs without fabricating products", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const candidateOne = await createProduct({
        title: "Valid AI Candidate One",
        categorySlug: "ui-kits",
        tags: ["dashboard"],
      });
      const candidateTwo = await createProduct({
        title: "Valid AI Candidate Two",
        categorySlug: "ui-kits",
        tags: ["dashboard"],
      });
      const pendingId = await createProduct({
        title: "Unapproved Pending Product",
        categorySlug: "ui-kits",
        tags: ["dashboard"],
        moderation: "pending",
      });
      const deletedId = "0123456789abcdef01234568";
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");
      const productCountBefore = await db.collection("products").countDocuments();

      let firstValidId = "";
      const mock = await startMockAiServer((req, res) => {
        const input = parseAiInput(req);
        const returned = input.candidates.map((candidate) => candidate.id);
        firstValidId = returned[0] ?? "";
        assert.ok(firstValidId);
        assert.ok(input.candidates.some((candidate) => candidate.id === candidateTwo));
        assert.ok(input.candidates.some((candidate) => candidate.id === candidateOne));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          validAiCompletion([
            pendingId,
            deletedId,
            "not-a-real-id",
            firstValidId,
            firstValidId,
            candidateTwo,
            candidateOne,
          ]),
        );
      });

      try {
        setProviderOverride(groqProviderForMock(mock.url));
        const res = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.strategy, "ai");
        const ids = res.json.items.map((item) => item.product.id);
        assert.equal(new Set(ids).size, ids.length, "duplicate products must be removed");
        assert.equal(ids.includes(pendingId), false);
        assert.equal(ids.includes(deletedId), false);
        assert.equal(ids.includes("not-a-real-id"), false);
        assert.equal(ids.length, 2);
        assert.equal(ids[0], firstValidId);
        assert.equal(ids.includes(candidateOne), true);
        assert.equal(ids.includes(candidateTwo), true);

        assert.equal(
          await db.collection("products").countDocuments(),
          productCountBefore,
          "no fabricated product records may be inserted",
        );
        const collections = await db.listCollections().toArray();
        assert.equal(collections.some((collection) => collection.name === "recommendations"), false);
      } finally {
        await mock.close();
      }
    });

    it("falls back deterministically on malformed AI responses", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const first = await createProduct({
        title: "Deterministic First Candidate",
        categorySlug: "ui-kits",
        tags: ["dashboard", "components"],
      });
      await createProduct({
        title: "Deterministic Second Candidate",
        categorySlug: "ui-kits",
        tags: ["components"],
      });
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");

      const mock = await startMockAiServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(aiCompletion("{not valid json"));
      });

      try {
        setProviderOverride(groqProviderForMock(mock.url));
        const res = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.strategy, "personalized");
        assert.equal(res.json.personalized, true);
        assert.equal(mock.requests.length, 1);
        assert.equal(res.json.items[0]?.product.id, first);
        assert.equal(res.json.items[0]?.reason.code, "purchase-category");
      } finally {
        await mock.close();
      }
    });

    it("falls back on AI timeout and caches the fallback ranking", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const first = await createProduct({
        title: "Timeout Fallback Candidate",
        categorySlug: "ui-kits",
        tags: ["dashboard", "components"],
      });
      await createProduct({
        title: "Timeout Fallback Candidate Two",
        categorySlug: "ui-kits",
        tags: ["components"],
      });
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");

      const mock = await startMockAiServer((_req, res) => {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(validAiCompletion([]));
          }
        }, 800);
        timer.unref();
        res.on("close", () => clearTimeout(timer));
      });

      try {
        setProviderOverride(groqProviderForMock(mock.url, { timeoutMs: 80 }));
        const startedAt = Date.now();
        const res = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        const elapsed = Date.now() - startedAt;
        assert.equal(res.status, 200);
        assert.equal(res.json.strategy, "personalized");
        assert.equal(res.json.personalized, true);
        assert.ok(elapsed < 1500, `request should not hang; took ${elapsed}ms`);
        assert.equal(mock.requests.length, 1);
        assert.equal(res.json.items[0]?.product.id, first);

        const second = await call<RecResult>("/api/recommendations/for-you?limit=6", {
          token: buyerAlphaToken,
        });
        assert.equal(second.status, 200);
        assert.equal(second.json.strategy, "personalized");
        assert.equal(mock.requests.length, 1, "cached fallback avoids repeated slow AI calls");
      } finally {
        await mock.close();
      }
    });

    it("sanitizes provider errors, validates response schema, and never exposes the API key", async () => {
      const mock = await startMockAiServer((req, res) => {
        const mode = (req.body.model as string | undefined) ?? "";
        if (mode === "http-error") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `leaked ${MOCK_API_KEY} internal stack` }));
          return;
        }
        if (mode === "bad-schema") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(aiCompletion(JSON.stringify({ rankedIds: "not-an-array" })));
          return;
        }
        if (mode === "fenced") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(aiCompletion('```json\n{"rankedIds":["a"]}\n```'));
          return;
        }
        if (mode === "not-json-body") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html>bad gateway</html>");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(validAiCompletion(["candidate-a", "candidate-b"]));
      });

      const input: AiRankingInput = {
        mode: "for-you",
        limit: 2,
        context: "test",
        reference: null,
        candidates: [
          {
            id: "candidate-a",
            title: "A",
            summary: "A summary",
            category: null,
            tags: [],
            priceCents: 1000,
            currency: "usd",
            ratingAvg: 0,
            ratingCount: 0,
            salesCount: 0,
          },
          {
            id: "candidate-b",
            title: "B",
            summary: "B summary",
            category: null,
            tags: [],
            priceCents: 1000,
            currency: "usd",
            ratingAvg: 0,
            ratingCount: 0,
            salesCount: 0,
          },
        ],
      };

      try {
        const okProvider = groqProviderForMock(mock.url, { model: "ok-model" });
        assert.deepEqual(await okProvider.rankCandidates(input), ["candidate-a", "candidate-b"]);

        for (const [model, expectedCode] of [
          ["http-error", "AI_HTTP_ERROR"],
          ["bad-schema", "AI_MALFORMED_RESPONSE"],
          ["fenced", "AI_MALFORMED_RESPONSE"],
          ["not-json-body", "AI_MALFORMED_RESPONSE"],
        ] as const) {
          const provider = groqProviderForMock(mock.url, { model });
          await assert.rejects(
            () => provider.rankCandidates(input),
            (error: unknown) => {
              assert.ok(error instanceof AiProviderErrorClass);
              assert.equal(error.code, expectedCode);
              assert.equal(error.message.includes(MOCK_API_KEY), false);
              assert.equal(error.message.includes("internal stack"), false);
              return true;
            },
          );
        }
      } finally {
        await mock.close();
      }
    });

    it("gracefully disables AI when disabled, provider is none, or API key is missing", async () => {
      assert.equal(resolveProvider(), null);
      assert.equal(getConfiguredProvider(), null);

      const original = {
        enabled: envConfig.AI_ENABLED,
        provider: envConfig.AI_PROVIDER,
        apiKey: envConfig.AI_API_KEY,
      };
      try {
        envConfig.AI_ENABLED = true;
        envConfig.AI_PROVIDER = "groq";
        envConfig.AI_API_KEY = undefined;
        resetConfiguredProvider();
        assert.equal(
          getConfiguredProvider(),
          null,
          "enabled AI without a server key must stay disabled",
        );

        envConfig.AI_API_KEY = "not-a-real-key";
        envConfig.AI_PROVIDER = "none";
        resetConfiguredProvider();
        assert.equal(getConfiguredProvider(), null, "AI_PROVIDER=none must disable AI");

        envConfig.AI_ENABLED = false;
        envConfig.AI_PROVIDER = "groq";
        resetConfiguredProvider();
        assert.equal(getConfiguredProvider(), null, "AI_ENABLED=false must disable AI");
      } finally {
        envConfig.AI_ENABLED = original.enabled;
        envConfig.AI_PROVIDER = original.provider;
        envConfig.AI_API_KEY = original.apiKey;
        resetConfiguredProvider();
        setProviderOverride(null);
      }
    });
  });

  describe("5. Similar products, related products, trending, and categories", () => {
    it("returns similar products with truthful explanations and same-category related products", async () => {
      const target = await createProduct({
        title: "Analytics Dashboard UI Kit Pro",
        summary: "Analytics dashboard components and charts for product teams",
        description:
          "A complete analytics dashboard interface kit with charts, tables, filters and widgets for admin panels and reporting screens.",
        categorySlug: "ui-kits",
        tags: ["dashboard", "analytics", "ui"],
        priceCents: 3400,
      });
      const bestSimilar = await createProduct({
        title: "Analytics Dashboard Charts Kit",
        summary: "Dashboard charts and analytics widgets for admin panels",
        description: "Charts, widgets and analytics dashboard screens for admin reporting.",
        categorySlug: "ui-kits",
        tags: ["dashboard", "analytics", "charts"],
        priceCents: 3600,
      });
      const sameCategory = await createProduct({
        title: "Mobile Banking UI Kit",
        summary: "Mobile app screens and components for banking apps",
        description: "Mobile banking flows, cards and navigation components.",
        categorySlug: "ui-kits",
        tags: ["mobile", "ios", "banking"],
        priceCents: 9900,
      });
      const tagMatch = await createProduct({
        title: "Dashboard Icon Pack",
        summary: "Analytics dashboard icons for interface toolbars",
        description: "Dashboard and analytics icon set for admin panels.",
        categorySlug: "icons-illustrations",
        tags: ["dashboard", "analytics", "icons"],
        priceCents: 3200,
      });
      const relatedOnly = await createProduct({
        title: "Landing Page Wireframe Kit",
        summary: "Landing page wireframes for product launches",
        description: "Landing page sections and wireframes for marketing sites.",
        categorySlug: "ui-kits",
        tags: ["landing", "wireframe"],
        priceCents: 4500,
      });
      const rejected = await createProduct({
        title: "Rejected Dashboard Clone",
        categorySlug: "ui-kits",
        tags: ["dashboard", "analytics"],
        priceCents: 3400,
        moderation: "reject",
      });
      await createProduct({
        title: "Pending Dashboard Clone",
        categorySlug: "ui-kits",
        tags: ["dashboard", "analytics"],
        priceCents: 3400,
        moderation: "pending",
      });
      await setProductStats(bestSimilar, { salesCount: 4 });

      const res = await call<SimilarResult>(
        `/api/recommendations/products/${target}/similar?limit=3&relatedLimit=4`,
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.productId, target);
      assert.equal(res.json.personalized, false);
      assert.equal(res.json.strategy, "similarity");
      assert.equal(res.headers.get("cache-control"), "no-store");

      const similarIds = res.json.items.map((item) => item.product.id);
      assert.equal(similarIds.length, 3);
      assert.equal(similarIds.includes(target), false);
      assert.equal(similarIds.includes(rejected), false);
      assert.equal(similarIds[0], bestSimilar);
      assert.ok(similarIds.includes(sameCategory));
      assert.ok(similarIds.includes(tagMatch));
      assert.equal(new Set(similarIds).size, similarIds.length);

      const bestReason = res.json.items[0]?.reason;
      assert.equal(bestReason?.code, "same-category-and-tags");
      assert.match(bestReason?.text ?? "", /Same category \(UI Kits\)/);
      assert.match(bestReason?.text ?? "", /2 shared tags/);
      const tagReason = res.json.items.find((item) => item.product.id === tagMatch)?.reason;
      assert.ok(tagReason?.text.includes("shared tags") || tagReason?.text.includes("shared tag"));
      for (const item of res.json.items) {
        assert.equal(item.product.status, "approved");
      }

      const relatedIds = res.json.related.map((item) => item.product.id);
      assert.ok(relatedIds.length > 0);
      assert.equal(relatedIds.includes(target), false);
      assert.equal(relatedIds.includes(rejected), false);
      for (const id of relatedIds) {
        assert.equal(similarIds.includes(id), false, "related must not duplicate similar items");
        assert.equal(res.json.related.find((item) => item.product.id === id)?.product.category?.slug, "ui-kits");
      }
      assert.ok(relatedIds.includes(relatedOnly));
      assert.equal(res.json.related[0]?.reason.code, "related-category");
      assert.equal(res.json.related[0]?.reason.text, "More in UI Kits");

      // The target must be approved and existing; pending/rejected/deleted targets are hidden.
      const pendingTarget = await createProduct({
        title: "Pending Target Product",
        moderation: "pending",
      });
      const pendingRes = await call<{ code?: string }>(
        `/api/recommendations/products/${pendingTarget}/similar`,
      );
      assert.equal(pendingRes.status, 404);
      assert.equal(pendingRes.json.code, "PRODUCT_NOT_FOUND");

      await db.collection("products").deleteOne({ _id: new ObjectId(target) });
      await resetRecommendationRateLimits();
      const deletedRes = await call<{ code?: string }>(
        `/api/recommendations/products/${target}/similar`,
      );
      assert.equal(deletedRes.status, 404);
      assert.equal(deletedRes.json.code, "PRODUCT_NOT_FOUND");
    });

    it("serves category-based recommendations and excludes unapproved products", async () => {
      const approvedA = await createProduct({
        title: "Template Alpha",
        categorySlug: "templates",
        tags: ["nextjs", "landing"],
      });
      const approvedB = await createProduct({
        title: "Template Beta",
        categorySlug: "templates",
        tags: ["docs"],
      });
      const rejected = await createProduct({
        title: "Rejected Template",
        categorySlug: "templates",
        moderation: "reject",
      });
      await createProduct({
        title: "Other Category Kit",
        categorySlug: "ui-kits",
      });
      await setProductStats(approvedA, { salesCount: 9 });
      await setProductStats(approvedB, { salesCount: 2 });

      const res = await call<RecResult>("/api/recommendations/categories/templates?limit=8");
      assert.equal(res.status, 200);
      assert.equal(res.json.personalized, false);
      assert.equal(res.json.strategy, "category");
      assert.deepEqual(
        res.json.items.map((item) => item.product.id),
        [approvedA, approvedB],
      );
      for (const item of res.json.items) {
        assert.equal(item.product.category?.slug, "templates");
        assert.equal(item.product.id !== rejected, true);
        assert.equal(item.reason.code, "category-pick");
        assert.equal(item.reason.text, "In Templates");
      }

      // Category AI ranking path: AI reorders the bounded category candidates.
      const mock = await startMockAiServer((req, res) => {
        const input = parseAiInput(req);
        const ids = input.candidates.map((candidate) => candidate.id).reverse();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(validAiCompletion(ids));
      });
      try {
        setProviderOverride(groqProviderForMock(mock.url));
        await resetRecommendationRateLimits();
        const aiRes = await call<RecResult>("/api/recommendations/categories/templates?limit=8");
        assert.equal(aiRes.status, 200);
        assert.equal(aiRes.json.strategy, "ai");
        assert.equal(aiRes.json.personalized, false);
        assert.deepEqual(
          aiRes.json.items.map((item) => item.product.id),
          [approvedB, approvedA],
        );
        assert.equal(mock.requests.length, 1);
        const input = parseAiInput(mock.requests[0]!);
        assert.equal(input.mode, "category");
        assert.equal(input.reference, null);
        assert.ok(input.candidates.length <= envConfig.AI_MAX_CANDIDATES);
      } finally {
        await mock.close();
      }
    });
  });

  describe("6. Rate limiting, caching, and storage guarantees", () => {
    it("enforces per-user and public rate limits with structured 429 responses", async () => {
      for (let index = 0; index < 5; index += 1) {
        const res = await call<RecResult>("/api/recommendations/for-you?limit=4", {
          token: buyerRateToken,
        });
        assert.equal(res.status, 200, `request ${index + 1} should succeed`);
      }
      const limited = await call<{ error?: string; code?: string }>(
        "/api/recommendations/for-you?limit=4",
        { token: buyerRateToken },
      );
      assert.equal(limited.status, 429);
      assert.equal(limited.json.code, "RECOMMENDATION_RATE_LIMITED");
      assert.ok(limited.headers.get("ratelimit") || limited.headers.get("ratelimit-policy"));

      // Another user is not affected by the first user's exhausted bucket.
      const otherUser = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerEpsilonToken,
      });
      assert.equal(otherUser.status, 200);

      // Public endpoints share an IP bucket, independent of user buckets.
      for (let index = 0; index < 5; index += 1) {
        const res = await call<RecResult>("/api/recommendations/trending?limit=4");
        assert.equal(res.status, 200);
      }
      const publicLimited = await call<{ code?: string }>("/api/recommendations/trending?limit=4");
      assert.equal(publicLimited.status, 429);
      assert.equal(publicLimited.json.code, "RECOMMENDATION_RATE_LIMITED");
    });

    it("scopes cache keys per buyer and invalidates when signals change", async () => {
      const boughtA = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      const boughtB = await createProduct({ categorySlug: "templates", tags: ["landing"] });
      await createProduct({
        title: "UI Cache Candidate",
        categorySlug: "ui-kits",
        tags: ["dashboard", "components"],
      });
      await createProduct({
        title: "Template Cache Candidate",
        categorySlug: "templates",
        tags: ["landing", "nextjs"],
      });

      let calls = 0;
      setProviderOverride({
        name: "counting-ai",
        cacheKey: "counting-ai:test",
        rankCandidates: async (input) => {
          calls += 1;
          return input.candidates.map((candidate) => candidate.id);
        },
      });

      // Two users with different signals, same limit -> distinct cache scopes.
      await createOrderWithStatus(buyerAlphaToken, boughtA, "paid");
      const alphaFirst = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerAlphaToken,
      });
      assert.equal(alphaFirst.status, 200);
      assert.equal(calls, 1);
      const alphaSecond = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerAlphaToken,
      });
      assert.equal(alphaSecond.status, 200);
      assert.equal(calls, 1, "same buyer/scope/limit must reuse cached ranking");

      await createOrderWithStatus(buyerBetaToken, boughtB, "paid");
      const betaFirst = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerBetaToken,
      });
      assert.equal(betaFirst.status, 200);
      assert.equal(calls, 2, "different buyer must not share cache entries");
      const betaReasons = betaFirst.json.items.map((item) => item.reason.text).join(" | ");
      assert.match(betaReasons, /Templates/);
      assert.equal(betaReasons.includes("UI Kits"), false);

      // A new purchase changes the signal scope and must not reuse a stale ranking.
      const extraUi = await createProduct({
        title: "Extra UI Purchase",
        categorySlug: "ui-kits",
        tags: ["mobile"],
      });
      await createOrderWithStatus(buyerBetaToken, extraUi, "delivered");
      await createProduct({
        title: "Mobile UI Candidate",
        categorySlug: "ui-kits",
        tags: ["mobile", "ios"],
      });
      const betaAfter = await call<RecResult>("/api/recommendations/for-you?limit=4", {
        token: buyerBetaToken,
      });
      assert.equal(betaAfter.status, 200);
      assert.equal(calls, 3, "signal change must produce a fresh ranking");
      assert.ok(betaAfter.json.signalCategories?.some((category) => category.slug === "ui-kits"));
      assert.equal(betaAfter.json.items.some((item) => item.product.id === extraUi), false);
    });

    it("returns JSON errors without leaking secrets or stack details when AI fails", async () => {
      const bought = await createProduct({ categorySlug: "ui-kits", tags: ["dashboard"] });
      await createProduct({ categorySlug: "ui-kits", tags: ["dashboard", "components"] });
      await createOrderWithStatus(buyerAlphaToken, bought, "paid");

      const mock = await startMockAiServer((_req, res) => {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end(`upstream unavailable key=${MOCK_API_KEY}`);
      });
      try {
        setProviderOverride(groqProviderForMock(mock.url));
        const res = await call<RecResult>("/api/recommendations/for-you?limit=4", {
          token: buyerAlphaToken,
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.strategy, "personalized");
        const raw = JSON.stringify(res.json);
        assert.equal(raw.includes(MOCK_API_KEY), false);
        assert.equal(raw.includes("upstream unavailable"), false);
        assert.equal(raw.includes("AI_HTTP_ERROR"), false);
      } finally {
        await mock.close();
      }
    });
  });
});
