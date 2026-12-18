import assert from "node:assert/strict";
import { type AddressInfo, createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
// Loaded dynamically in before() — a static import would evaluate env.ts
// before process.env.MONGODB_URI points at the in-memory server.
let idFilter: typeof import("../src/config/db.js").idFilter;

function cookieFrom(setCookie: string | null): string | null {
  const match = setCookie?.match(/(pixelmart\.session_token)=([^;]+)/);
  return match ? `${match[1]}=${match[2]}` : null;
}

async function call(
  path: string,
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
    json: json as Record<string, unknown>,
    cookie: cookieFrom(response.headers.get("set-cookie")),
  };
}

async function registerAndGetToken(email: string, password = "Password123!") {
  const result = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name: "Test User", email, password },
  });
  const tokenResult = await call("/api/auth/session-token", { cookie: result.cookie });
  return {
    cookie: result.cookie,
    token: tokenResult.json?.token as string | undefined,
    user: tokenResult.json?.user as { id: string; email: string; role: string; status: string } | undefined,
  };
}

async function setRole(email: string, role: string, status: string = "active") {
  await db.collection("user").updateOne({ email }, { $set: { role, status } });
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "pixelmart_phase4_test";
  process.env.MONGO_TRANSACTIONS = "false";
  process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";

  const { connectDb, closeDb, idFilter: idFilterFn } = await import("../src/config/db.js");
  const { ensureIndexes } = await import("../src/config/indexes.js");
  const { initAuth } = await import("../src/config/auth.js");
  const { createApp } = await import("../src/app.js");

  idFilter = idFilterFn;
  db = await connectDb();
  await ensureIndexes(db);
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
});

declare global {
  // eslint-disable-next-line no-var
  var __closeDb: () => Promise<void>;
}

describe("Phase 4 Seller Application & Seller Workspace", () => {
  it("allows a buyer to apply to become a seller", async () => {
    const buyerAcc = await registerAndGetToken("apply1@example.test");
    const buyerToken = buyerAcc.token;

    const res = await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Acme Crafts",
          businessDescription: "Handmade artisan goods and crafts.",
        },
      },
    );
    assert.equal(res.status, 201);
    assert.ok(res.json?.application);
    assert.equal(res.json.application.businessName, "Acme Crafts");
    assert.equal(res.json.application.businessDescription, "Handmade artisan goods and crafts.");
    assert.equal(res.json.application.status, "pending");
    assert.equal(res.json.application.userId, buyerAcc.user?.id);

    const stored = await db.collection("seller_applications").findOne({});
    assert.ok(stored);
    assert.equal(stored.status, "pending");
    assert.equal(stored.businessName, "Acme Crafts");
  });

  it("prevents a non-buyer (seller) from applying again", async () => {
    const sellerAcc = await registerAndGetToken("sellernotapply@example.test");
    await setRole("sellernotapply@example.test", "seller");
    const sellerToken = sellerAcc.token;

    const res = await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: sellerToken,
        body: {
          businessName: "Already Seller",
          businessDescription: "I am already a seller.",
        },
      },
    );
    assert.equal(res.status, 400);
    assert.equal(res.json?.code, "ALREADY_SELLER");
  });

  it("prevents applying twice while one application is pending", async () => {
    const buyerAcc = await registerAndGetToken("apply2@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "First Application",
          businessDescription: "First pending application description.",
        },
      },
    );

    const res = await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Second Application",
          businessDescription: "Second application while one is pending.",
        },
      },
    );
    assert.equal(res.status, 409);
    assert.equal(res.json?.code, "APPLICATION_PENDING");
  });

  it("retrieves the signed-in user's application", async () => {
    const buyerAcc = await registerAndGetToken("applyme@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "My Business",
          businessDescription: "My business description for retrieval test.",
        },
      },
    );

    const res = await call("/api/seller-applications/me", { token: buyerToken });
    assert.equal(res.status, 200);
    assert.ok(res.json?.application);
    assert.equal(res.json.application.businessName, "My Business");
    assert.equal(res.json.application.status, "pending");
    assert.equal(res.json.application.userId, buyerAcc.user?.id);
  });

  it("returns null application when the user has none", async () => {
    const buyerAcc = await registerAndGetToken("applynone@example.test");
    const buyerToken = buyerAcc.token;

    const res = await call("/api/seller-applications/me", { token: buyerToken });
    assert.equal(res.status, 200);
    assert.equal(res.json?.application, null);
  });

  it("updates the user's own pending application", async () => {
    const buyerAcc = await registerAndGetToken("applyupdate@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Old Name",
          businessDescription: "Old description here.",
        },
      },
    );

    const res = await call(
      "/api/seller-applications/me",
      {
        method: "PATCH",
        token: buyerToken,
        body: { businessName: "New Name" },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.json?.application.businessName, "New Name");
    assert.equal(res.json?.application.businessDescription, "Old description here.");

    const stored = await db.collection("seller_applications").findOne({
      userId: idFilter(buyerAcc.user!.id),
    });
    assert.ok(stored);
    assert.equal(stored.businessName, "New Name");
  });

  it("prevents updating an application that is already decided", async () => {
    const buyerAcc = await registerAndGetToken("applydecided@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "To Be Decided",
          businessDescription: "Will be decided then updated.",
        },
      },
    );

    const adminAcc = await registerAndGetToken("admindecide@example.test");
    await setRole("admindecide@example.test", "admin");
    const adminToken = adminAcc.token;

    const appRes = await call("/api/seller-applications/me", { token: buyerToken });
    const appId = appRes.json?.application.id;

    await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "approve", reason: "Looks good" },
      },
    );

    const updateRes = await call(
      "/api/seller-applications/me",
      {
        method: "PATCH",
        token: buyerToken,
        body: { businessName: "Trying To Update" },
      },
    );
    assert.equal(updateRes.status, 404);
    assert.equal(updateRes.json?.code, "APPLICATION_NOT_FOUND");
  });

  it("allows an admin to list seller applications with pagination", async () => {
    const adminAcc = await registerAndGetToken("adminlist@example.test");
    await setRole("adminlist@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("listbuyer@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "List Business 1",
          businessDescription: "First listed business.",
        },
      },
    );

    const res = await call("/api/admin/seller-applications", { token: adminToken });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json?.applications));
    assert.ok(res.json?.applications.length >= 1);
    assert.equal(res.json.applications[0].businessName, "List Business 1");
    assert.equal(res.json.applications[0].status, "pending");
    assert.equal(res.json.applications[0].applicantEmail, "listbuyer@example.test");
    assert.ok(res.json.applications[0].applicantName);
  });

  it("filters seller applications by status", async () => {
    const adminAcc = await registerAndGetToken("adminfilter@example.test");
    await setRole("adminfilter@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("filterbuyer@example.test");
    const buyerToken = buyerAcc.token;

    const appRes = await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Filter Biz",
          businessDescription: "To be decided for filtering.",
        },
      },
    );
    const appId = appRes.json?.application.id;

    await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "reject", reason: "Not a fit" },
      },
    );

    const pendingRes = await call(
      "/api/admin/seller-applications?status=pending",
      { token: adminToken },
    );
    assert.equal(pendingRes.status, 200);
    assert.ok(pendingRes.json.applications.every((a: { status: string }) => a.status === "pending"));

    const rejectedRes = await call(
      "/api/admin/seller-applications?status=rejected",
      { token: adminToken },
    );
    assert.equal(rejectedRes.status, 200);
    assert.ok(
      rejectedRes.json.applications.some((a: { status: string; id: string }) => a.id === appId),
    );
  });

  it("allows an admin to get a single seller application", async () => {
    const adminAcc = await registerAndGetToken("adminget@example.test");
    await setRole("adminget@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("getbuyer@example.test");
    const buyerToken = buyerAcc.token;

    const appRes = await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Get Biz",
          businessDescription: "To be retrieved by admin.",
        },
      },
    );
    const appId = appRes.json?.application.id;

    const res = await call(`/api/admin/seller-applications/${appId}`, { token: adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.json?.application.id, appId);
    assert.equal(res.json?.application.businessName, "Get Biz");
    assert.equal(res.json?.application.applicantEmail, "getbuyer@example.test");
  });

  it("returns 404 for a nonexistent seller application", async () => {
    const adminAcc = await registerAndGetToken("admin404@example.test");
    await setRole("admin404@example.test", "admin");
    const adminToken = adminAcc.token;

    const res = await call(`/api/admin/seller-applications/000000000000000000000000`, {
      token: adminToken,
    });
    assert.equal(res.status, 404);
    assert.equal(res.json?.code, "APPLICATION_NOT_FOUND");
  });

  it("allows an admin to approve an application and promote the user to seller", async () => {
    const adminAcc = await registerAndGetToken("adminapprove@example.test");
    await setRole("adminapprove@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("approvebuyer@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Approve Biz",
          businessDescription: "To be approved.",
        },
      },
    );
    const appRes = await call("/api/seller-applications/me", { token: buyerToken });
    const appId = appRes.json?.application.id;

    const decisionRes = await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "approve", reason: "Great business" },
      },
    );
    assert.equal(decisionRes.status, 200);
    assert.equal(decisionRes.json?.application.decision, "approve");

    const storedApp = await db.collection("seller_applications").findOne({
      userId: idFilter(buyerAcc.user!.id),
      businessName: "Approve Biz",
    });
    assert.ok(storedApp);
    assert.equal(storedApp.status, "approved");

    const storedUser = await db.collection("user").findOne({ email: "approvebuyer@example.test" });
    assert.ok(storedUser);
    assert.equal(storedUser.role, "seller");
  });

  it("allows an admin to reject an application without promoting the user", async () => {
    const adminAcc = await registerAndGetToken("adminreject@example.test");
    await setRole("adminreject@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("rejectbuyer@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Reject Biz",
          businessDescription: "To be rejected.",
        },
      },
    );
    const appRes = await call("/api/seller-applications/me", { token: buyerToken });
    const appId = appRes.json?.application.id;

    const decisionRes = await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "reject", reason: "Incomplete details" },
      },
    );
    assert.equal(decisionRes.status, 200);
    assert.equal(decisionRes.json?.application.decision, "reject");

    const storedApp = await db.collection("seller_applications").findOne({
      userId: idFilter(buyerAcc.user!.id),
      businessName: "Reject Biz",
    });
    assert.ok(storedApp);
    assert.equal(storedApp.status, "rejected");

    const storedUser = await db.collection("user").findOne({ email: "rejectbuyer@example.test" });
    assert.ok(storedUser);
    assert.equal(storedUser.role, "buyer");
  });

  it("prevents a non-admin from accessing admin application endpoints", async () => {
    const buyerAcc = await registerAndGetToken("regularadmin@example.test");
    const buyerToken = buyerAcc.token;

    const listRes = await call("/api/admin/seller-applications", { token: buyerToken });
    assert.equal(listRes.status, 403);
    assert.equal(listRes.json?.code, "FORBIDDEN");

    const decisionRes = await call(
      "/api/admin/seller-applications/000000000000000000000000/decision",
      {
        method: "PATCH",
        token: buyerToken,
        body: { decision: "reject" },
      },
    );
    assert.equal(decisionRes.status, 403);
    assert.equal(decisionRes.json?.code, "FORBIDDEN");
  });

  it("prevents deciding an already decided application", async () => {
    const adminAcc = await registerAndGetToken("admindouble@example.test");
    await setRole("admindouble@example.test", "admin");
    const adminToken = adminAcc.token;

    const buyerAcc = await registerAndGetToken("doublebuyer@example.test");
    const buyerToken = buyerAcc.token;

    await call(
      "/api/seller-applications",
      {
        method: "POST",
        token: buyerToken,
        body: {
          businessName: "Double Decide",
          businessDescription: "Decided twice.",
        },
      },
    );
    const appRes = await call("/api/seller-applications/me", { token: buyerToken });
    const appId = appRes.json?.application.id;

    await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "reject", reason: "First decision" },
      },
    );

    const secondRes = await call(
      `/api/admin/seller-applications/${appId}/decision`,
      {
        method: "PATCH",
        token: adminToken,
        body: { decision: "approve", reason: "Second decision" },
      },
    );
    assert.equal(secondRes.status, 400);
    assert.equal(secondRes.json?.code, "APPLICATION_ALREADY_DECIDED");
  });

  it("requires authentication to create a seller application", async () => {
    const res = await call(
      "/api/seller-applications",
      {
        method: "POST",
        body: {
          businessName: "No Auth",
          businessDescription: "No token.",
        },
      },
    );
    assert.equal(res.status, 401);
    assert.equal(res.json?.code, "UNAUTHORIZED");
  });
});
