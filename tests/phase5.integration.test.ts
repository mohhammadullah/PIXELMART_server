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

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.startsWith("image/")) {
    const buf = Buffer.from(await response.arrayBuffer());
    return { status: response.status, json: {} as Record<string, unknown>, buffer: buf, contentType };
  }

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
  contents: Uint8Array | string,
  purpose: "asset" | "preview" = "asset",
) {
  const form = new FormData();
  form.append("purpose", purpose);
  const bytes = typeof contents === "string" ? Buffer.from(contents) : Buffer.from(contents);
  form.append("file", new File([bytes], filename, { type: mimeType }));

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

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

before(async () => {
  mongo = await MongoMemoryServer.create();
  tempUploadDir = path.join(os.tmpdir(), `pixelmart-p5-uploads-${Date.now()}`);
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "pixelmart_phase5_test";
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

describe("Phase 5 database, categories, and file upload security", () => {
  it("creates product/category/file indexes and idempotent taxonomy categories", async () => {
    const productIndexes = await db.collection("products").indexes();
    assert.ok(productIndexes.some((idx: { name: string }) => idx.name === "product_slug_unique"));
    assert.ok(productIndexes.some((idx: { name: string }) => idx.name === "product_text_search"));

    const catsRes = await call("/api/categories");
    assert.equal(catsRes.status, 200);
    const categories = catsRes.json.categories as Array<{ id: string; slug: string; productCount: number }>;
    assert.ok(categories.length >= 6);
    assert.ok(categories.some((c) => c.slug === "ui-kits"));
  });

  it("enforces role and file validation on seller uploads without leaking storage keys", async () => {
    const buyer = await registerWithRole("p5-buyer-upload@example.test", "buyer");
    const seller = await registerWithRole("p5-seller-upload@example.test", "seller");

    // Buyer forbidden
    const buyerUpload = await uploadFile(buyer.token, "kit.zip", "application/zip", "PK\x03\x04test");
    assert.equal(buyerUpload.status, 403);

    // Reject executable extension
    const exeUpload = await uploadFile(seller.token, "malware.exe", "application/octet-stream", "MZ");
    assert.equal(exeUpload.status, 400);
    assert.equal(exeUpload.json.code, "UNSUPPORTED_FILE_TYPE");

    // Reject empty file
    const emptyUpload = await uploadFile(seller.token, "empty.zip", "application/zip", "");
    assert.equal(emptyUpload.status, 400);
    assert.equal(emptyUpload.json.code, "EMPTY_FILE");

    // Reject non-image as preview
    const badPreview = await uploadFile(seller.token, "archive.zip", "application/zip", "PK", "preview");
    assert.equal(badPreview.status, 400);

    // Accept valid zip asset and png preview
    const validAsset = await uploadFile(seller.token, "editorial-ui.zip", "application/zip", "PK\x03\x04zip-data");
    assert.equal(validAsset.status, 201);
    const fileDto = validAsset.json.file as Record<string, unknown>;
    assert.ok(fileDto.id);
    assert.equal(fileDto.storageKey, undefined);
    assert.equal(fileDto.originalName, "editorial-ui.zip");

    const validPreview = await uploadFile(seller.token, "cover.png", "image/png", TINY_PNG, "preview");
    assert.equal(validPreview.status, 201);
  });
});

describe("Phase 5 product CRUD, ownership, moderation, and public discovery", () => {
  it("enforces ownership, rejects forged fields, hides non-approved products, and publishes after approval", async () => {
    const sellerA = await registerWithRole("p5-seller-a@example.test", "seller", "Studio Alpha");
    const sellerB = await registerWithRole("p5-seller-b@example.test", "seller", "Studio Beta");
    const admin = await registerWithRole("p5-admin@example.test", "admin", "Moderator");
    const buyer = await registerWithRole("p5-buyer@example.test", "buyer", "Buyer One");

    const catsRes = await call("/api/categories");
    const uiKits = (catsRes.json.categories as Array<{ id: string; slug: string }>).find(
      (c) => c.slug === "ui-kits",
    )!;

    const assetA = await uploadFile(sellerA.token, "alpha-kit.zip", "application/zip", "PK\x03\x04alpha");
    const previewA = await uploadFile(sellerA.token, "alpha-cover.png", "image/png", TINY_PNG, "preview");
    const assetAId = (assetA.json.file as { id: string }).id;
    const previewAId = (previewA.json.file as { id: string }).id;

    // Reject client-supplied sellerId or status
    const forgedRes = await call("/api/seller/products", {
      method: "POST",
      token: sellerA.token,
      body: {
        title: "Forged Status Kit",
        summary: "Attempting to skip moderation review.",
        description: "Detailed description exceeding twenty characters for validation.",
        whatsIncluded: ["Figma file"],
        categoryId: uiKits.id,
        priceCents: 2400,
        fileId: assetAId,
        status: "approved",
        sellerId: sellerB.user.id,
      },
    });
    assert.equal(forgedRes.status, 400);
    assert.equal(forgedRes.json.code, "VALIDATION_ERROR");

    // Seller B cannot use Seller A's fileId
    const hijackFileRes = await call("/api/seller/products", {
      method: "POST",
      token: sellerB.token,
      body: {
        title: "Stolen File Product",
        summary: "Trying to attach another seller file.",
        description: "Detailed description exceeding twenty characters for validation.",
        whatsIncluded: ["ZIP archive"],
        categoryId: uiKits.id,
        priceCents: 1900,
        fileId: assetAId,
      },
    });
    assert.equal(hijackFileRes.status, 403);

    // Create draft product as Seller A
    const createRes = await call("/api/seller/products", {
      method: "POST",
      token: sellerA.token,
      body: {
        title: "Pixel Grid System",
        summary: "Modular layout components and tokens for editorial storefronts.",
        description:
          "A curated digital component kit built with strict typography scales, responsive grids, and accessible form primitives.",
        whatsIncluded: ["48 responsive components", "Design token JSON", "Documentation PDF"],
        categoryId: uiKits.id,
        tags: ["Design-System", "Editorial"],
        priceCents: 3800,
        fileId: assetAId,
        previewFileId: previewAId,
        submitForReview: false,
      },
    });
    assert.equal(createRes.status, 201);
    const created = createRes.json.product as {
      id: string;
      slug: string;
      status: string;
      tags: string[];
    };
    assert.equal(created.status, "draft");
    assert.deepEqual(created.tags, ["design-system", "editorial"]);

    // Draft is NOT visible publicly
    assert.equal((await call(`/api/products/${created.slug}`)).status, 404);
    assert.equal((await call(`/api/products/${created.id}/preview`)).status, 404);
    const publicBefore = await call("/api/products");
    assert.equal((publicBefore.json.products as Array<{ id: string }>).some((p) => p.id === created.id), false);

    // Seller B cannot read, edit, or delete Seller A's product
    assert.equal((await call(`/api/seller/products/${created.id}`, { token: sellerB.token })).status, 403);
    assert.equal(
      (
        await call(`/api/seller/products/${created.id}`, {
          method: "PATCH",
          token: sellerB.token,
          body: { title: "Hijacked Title" },
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(`/api/seller/products/${created.id}`, { method: "DELETE", token: sellerB.token })).status,
      403,
    );

    // Admin cannot approve a draft before submission
    const draftModerate = await call(`/api/admin/products/${created.id}/moderation`, {
      method: "PATCH",
      token: admin.token,
      body: { decision: "approve" },
    });
    assert.equal(draftModerate.status, 400);
    assert.equal(draftModerate.json.code, "PRODUCT_IS_DRAFT");

    // Seller A submits product for review
    const submitRes = await call(`/api/seller/products/${created.id}`, {
      method: "PATCH",
      token: sellerA.token,
      body: { submitForReview: true },
    });
    assert.equal(submitRes.status, 200);
    assert.equal((submitRes.json.product as { status: string }).status, "pending");

    // Still hidden publicly while pending
    assert.equal((await call(`/api/products/${created.slug}`)).status, 404);

    // Non-admin cannot moderate
    assert.equal(
      (
        await call(`/api/admin/products/${created.id}/moderation`, {
          method: "PATCH",
          token: buyer.token,
          body: { decision: "approve" },
        })
      ).status,
      403,
    );

    // Reject requires a non-empty reason
    assert.equal(
      (
        await call(`/api/admin/products/${created.id}/moderation`, {
          method: "PATCH",
          token: admin.token,
          body: { decision: "reject", reason: "" },
        })
      ).status,
      400,
    );

    // Admin approves product
    const approveRes = await call(`/api/admin/products/${created.id}/moderation`, {
      method: "PATCH",
      token: admin.token,
      body: { decision: "approve", reason: "Clean packaging and clear deliverables." },
    });
    assert.equal(approveRes.status, 200);
    assert.equal((approveRes.json.product as { status: string }).status, "approved");

    // Now visible publicly in list, category page, detail endpoint, and preview image
    const publicList = await call("/api/products");
    assert.equal(publicList.status, 200);
    const listed = publicList.json.products as Array<{ id: string; storageKey?: string }>;
    assert.ok(listed.some((p) => p.id === created.id));

    const categoryRes = await call(`/api/categories/${uiKits.slug}`);
    assert.equal(categoryRes.status, 200);
    assert.ok((categoryRes.json.products as Array<{ id: string }>).some((p) => p.id === created.id));

    const detailRes = await call(`/api/products/${created.slug}`);
    assert.equal(detailRes.status, 200);
    const detail = detailRes.json.product as Record<string, unknown>;
    assert.equal(detail.title, "Pixel Grid System");
    assert.equal(detail.fileId, undefined); // private fileId not exposed on public DTO
    assert.equal(detail.previewUrl, `/api/products/${created.id}/preview`);

    const previewImg = await call(`/api/products/${created.id}/preview`);
    assert.equal(previewImg.status, 200);
    assert.equal(previewImg.contentType, "image/png");

    // Editing an approved product returns it to pending (hides from public until re-approved)
    const editApproved = await call(`/api/seller/products/${created.id}`, {
      method: "PATCH",
      token: sellerA.token,
      body: { priceCents: 4200 },
    });
    assert.equal(editApproved.status, 200);
    assert.equal((editApproved.json.product as { status: string }).status, "pending");
    assert.equal((await call(`/api/products/${created.slug}`)).status, 404);

    // Blocked seller is denied
    await db.collection("user").updateOne({ email: "p5-seller-a@example.test" }, { $set: { status: "blocked" } });
    const blockedRes = await call("/api/seller/products", { token: sellerA.token });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.json.code, "ACCOUNT_BLOCKED");

    // Unblock and delete own product
    await db.collection("user").updateOne({ email: "p5-seller-a@example.test" }, { $set: { status: "active" } });
    const delRes = await call(`/api/seller/products/${created.id}`, {
      method: "DELETE",
      token: sellerA.token,
    });
    assert.equal(delRes.status, 200);
    assert.equal((await call(`/api/seller/products/${created.id}`, { token: sellerA.token })).status, 404);
  });
});
