import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;
let tempUploadDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

function cookieFrom(setCookie: string | null): string | null {
  const match = setCookie?.match(/(pixelmart\.session_token)=([^;]+)/);
  return match ? `${match[1]}=${match[2]}` : null;
}

async function call(
  route: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    cookie?: string | null;
  } = {},
) {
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

  return {
    status: response.status,
    json: json as Record<string, unknown>,
    cookie: cookieFrom(response.headers.get("set-cookie")),
  };
}

async function uploadFile(
  token: string,
  filename: string,
  mimeType: string,
  contents: string,
  purpose: "asset" | "preview" = "asset",
) {
  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", new File([Buffer.from(contents)], filename, { type: mimeType }));

  const response = await fetch(`${baseUrl}/api/seller/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });

  const json = (await response.json()) as Record<string, unknown>;
  return { status: response.status, json };
}

async function registerWithRole(email: string, role: "buyer" | "seller" | "admin", name = "Test User") {
  const res = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name, email, password: "Password123!" },
  });
  if (role !== "buyer") {
    await db.collection("user").updateOne({ email }, { $set: { role, status: "active" } });
  }
  const tokenRes = await call("/api/auth/session-token", { cookie: res.cookie });
  return {
    token: tokenRes.json.token as string,
    user: tokenRes.json.user as { id: string; email: string; role: string },
  };
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  tempUploadDir = path.join(os.tmpdir(), `pixelmart-p6-uploads-${Date.now()}`);
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "pixelmart_phase6_test";
  process.env.MONGO_TRANSACTIONS = "false";
  process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";
  process.env.STORAGE_PROVIDER = "local";
  process.env.STORAGE_LOCAL_DIR = tempUploadDir;

  const { connectDb, closeDb } = await import("../src/config/db.js");
  const { ensureIndexes } = await import("../src/config/indexes.js");
  const { ensureDefaultCategories } = await import("../src/config/categories.js");
  const { initAuth } = await import("../src/config/auth.js");
  const { createApp } = await import("../src/app.js");

  db = await connectDb();
  await ensureIndexes(db);
  await ensureDefaultCategories(db);
  initAuth();

  const app = createApp();
  server = await new Promise<Server>((resolve) => {
    const created = createServer(app);
    created.listen(0, "127.0.0.1", () => resolve(created));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  globalThis.__closeDb = closeDb;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await globalThis.__closeDb();
  await mongo.stop();
  await rm(tempUploadDir, { recursive: true, force: true });
});

declare global {
  var __closeDb: () => Promise<void>;
}

describe("Phase 6 Advanced Search, Filter & Pagination", () => {
  it("filters by search query, category, price range, and sorts correctly", async () => {
    const seller = await registerWithRole("p6-seller@example.test", "seller");
    const admin = await registerWithRole("p6-admin@example.test", "admin");

    const catsRes = await call("/api/categories");
    const categories = catsRes.json.categories as Array<{ id: string; slug: string }>;
    const uiKits = categories.find((c) => c.slug === "ui-kits")!;
    const icons = categories.find((c) => c.slug === "icons-illustrations")!;

    // Create 4 products with different attributes
    const products = [
      { title: "Advanced React UI Kit", cat: uiKits.id, price: 5000, tags: ["react"] },
      { title: "Simple Icon Set", cat: icons.id, price: 1000, tags: ["minimal"] },
      { title: "Professional Figma Kit", cat: uiKits.id, price: 7500, tags: ["figma"] },
      { title: "Basic Icons", cat: icons.id, price: 500, tags: ["vector"] },
    ];

    for (const p of products) {
      const asset = await uploadFile(seller.token, `${p.title}.zip`, "application/zip", "PKdata");
      const assetId = (asset.json.file as { id: string }).id;

      const createRes = await call("/api/seller/products", {
        method: "POST",
        token: seller.token,
        body: {
          title: p.title,
          summary: "Summary for " + p.title,
          description: "Description for " + p.title + " that is long enough.",
          whatsIncluded: ["File"],
          categoryId: p.cat,
          priceCents: p.price,
          fileId: assetId,
          tags: p.tags,
          submitForReview: true,
        },
      });

      // Admin approve
      await call(`/api/admin/products/${createRes.json.product.id}/moderation`, {
        method: "PATCH",
        token: admin.token,
        body: { decision: "approve", reason: "OK" },
      });
    }

    // 1. Search filter
    const searchRes = await call("/api/products?search=React");
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.total, 1);
    assert.equal(searchRes.json.products[0].title, "Advanced React UI Kit");

    // 2. Category filter
    const catRes = await call(`/api/products?category=${icons.slug}`);
    assert.equal(catRes.status, 200);
    assert.equal(catRes.json.total, 2);
    assert.ok(searchRes.json.products.every(p => p.category.slug === "icons-illustrations"));

    // 3. Price range filter
    const priceRes = await call("/api/products?minPrice=600&maxPrice=1200");
    assert.equal(priceRes.status, 200);
    console.log("Price filter response:", JSON.stringify(priceRes.json, null, 2));
    console.log("DEBUG: All products in DB:", await call("/api/products").then(r => r.json.products.map((p: { title: string; priceCents: number }) => ({ title: p.title, priceCents: p.priceCents }))));
    assert.equal(priceRes.json.total, 1);
    assert.equal(priceRes.json.products[0].title, "Simple Icon Set");

    // 4. Sorting (Price Asc)
    const sortAscRes = await call("/api/products?sort=price-asc");
    assert.equal(sortAscRes.status, 200);
    const ascPrices = sortAscRes.json.products.map((p: { priceCents: number }) => p.priceCents);
    assert.deepEqual(ascPrices, [500, 1000, 5000, 7500]);

    // 5. Pagination
    const pageRes = await call("/api/products?limit=2&page=2");
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.json.total, 4);
    assert.equal(pageRes.json.products.length, 2);
    assert.equal(pageRes.json.page, 2);
  });
});

/* ── Wishlist integration tests ────────────────────────────────────────────────────────── */

describe("Wishlist Integration", () => {
  async function authHeader(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }

  it("should add a product to the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    const res = await call("/api/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.wishlistItem);
    assert.equal(res.json.wishlistItem.productId, product._id);
  });

  it("should prevent adding the same product to wishlist twice", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    // First add
    await call("/api/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    // Second add should fail (duplicate)
    const res = await call("/api/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    assert.equal(res.status, 400);
    assert.ok(res.json.error?.includes("already in wishlist") || res.json.error?.includes("duplicate"));
  });

  it("should remove a product from the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    await call("/api/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    const res = await call(`/api/wishlist/${product._id}`, {
      method: "DELETE",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.success);
  });

  it("should return the buyer's wishlist with pagination", async () => {
    const buyerToken = await loginAsBuyer();
    // Add a few products
    const products = await getFirstThreeApprovedProducts();
    for (const p of products) {
      await call("/api/wishlist", {
        method: "POST",
        token: buyerToken,
        body: { productId: p._id },
      });
    }
    const res = await call("/api/wishlist", {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.items.length > 0);
    assert.ok(res.json.total > 0);
  });

  it("should prevent non-buyer from accessing wishlist", async () => {
    const sellerToken = await loginAsSeller();
    const res = await call("/api/wishlist", {
      method: "GET",
      token: sellerToken,
    });
    assert.equal(res.status, 403);
  });

  it("should return 404 for non-existent product in wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const fakeId = new ObjectId().toString();
    const res = await call(`/api/wishlist/${fakeId}`, {
      method: "DELETE",
      token: buyerToken,
    });
    assert.equal(res.status, 404);
  });

  it("should check if a product is in the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    // Add product first
    await call("/api/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    const res = await call("/api/wishlist/check/:productId".replace(":productId", product._id), {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.inWishlist);
  });
});
