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

async function call<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; token?: string; cookie?: string | null } = {},
): Promise<{ status: number; json: T; cookie: string | null }> {
  const headers: Record<string, string> = {
    origin: baseUrl,
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;

  const response = await fetch(`${baseUrl}${path}`, {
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

  return {
    status: response.status,
    json: json as T,
    cookie: response.headers.get("set-cookie"),
  };
}

async function uploadFile(
  token: string,
  filename: string,
  mimeType: string,
  contents: string,
  purpose: "asset" | "preview" = "asset",
): Promise<{ status: number; json: { file?: { id: string } } }> {
  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", new File([Buffer.from(contents)], filename, { type: mimeType }));
  const response = await fetch(`${baseUrl}/api/seller/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  const json = (await response.json()) as { file?: { id: string } };
  return { status: response.status, json };
}

async function registerWithRole(
  email: string,
  role: "buyer" | "seller" | "admin",
  name = "Test User",
): Promise<{ token: string; userId: string }> {
  const res = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name, email, password: "Password123!", role },
  });
  let cookie: string | null = res.cookie;
  if (!cookie) {
    // Account already exists (tests reuse emails); sign in instead.
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      body: { email, password: "Password123!" },
    });
    cookie = signIn.cookie;
  }
  if (!cookie) {
    throw new Error(`Auth failed for ${email}: no session cookie`);
  }
  // Better Auth always assigns buyer role on sign-up; sellers are promoted via
  // the seller application flow. Flip the role directly so the JWT reflects it.
  if (role === "seller" || role === "admin") {
    await db
      .collection("user")
      .updateOne({ email }, { $set: { role, updatedAt: new Date() } });
  }
  const tokenRes = await call<{ token?: string; user?: { id?: string } }>("/api/auth/session-token", { cookie });
  const token = tokenRes.json.token;
  const userId = tokenRes.json.user?.id;
  if (!token || !userId) {
    throw new Error(`Auth failed for ${email}: ${JSON.stringify(tokenRes.json)}`);
  }
  return { token, userId };
}

async function getCategoryId(slug = "ui-kits"): Promise<string> {
  const catsRes = await call<{ categories?: Array<{ id: string; slug: string }> }>("/api/categories");
  const categories = catsRes.json.categories ?? [];
  const category = categories.find((c) => c.slug === slug) ?? categories[0];
  if (!category) throw new Error("No categories available");
  return category.id;
}

let adminToken: string;

async function createApprovedProduct(
  sellerToken: string,
  options: { title?: string; priceCents?: number; categoryId?: string } = {},
): Promise<string> {
  const title = options.title ?? "Test Product";
  const categoryId = options.categoryId ?? (await getCategoryId());
  const asset = await uploadFile(sellerToken, `${title}.zip`, "application/zip", "PKdata");
  const assetId = asset.json.file?.id;
  if (!assetId) {
    throw new Error(`Asset upload failed: ${JSON.stringify(asset.json)}`);
  }

  const productRes = await call<{ product?: { id?: string } }>("/api/seller/products", {
    method: "POST",
    body: {
      title,
      summary: "A test product summary",
      description: "A test product description that is long enough to pass validation.",
      whatsIncluded: ["Zip file"],
      categoryId,
      priceCents: options.priceCents ?? 1000,
      fileId: assetId,
      tags: ["test"],
      submitForReview: true,
    },
    token: sellerToken,
  });
  const id = productRes.json.product?.id;
  if (!id) {
    throw new Error(`Product creation failed: ${JSON.stringify(productRes.json)}`);
  }

  const moderationRes = await call(`/api/admin/products/${id}/moderation`, {
    method: "PATCH",
    token: adminToken,
    body: { decision: "approve", reason: "OK" },
  });
  if (moderationRes.status >= 400) {
    throw new Error(`Product moderation failed: ${JSON.stringify(moderationRes.json)}`);
  }
  return id;
}

async function createPaidOrder(token: string, productId: string): Promise<string> {
  const res = await call<{ order?: { _id?: string } }>("/api/buyer/orders", {
    method: "POST",
    body: { productId, quantity: 1 },
    token,
  });
  assert.strictEqual(res.status, 201, `Order creation failed: ${JSON.stringify(res.json)}`);
  const orderId = res.json.order?._id;
  assert.ok(orderId, `Order creation returned no id: ${JSON.stringify(res.json)}`);
  // Mark the order paid so the buyer can review this product.
  await db.collection("orders").updateOne({ _id: new ObjectId(orderId) }, { $set: { status: "paid" } });
  return orderId;
}

async function resetDatabase(): Promise<void> {
  if (!db) return;
  const collections = await db.collections();
  for (const collection of collections) {
    // Preserve Better Auth collections so sessions survive across tests.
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
  process.env.MONGODB_URI = mongo.getUri();

  const dbMod = await import("../src/config/db.js");
  connectDb = dbMod.connectDb;
  closeDb = dbMod.closeDb;
  const indexesMod = await import("../src/config/indexes.js");
  ensureIndexes = indexesMod.ensureIndexes;
  const categoriesMod = await import("../src/config/categories.js");
  ensureDefaultCategories = categoriesMod.ensureDefaultCategories;
  const authMod = await import("../src/config/auth.js");
  initAuth = authMod.initAuth;
  const appMod = await import("../src/app.js");
  createApp = appMod.createApp;

  db = await connectDb();
  await ensureIndexes(db);
  initAuth();

  const app = createApp();
  server = await new Promise<Server>((resolve) => {
    const created = createServer(app);
    created.listen(4000, "127.0.0.1", () => resolve(created));
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (mongo) {
    await mongo.stop();
  }
  if (closeDb) {
    await closeDb();
  }
});

beforeEach(async () => {
  await resetDatabase();
});

describe("Phase 9: Order Management & Reviews — Security Tests", () => {
  let sellerToken: string;
  let buyerToken: string;
  let sellerId: string;
  let productId: string;

  before(async () => {
    // Create admin (for product moderation).
    const admin = await registerWithRole("admin@test.com", "admin", "Admin");
    adminToken = admin.token;

    // Create seller.
    const seller = await registerWithRole("seller@test.com", "seller", "Seller");
    sellerToken = seller.token;
    sellerId = seller.userId;

    // Create buyer.
    const buyer = await registerWithRole("buyer@test.com", "buyer", "Buyer");
    buyerToken = buyer.token;
  });

  beforeEach(async () => {
    // Ensure categories exist (resetDatabase wipes them), then create a fresh product.
    await ensureDefaultCategories(db);
    productId = await createApprovedProduct(sellerToken);
  });

  // 1. Order pricing & seller order ownership
  describe("1. Order pricing and seller order ownership", () => {
    it("derives order totals from the approved product price and ignores client-supplied prices", async () => {
      const res = await call<{
        order?: { amountCents?: number; commissionCents?: number; sellerShareCents?: number; status?: string };
      }>("/api/buyer/orders", {
        method: "POST",
        body: { productId, priceCents: 1, quantity: 2 },
        token: buyerToken,
      });

      assert.strictEqual(res.status, 201, `Order creation failed: ${JSON.stringify(res.json)}`);
      // Product price is 1000 cents; quantity 2 → 2000 cents regardless of body.priceCents.
      assert.strictEqual(res.json.order?.amountCents, 2000);
      assert.strictEqual(res.json.order?.commissionCents, 200);
      assert.strictEqual(res.json.order?.sellerShareCents, 1800);
      assert.strictEqual(res.json.order?.status, "pending");
    });

    it("seller can view orders containing their product", async () => {
      await createPaidOrder(buyerToken, productId);

      const response = await call<{ orders?: Array<{ sellerId: string }> }>("/api/buyer/seller/orders", {
        token: sellerToken,
      });
      assert.strictEqual(response.status, 200);
      const orders = response.json.orders ?? [];
      assert.ok(orders.length > 0);
      assert.ok(orders.some((o) => o.sellerId === sellerId));
    });

    it("seller cannot view another seller's orders", async () => {
      // Create a product from another seller (register a second seller).
      const otherSeller = await registerWithRole("seller2@test.com", "seller", "Seller Two");
      const otherProductId = await createApprovedProduct(otherSeller.token, {
        title: "Other Product",
        priceCents: 2000,
      });

      await createPaidOrder(buyerToken, otherProductId);

      // Original seller should not see orders for the other seller's product.
      const response = await call<{ orders?: Array<{ sellerId: string }> }>("/api/buyer/seller/orders", {
        token: sellerToken,
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(response.json.orders ?? [], []);
    });

    it("rejects duplicate orders for the same buyer and product", async () => {
      await createPaidOrder(buyerToken, productId);
      const duplicateRes = await call("/api/buyer/orders", {
        method: "POST",
        body: { productId, quantity: 1 },
        token: buyerToken,
      });
      assert.strictEqual(duplicateRes.status, 409);
    });
  });

  // 2. Invalid fulfillment status
  describe("2. Invalid fulfillment status", () => {
    it("rejects invalid fulfillment status updates via PATCH", async () => {
      const orderId = await createPaidOrder(buyerToken, productId);
      const response = await call(`/api/buyer/seller/orders/${orderId}/status`, {
        method: "PATCH",
        body: { status: "invalid_status" },
        token: sellerToken,
      });
      assert.strictEqual(response.status, 400);
    });

    it("allows the owning seller to update a valid fulfillment status", async () => {
      const orderId = await createPaidOrder(buyerToken, productId);
      const response = await call<{ order?: { status?: string }; status?: string }>(
        `/api/buyer/seller/orders/${orderId}/status`,
        {
          method: "PATCH",
          body: { status: "shipped" },
          token: sellerToken,
        },
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.json.order?.status, "shipped");
    });
  });

  // 3. Seller payment status protection
  describe("3. Seller payment status protection", () => {
    it("sellers cannot change payment status directly", async () => {
      const orderId = await createPaidOrder(buyerToken, productId);

      // Payment-only statuses that are NOT valid fulfillment statuses → 400.
      const paymentOnlyNotFulfillment = ["paid", "failed", "expired"];
      for (const status of paymentOnlyNotFulfillment) {
        const response = await call(`/api/buyer/seller/orders/${orderId}/status`, {
          method: "PATCH",
          body: { status },
          token: sellerToken,
        });
        assert.strictEqual(response.status, 400, `Invalid status '${status}' should be rejected with 400`);
      }

      // "pending" and "cancelled" are valid fulfillment statuses but payment-only → 403 for sellers.
      for (const status of ["pending", "cancelled"]) {
        const response = await call(`/api/buyer/seller/orders/${orderId}/status`, {
          method: "PATCH",
          body: { status },
          token: sellerToken,
        });
        assert.strictEqual(response.status, 403, `Seller should not be able to set payment status '${status}'`);
      }
    });
  });

  // 4. Unpaid order review rejection
  describe("4. Unpaid order review rejection", () => {
    it("buyers with unpaid orders cannot authorize reviews", async () => {
      // Create an order but leave it unpaid (pending status).
      const orderRes = await call("/api/buyer/orders", {
        method: "POST",
        body: { productId },
        token: buyerToken,
      });
      assert.strictEqual(orderRes.status, 201);

      // Review authorization should be rejected for unpaid orders.
      const reviewRes = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: { rating: 4, title: "Unpaid", content: "Should be rejected" },
        token: buyerToken,
      });
      assert.strictEqual(reviewRes.status, 403);
    });
  });

  // 5. Self-review rejection
  describe("5. Self-review rejection", () => {
    it("sellers cannot review their own product", async () => {
      const reviewRes = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: {
          rating: 5,
          title: "Test",
          content: "Test review",
        },
        token: sellerToken,
      });
      // Seller role is rejected from buyer-only review routes.
      assert.strictEqual(reviewRes.status, 403);
    });
  });

  // 6. Duplicate review rejection
  describe("6. Duplicate review rejection", () => {
    it("rejects duplicate reviews per buyer per product", async () => {
      await createPaidOrder(buyerToken, productId);

      const firstReview = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: {
          rating: 4,
          title: "First review",
          content: "Great product!",
        },
        token: buyerToken,
      });
      assert.strictEqual(firstReview.status, 201);

      const secondReview = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: {
          rating: 5,
          title: "Second review",
          content: "Another review",
        },
        token: buyerToken,
      });
      // Second review should be rejected with 409 Conflict.
      assert.strictEqual(secondReview.status, 409);
    });

    it("rejects review identity spoofing against server-derived values", async () => {
      await createPaidOrder(buyerToken, productId);
      const spoofedRes = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: {
          buyerId: "000000000000000000000000",
          sellerId: "000000000000000000000000",
          rating: 5,
          title: "Spoofed",
          content: "Attempting to spoof buyerId",
        },
        token: buyerToken,
      });
      assert.strictEqual(spoofedRes.status, 400);
    });
  });

  // 7. Concurrent duplicate review safety
  describe("7. Concurrent duplicate review safety", () => {
    it("prevents race condition in concurrent review submissions", async () => {
      await createPaidOrder(buyerToken, productId);

      const [result1, result2] = await Promise.all([
        call(`/api/buyer/products/${productId}/reviews`, {
          method: "POST",
          body: {
            rating: 5,
            title: "Concurrent 1",
            content: "Concurrent review 1",
          },
          token: buyerToken,
        }),
        call(`/api/buyer/products/${productId}/reviews`, {
          method: "POST",
          body: {
            rating: 3,
            title: "Concurrent 2",
            content: "Concurrent review 2",
          },
          token: buyerToken,
        }),
      ]);
      const statuses = [result1.status, result2.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [201, 409]);
    });
  });

  // 8. Buyer cross-account access
  describe("8. Buyer cross-account access", () => {
    it("buyers cannot access other buyers' orders via /buyer/orders/:id", async () => {
      const orderId = await createPaidOrder(buyerToken, productId);
      const otherBuyer = await registerWithRole("buyer2@test.com", "buyer", "Other Buyer");

      const orderRes = await call(`/api/buyer/orders/${orderId}`, {
        token: otherBuyer.token,
      });
      assert.strictEqual(orderRes.status, 403);
    });

    it("seller cannot access or update another seller's order details", async () => {
      const otherSeller = await registerWithRole("seller2@test.com", "seller", "Seller Two");
      const otherProductId = await createApprovedProduct(otherSeller.token, {
        title: "Other Seller Product",
        priceCents: 2500,
      });
      const orderId = await createPaidOrder(buyerToken, otherProductId);

      const detailRes = await call(`/api/buyer/seller/orders/${orderId}`, {
        token: sellerToken,
      });
      assert.strictEqual(detailRes.status, 403);

      const statusRes = await call(`/api/buyer/seller/orders/${orderId}/status`, {
        method: "PATCH",
        body: { status: "shipped" },
        token: sellerToken,
      });
      assert.strictEqual(statusRes.status, 403);
    });
  });

  // 9. Rating aggregation accuracy
  describe("9. Rating aggregation accuracy", () => {
    // One review per buyer per product is enforced, so each review needs
    // its own buyer (with a paid order for the product).
    async function addReviewFromFreshBuyer(rating: number, title: string, content: string): Promise<void> {
      const email = `agg-buyer-${rating}@test.com`;
      const reviewer = await registerWithRole(email, "buyer", "Reviewer");
      await createPaidOrder(reviewer.token, productId);
      const reviewRes = await call(`/api/buyer/products/${productId}/reviews`, {
        method: "POST",
        body: { rating, title, content },
        token: reviewer.token,
      });
      assert.strictEqual(reviewRes.status, 201, `Review creation failed: ${JSON.stringify(reviewRes.json)}`);
    }

    it("average rating is correctly calculated and rounded to 1 decimal place", async () => {
      await addReviewFromFreshBuyer(5, "5-star", "Excellent!");
      await addReviewFromFreshBuyer(3, "3-star", "Good!");
      await addReviewFromFreshBuyer(1, "1-star", "Poor!");

      const ratingRes = await call<{ averageRating?: number; totalReviews?: number }>(
        `/api/buyer/products/${productId}/rating`,
        { token: buyerToken },
      );
      assert.strictEqual(ratingRes.status, 200);
      assert.strictEqual(ratingRes.json.totalReviews, 3);
      assert.strictEqual(ratingRes.json.averageRating, 3);
    });

    it("rating distribution counts are accurate", async () => {
      await addReviewFromFreshBuyer(5, "5-star", "Excellent!");
      await addReviewFromFreshBuyer(3, "3-star", "Good!");
      await addReviewFromFreshBuyer(1, "1-star", "Poor!");

      const ratingRes = await call<{
        averageRating?: number;
        totalReviews?: number;
        ratingDistribution?: Record<string, number>;
      }>(`/api/buyer/products/${productId}/rating`, { token: buyerToken });
      assert.strictEqual(ratingRes.status, 200);
      assert.deepStrictEqual(ratingRes.json.ratingDistribution, { "1": 1, "3": 1, "5": 1 });
      assert.strictEqual(ratingRes.json.totalReviews, 3);
      assert.strictEqual(ratingRes.json.averageRating, 3);
    });
  });

  // 10. Slug-based review endpoints (the UI routes use product slugs)
  describe("10. Slug-based product review endpoints", () => {
    it("resolves product slugs for rating, listing, and verified-purchaser review creation", async () => {
      const detail = await call<{ product?: { slug?: string } }>(`/api/products/${productId}`);
      assert.strictEqual(detail.status, 200);
      const slug = detail.json.product?.slug;
      assert.ok(slug, "product should have a slug");

      const ratingRes = await call(`/api/buyer/products/${slug}/rating`, { token: buyerToken });
      assert.strictEqual(ratingRes.status, 200);

      const listRes = await call(`/api/buyer/products/${slug}/reviews`, { token: buyerToken });
      assert.strictEqual(listRes.status, 200);

      // Non-purchaser is still denied with the purchase-specific error, not a 404.
      const spy = await registerWithRole("slug-spy-buyer@test.com", "buyer", "Spy Buyer");
      const denied = await call(`/api/buyer/products/${slug}/reviews`, {
        method: "POST",
        token: spy.token,
        body: { rating: 4, title: "Non-purchaser", content: "Should be rejected" },
      });
      assert.strictEqual(denied.status, 403);

      await createPaidOrder(buyerToken, productId);
      const created = await call(`/api/buyer/products/${slug}/reviews`, {
        method: "POST",
        token: buyerToken,
        body: { rating: 5, title: "Slug review", content: "Verified review through a slug URL" },
      });
      assert.strictEqual(created.status, 201, `Slug review failed: ${JSON.stringify(created.json)}`);

      const after = await call<{ totalReviews?: number }>(`/api/buyer/products/${slug}/rating`, {
        token: buyerToken,
      });
      assert.strictEqual(after.json.totalReviews, 1);

      const publicRes = await call<{ reviews?: Array<{ productSlug?: string }> }>("/api/reviews");
      assert.strictEqual(publicRes.status, 200);
      assert.ok(publicRes.json.reviews?.some((r) => r.productSlug === slug));
    });
  });
});
