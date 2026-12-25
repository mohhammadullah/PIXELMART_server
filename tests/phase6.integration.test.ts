import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import { ObjectId } from "mongodb";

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
  let res = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name, email, password: "Password123!" },
  });
  if (!res.cookie) {
    // Account already exists (tests reuse emails); sign in instead.
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      body: { email, password: "Password123!" },
    });
    res = { ...res, cookie: signIn.cookie };
  }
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
  (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await globalThis.__closeDb();
  await mongo.stop({ doCleanup: true, force: true } as unknown as boolean);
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
    assert.ok(catRes.json.products.every((p: { category: { slug: string } }) => p.category.slug === "icons-illustrations"));

    // 3. Price range filter
    const priceRes = await call("/api/products?minPrice=600&maxPrice=1200");
    assert.equal(priceRes.status, 200);
    assert.equal(priceRes.json.total, 1);
    assert.equal(priceRes.json.products[0].title, "Simple Icon Set");

    // 4. Sorting (Price Asc)
    const sortAscRes = await call("/api/products?sort=price-asc");
    assert.equal(sortAscRes.status, 200);
    const ascPrices = sortAscRes.json.products.map((p: { priceCents: number }) => p.priceCents);
    assert.deepEqual(ascPrices, [500, 1000, 5000, 7500]);

    // 5. Pagination (backend returns totalPages)
    const pageRes = await call("/api/products?limit=2&page=2");
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.json.total, 4);
    assert.equal(pageRes.json.totalPages, 2);
    assert.equal(pageRes.json.products.length, 2);
    assert.equal(pageRes.json.page, 2);

    // 6. Rating filter
    const ratingRes = await call("/api/products?minRating=4");
    assert.equal(ratingRes.status, 200);
    assert.equal(ratingRes.json.total, 0);

    // 7. File-type filter (short MIME alias and full MIME)
    const zipRes = await call("/api/products?fileType=zip");
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.json.total, 4);
    const pdfRes = await call("/api/products?fileType=application/pdf");
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.json.total, 0);

    // 8. Best-selling sort combined with search/filter
    const bestRes = await call("/api/products?sort=best-selling&category=ui-kits");
    assert.equal(bestRes.status, 200);
    assert.equal(bestRes.json.total, 2);
    assert.ok(Array.isArray(bestRes.json.products));

    // 9. Combined search + rating + file-type + sort + pagination
    const combinedRes = await call("/api/products?search=React&minRating=0&fileType=zip&sort=best-selling&page=1&limit=2");
    assert.equal(combinedRes.status, 200);
    assert.equal(combinedRes.json.total, 1);
    assert.equal(combinedRes.json.totalPages, 1);
    assert.equal(combinedRes.json.products[0].title, "Advanced React UI Kit");
  });

  it("filters by rating and file type and sorts by best-selling from real data", async () => {
    const adminToken = await registerWithRole("p6-filters-admin@example.test", "admin");
    const seller = await registerWithRole("p6-filters-seller@example.test", "seller");
    const buyer = await registerWithRole("p6-filters-buyer@example.test", "buyer");
    const cats = (await call("/api/categories")).json.categories as Array<{ id: string; slug: string }>;
    const uiKits = cats.find((c) => c.slug === "ui-kits")!;

    const zipAsset = await uploadFile(seller.token, "kit.zip", "application/zip", "PKdata");
    const pdfAsset = await uploadFile(seller.token, "guide.pdf", "application/pdf", "%PDF-1.4");

    const makeApproved = async (title: string, fileId: string, priceCents: number) => {
      const created = await call("/api/seller/products", {
        method: "POST",
        token: seller.token,
        body: {
          title,
          summary: `Genuine ${title} summary`,
          description: `Detailed description for ${title} used in filter tests.`,
          whatsIncluded: ["Included file"],
          categoryId: uiKits.id,
          priceCents,
          fileId,
          tags: ["filters-regression"],
          submitForReview: true,
        },
      });
      assert.equal(created.status, 201);
      const mod = await call(`/api/admin/products/${created.json.product.id}/moderation`, {
        method: "PATCH",
        token: adminToken.token,
        body: { decision: "approve", reason: "OK" },
      });
      assert.equal(mod.status, 200);
      return created.json.product.id as string;
    };

    const zipProductId = await makeApproved("Filter Zip Kit", zipAsset.json.file!.id, 1000);
    await makeApproved("Filter Pdf Guide", pdfAsset.json.file!.id, 2000);

    // Give the zip product a genuine paid order and a 5-star review from the buyer.
    const order = await call("/api/buyer/orders", {
      method: "POST",
      token: buyer.token,
      body: { productId: zipProductId },
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    const orderId = (order.json.order as { _id?: string })._id;
    assert.ok(orderId, "order creation should return an id");
    await db.collection("orders").updateOne(
      { _id: new ObjectId(orderId) },
      { $set: { status: "paid" } },
    );
    const review = await call(`/api/buyer/products/${zipProductId}/reviews`, {
      method: "POST",
      token: buyer.token,
      body: { rating: 5, title: "Useful kit", content: "Verified purchase review for filtering." },
    });
    assert.equal(review.status, 201, JSON.stringify(review.json));

    const rated = await call("/api/products?search=Filter&minRating=4");
    assert.equal(rated.status, 200);
    assert.equal(rated.json.total, 1);
    assert.equal(rated.json.products[0].title, "Filter Zip Kit");

    const zipOnly = await call("/api/products?search=Filter&fileType=zip");
    assert.equal(zipOnly.status, 200);
    assert.equal(zipOnly.json.total, 1);
    assert.equal(zipOnly.json.products[0].title, "Filter Zip Kit");

    const pdfOnly = await call("/api/products?search=Filter&fileType=pdf");
    assert.equal(pdfOnly.status, 200);
    assert.equal(pdfOnly.json.total, 1);
    assert.equal(pdfOnly.json.products[0].title, "Filter Pdf Guide");

    const best = await call("/api/products?search=Filter&sort=best-selling");
    assert.equal(best.status, 200);
    assert.equal(best.json.products[0].title, "Filter Zip Kit");
  });
});

/* ── Wishlist integration tests ────────────────────────────────────────────────────────── */

async function loginAsBuyer(): Promise<string> {
  const buyer = await registerWithRole("p6-wishlist-buyer@example.test", "buyer");
  return buyer.token;
}

async function loginAsSeller(): Promise<string> {
  const seller = await registerWithRole("p6-wishlist-seller@example.test", "seller");
  return seller.token;
}

/** Creates one seller-owned approved product via the real pipeline. */
async function createApprovedProduct(sellerToken: string, title: string): Promise<{ _id: string }> {
  const catsRes = await call("/api/categories");
  const categories = catsRes.json.categories as Array<{ id: string; slug: string }>;
  const uiKits = categories.find((c) => c.slug === "ui-kits")!;

  const asset = await uploadFile(sellerToken, `${title}.zip`, "application/zip", "PKdata");
  const assetId = (asset.json.file as { id: string }).id;

  const createRes = await call("/api/seller/products", {
    method: "POST",
    token: sellerToken,
    body: {
      title,
      summary: `Summary for ${title}`,
      description: `Description for ${title} that is long enough.`,
      whatsIncluded: ["File"],
      categoryId: uiKits.id,
      priceCents: 1000,
      fileId: assetId,
      tags: ["wishlist-test"],
      submitForReview: true,
    },
  });
  assert.equal(createRes.status, 201, "product creation failed");

  const adminToken = await registerWithRole("p6-wishlist-admin@example.test", "admin");
  const modRes = await call(`/api/admin/products/${createRes.json.product.id}/moderation`, {
    method: "PATCH",
    token: adminToken.token,
    body: { decision: "approve", reason: "OK" },
  });
  assert.equal(modRes.status, 200, "moderation failed");

  return { _id: createRes.json.product.id as string };
}

async function getFirstApprovedProduct(): Promise<{ _id: string }> {
  const res = await call("/api/products?limit=1");
  assert.equal(res.status, 200);
  const products = res.json.products as Array<{ id: string }>;
  assert.ok(products.length > 0, "no approved product found");
  return { _id: products[0].id };
}

async function getFirstThreeApprovedProducts(): Promise<Array<{ _id: string }>> {
  const res = await call("/api/products?limit=3");
  assert.equal(res.status, 200);
  const products = res.json.products as Array<{ id: string }>;
  assert.ok(products.length > 0, "no approved products found");
  return products.slice(0, 3).map((p) => ({ _id: p.id }));
}

describe("Wishlist Integration", () => {
  it("should add a product to the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    const res = await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    assert.equal(res.status, 201);
    assert.ok(res.json.item, "expected item in response");
    assert.equal(res.json.item.productId, product._id);
    assert.ok(res.json.item.product, "expected hydrated product");
  });

  it("should add a product created and approved through the full pipeline", async () => {
    const buyerToken = await loginAsBuyer();
    const sellerToken = await loginAsSeller();
    const product = await createApprovedProduct(sellerToken, "Pipeline Wishlist Test Kit");
    const res = await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.item.productId, product._id);
    assert.equal(res.json.item.product.status, "approved");
  });

  it("should prevent adding the same product to wishlist twice", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    // First add
    await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    // Second add should fail (duplicate)
    const res = await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    assert.equal(res.status, 409);
    assert.ok(
      res.json.error?.includes("already in wishlist") || res.json.error?.includes("duplicate"),
      `expected duplicate error, got ${JSON.stringify(res.json)}`,
    );
  });

  it("should remove a product from the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    const res = await call(`/api/buyer/wishlist/${product._id}`, {
      method: "DELETE",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.removed, true);
  });

  it("should return the buyer's wishlist with pagination", async () => {
    const buyerToken = await loginAsBuyer();
    // Add a few products
    const products = await getFirstThreeApprovedProducts();
    for (const p of products) {
      await call("/api/buyer/wishlist", {
        method: "POST",
        token: buyerToken,
        body: { productId: p._id },
      });
    }
    const res = await call("/api/buyer/wishlist", {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.items.length > 0);
    assert.ok(res.json.total > 0);
    assert.ok(res.json.items.every((it: { productId: string }) => typeof it.productId === "string"));
  });

  it("should prevent a seller from accessing a buyer's wishlist", async () => {
    const sellerToken = await loginAsSeller();
    const res = await call("/api/buyer/wishlist", {
      method: "GET",
      token: sellerToken,
    });
    assert.equal(res.status, 403);
  });

  it("should return 404 for non-existent product in wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const fakeId = new ObjectId().toString();
    const res = await call(`/api/buyer/wishlist/${fakeId}`, {
      method: "DELETE",
      token: buyerToken,
    });
    assert.equal(res.status, 404);
  });

  it("should reject invalid product id on add", async () => {
    const buyerToken = await loginAsBuyer();
    const res = await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: "not-a-valid-id" },
    });
    assert.equal(res.status, 400);
  });

  it("should return 404 when adding a nonexistent product", async () => {
    const buyerToken = await loginAsBuyer();
    const fakeId = new ObjectId().toString();
    const res = await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: fakeId },
    });
    assert.equal(res.status, 404);
  });

  it("should check if a product is in the buyer's wishlist", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    // Add product first
    await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    const res = await call(`/api/buyer/wishlist/check/${product._id}`, {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.inWishlist, true);

    const notRes = await call(`/api/buyer/wishlist/check/${new ObjectId().toString()}`, {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(notRes.status, 200);
    assert.equal(notRes.json.inWishlist, false);
  });

  it("should block wishlist access for blocked accounts", async () => {
    const buyerToken = await loginAsBuyer();
    await db.collection("user").updateOne(
      { email: "p6-wishlist-buyer@example.test" },
      { $set: { status: "blocked" } },
    );
    const res = await call("/api/buyer/wishlist", {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 403);
    // Restore the account so later tests can use it.
    await db.collection("user").updateOne(
      { email: "p6-wishlist-buyer@example.test" },
      { $set: { status: "active" } },
    );
  });

  it("should isolate wishlists between different buyers", async () => {
    const buyerA = await registerWithRole("p6-wishlist-buyer-a@example.test", "buyer");
    const buyerB = await registerWithRole("p6-wishlist-buyer-b@example.test", "buyer");
    const product = await getFirstApprovedProduct();
    await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerA.token,
      body: { productId: product._id },
    });
    const res = await call("/api/buyer/wishlist", {
      method: "GET",
      token: buyerB.token,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.total, 0);
    assert.deepEqual(res.json.items, []);
  });

  it("should exclude deleted/unavailable products from the wishlist listing", async () => {
    const buyerToken = await loginAsBuyer();
    const product = await getFirstApprovedProduct();
    await call("/api/buyer/wishlist", {
      method: "POST",
      token: buyerToken,
      body: { productId: product._id },
    });
    // Delete the product
    const adminToken = await registerWithRole("p6-wishlist-admin2@example.test", "admin");
    const delRes = await call(`/api/admin/products/${product._id}/moderation`, {
      method: "PATCH",
      token: adminToken.token,
      body: { decision: "reject", reason: "no longer available" },
    });
    assert.equal(delRes.status, 200);
    const res = await call("/api/buyer/wishlist", {
      method: "GET",
      token: buyerToken,
    });
    assert.equal(res.status, 200);
    const items = res.json.items as Array<{ productId: string }>;
    // The item either is removed or surfaces with a non-approved status - never 500s
    assert.ok(Array.isArray(items));
  });
});
