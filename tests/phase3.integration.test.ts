import assert from "node:assert/strict";
import { type AddressInfo, createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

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

/** Remove every active admin except the one identified by `keepEmail` so a test
 *  can establish a deterministic sole-admin scenario regardless of earlier tests. */
async function clearActiveAdminsExcept(keepEmail: string) {
  await db.collection("user").deleteMany({ role: "admin", status: "active", email: { $ne: keepEmail } });
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "pixelmart_phase3_test";
  process.env.MONGO_TRANSACTIONS = "false";
  process.env.JWT_SECRET = "test-jwt-signing-secret-0123456789";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-0123456789";

  const { connectDb, closeDb } = await import("../src/config/db.js");
  const { ensureIndexes } = await import("../src/config/indexes.js");
  const { initAuth } = await import("../src/config/auth.js");
  const { createApp } = await import("../src/app.js");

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

describe("Phase 3 RBAC and User Management", () => {
  it("allows admin to list users with pagination and filtering", async () => {
    const adminAcc = await registerAndGetToken("admin1@example.test");
    await setRole("admin1@example.test", "admin");
    const adminToken = adminAcc.token;

    await registerAndGetToken("buyer1@example.test");
    await registerAndGetToken("seller1@example.test");
    await setRole("seller1@example.test", "seller");

    const res = await call("/api/admin/users?limit=10", { token: adminToken });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json?.users));
    assert.ok(Number(res.json?.total) >= 3);

    const buyerRes = await call("/api/admin/users?role=buyer", { token: adminToken });
    assert.equal(buyerRes.status, 200);
    const users = buyerRes.json?.users as Array<{ role: string }>;
    assert.ok(users.every((u) => u.role === "buyer"));
  });

  it("prevents non-admins from accessing user management endpoints", async () => {
    const buyerAcc = await registerAndGetToken("regularbuyer@example.test");
    const res = await call("/api/admin/users", { token: buyerAcc.token });
    assert.equal(res.status, 403);
    assert.equal(res.json?.code, "FORBIDDEN");
  });

  it("allows admin to change user role and status", async () => {
    const adminAcc = await registerAndGetToken("admin2@example.test");
    await setRole("admin2@example.test", "admin");
    const adminToken = adminAcc.token;

    const targetAcc = await registerAndGetToken("target@example.test");
    const targetId = targetAcc.user?.id;
    assert.ok(targetId);

    // Change role to seller
    const roleRes = await call(`/api/admin/users/${targetId}/role`, {
      method: "PATCH",
      token: adminToken,
      body: { role: "seller" },
    });
    assert.equal(roleRes.status, 200);

    const storedUser = await db.collection("user").findOne({ email: "target@example.test" });
    assert.equal(storedUser.role, "seller");

    // Block user
    const statusRes = await call(`/api/admin/users/${targetId}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "blocked" },
    });
    assert.equal(statusRes.status, 200);

    const blockedStored = await db.collection("user").findOne({ email: "target@example.test" });
    assert.equal(blockedStored.status, "blocked");
  });

  it("enforces last-active-admin protection (cannot block or demote the last active admin)", async () => {
    // Establish a deterministic scenario: soleadmin is the ONLY active admin,
    // independent of data left by earlier tests.
    await clearActiveAdminsExcept("soleadmin@example.test");

    const adminAcc = await registerAndGetToken("soleadmin@example.test");
    await setRole("soleadmin@example.test", "admin");
    const adminId = adminAcc.user?.id;
    assert.ok(adminId);
    const adminToken = adminAcc.token;

    // Try to block sole admin -> 403 CANNOT_DEMOTE_BLOCK_LAST_ADMIN
    const blockRes = await call(`/api/admin/users/${adminId}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "blocked" },
    });
    assert.equal(blockRes.status, 403);
    assert.equal(blockRes.json?.code, "CANNOT_DEMOTE_BLOCK_LAST_ADMIN");

    // Try to demote sole admin -> 403 CANNOT_DEMOTE_BLOCK_LAST_ADMIN
    const demoteRes = await call(`/api/admin/users/${adminId}/role`, {
      method: "PATCH",
      token: adminToken,
      body: { role: "buyer" },
    });
    assert.equal(demoteRes.status, 403);
    assert.equal(demoteRes.json?.code, "CANNOT_DEMOTE_BLOCK_LAST_ADMIN");

    // Verify the admin remains active and retains the admin role.
    const stored = await db.collection("user").findOne({ email: "soleadmin@example.test" });
    assert.ok(stored);
    assert.equal(stored.role, "admin");
    assert.equal(stored.status, "active");
  });

  it("allows blocking or demoting an admin when another active admin remains", async () => {
    // Three active admins exist so no action leaves the system without an admin.
    const adminAAcc = await registerAndGetToken("admina@example.test");
    await setRole("admina@example.test", "admin");
    const adminBAcc = await registerAndGetToken("adminb@example.test");
    await setRole("adminb@example.test", "admin");
    const adminCAcc = await registerAndGetToken("adminc@example.test");
    await setRole("adminc@example.test", "admin");

    const adminAToken = adminAAcc.token;
    const adminBId = adminBAcc.user?.id;
    const adminCId = adminCAcc.user?.id;
    assert.ok(adminBId);
    assert.ok(adminCId);

    // adminA blocks adminB (an active admin) -> allowed because adminA remains.
    const blockRes = await call(`/api/admin/users/${adminBId}/status`, {
      method: "PATCH",
      token: adminAToken,
      body: { status: "blocked" },
    });
    assert.equal(blockRes.status, 200);

    // adminA demotes adminC (an active admin) -> allowed because adminA remains.
    const demoteRes = await call(`/api/admin/users/${adminCId}/role`, {
      method: "PATCH",
      token: adminAToken,
      body: { role: "buyer" },
    });
    assert.equal(demoteRes.status, 200);
  });

  it("prevents an admin from changing their own role when other admins exist", async () => {
    // Two active admins exist so last-active-admin does not apply; only
    // self-modification protection should fire.
    const adminAAcc = await registerAndGetToken("selfa@example.test");
    await setRole("selfa@example.test", "admin");
    await registerAndGetToken("selfb@example.test");
    await setRole("selfb@example.test", "admin");

    const adminAId = adminAAcc.user?.id;
    assert.ok(adminAId);
    const adminAToken = adminAAcc.token;

    // adminA tries to change its own role -> 403 FORBIDDEN (self-modification).
    const res = await call(`/api/admin/users/${adminAId}/role`, {
      method: "PATCH",
      token: adminAToken,
      body: { role: "buyer" },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json?.code, "FORBIDDEN");

    // Role unchanged.
    const stored = await db.collection("user").findOne({ email: "selfa@example.test" });
    assert.equal(stored.role, "admin");
  });

  it("blocked users are denied access to all protected APIs", async () => {
    const acc = await registerAndGetToken("willblock@example.test");
    const token = acc.token;
    assert.equal((await call("/api/me", { token })).status, 200);

    await db.collection("user").updateOne({ email: "willblock@example.test" }, { $set: { status: "blocked" } });

    const meRes = await call("/api/me", { token });
    assert.equal(meRes.status, 403);
    assert.equal(meRes.json?.code, "ACCOUNT_BLOCKED");

    const buyerPing = await call("/api/buyer/ping", { token });
    assert.equal(buyerPing.status, 403);
    assert.equal(buyerPing.json?.code, "ACCOUNT_BLOCKED");
  });
});
