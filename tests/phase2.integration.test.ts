import assert from "node:assert/strict";
import { type AddressInfo, createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { SignJWT } from "jose";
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

async function register(email: string, password = "Password123!") {
  const result = await call("/api/auth/sign-up/email", {
    method: "POST",
    body: { name: "Test User", email, password, role: "admin", status: "blocked" },
  });
  const tokenResult = await call("/api/auth/session-token", { cookie: result.cookie });
  return { ...result, token: tokenResult.json?.token as string | undefined, cookie: result.cookie };
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "pixelmart_test";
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

  // keep closeDb reachable for teardown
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

describe("Phase 2 database foundation", () => {
  it("creates only the expected collections and the planned indexes", async () => {
    const collections = (await db.listCollections().toArray()).map((c: { name: string }) => c.name).sort();
    assert.deepEqual(collections, [
      "account",
      "categories",
      "files",
      "orders",
      "products",
      "seller_applications",
      "session",
      "user",
      "verification",
      "wishlist",
    ]);

    const userIndexes = await db.collection("user").indexes();
    assert.ok(userIndexes.some((index: { name: string }) => index.name === "user_email_unique"));
    assert.ok(userIndexes.some((index: { name: string }) => index.name === "user_role"));
    assert.ok(userIndexes.some((index: { name: string }) => index.name === "user_status"));
  });
});

describe("Phase 2 authentication", () => {
  it("registers a buyer by default and ignores client-supplied role/status", async () => {
    const result = await register("buyer@example.test");
    assert.equal(result.status, 200);
    assert.equal((result.json?.user as { role?: string } | undefined)?.role, "buyer");

    const stored = await db.collection("user").findOne({ email: "buyer@example.test" });
    assert.equal(stored.role, "buyer");
    assert.equal(stored.status, "active");
  });

  it("logs in, issues a JWT, and logs out", async () => {
    await register("login@example.test");
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "login@example.test", password: "Password123!" },
    });
    assert.equal(signIn.status, 200);
    assert.ok(signIn.cookie);

    const session = await call("/api/auth/session-token", { cookie: signIn.cookie });
    assert.equal(session.status, 200);
    assert.ok(session.json?.token);

    const signOut = await call("/api/auth/sign-out", {
      method: "POST",
      cookie: signIn.cookie,
    });
    assert.equal(signOut.status, 200);

    const afterLogout = await call("/api/auth/session-token", { cookie: signIn.cookie });
    assert.equal(afterLogout.status, 401);
  });

  it("keeps a session usable across independent requests (reload simulation)", async () => {
    const account = await register("reload@example.test");
    const first = await call("/api/me", { token: account.token });
    const secondCookie = await call("/api/auth/session-token", { cookie: account.cookie });
    const second = await call("/api/me", { token: secondCookie.json?.token as string });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal((first.json?.user as { email: string }).email, "reload@example.test");
  });

  it("rejects missing, malformed, forged and expired tokens", async () => {
    assert.equal((await call("/api/me")).status, 401);
    assert.equal((await call("/api/me", { token: "not-a-jwt" })).status, 401);

    const expired = await new SignJWT({ sid: "x", jti: "x" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("x")
      .setIssuer("pixelmart-api")
      .setAudience("pixelmart-client")
      .setIssuedAt(1)
      .setExpirationTime(2)
      .sign(new TextEncoder().encode("test-jwt-signing-secret-0123456789"));

    assert.equal((await call("/api/me", { token: expired })).status, 401);
  });
});

describe("Phase 2 authorization", () => {
  it("prevents role escalation through the profile endpoint", async () => {
    const account = await register("escalate@example.test");
    const response = await call("/api/me", {
      method: "PATCH",
      token: account.token,
      body: { name: "Renamed", role: "admin", status: "active" },
    });
    assert.equal(response.status, 400);
    assert.equal(response.json?.code, "VALIDATION_ERROR");

    const stored = await db.collection("user").findOne({ email: "escalate@example.test" });
    assert.equal(stored.role, "buyer");
  });

  it("enforces buyer, seller and admin route access from database roles", async () => {
    const account = await register("roles@example.test");
    assert.equal((await call("/api/buyer/ping", { token: account.token })).status, 200);
    assert.equal((await call("/api/seller/ping", { token: account.token })).status, 403);
    assert.equal((await call("/api/admin/ping", { token: account.token })).status, 403);

    await db.collection("user").updateOne({ email: "roles@example.test" }, { $set: { role: "seller" } });
    assert.equal((await call("/api/seller/ping", { token: account.token })).status, 200);
    assert.equal((await call("/api/admin/ping", { token: account.token })).status, 403);

    await db.collection("user").updateOne({ email: "roles@example.test" }, { $set: { role: "admin" } });
    assert.equal((await call("/api/admin/ping", { token: account.token })).status, 200);
    assert.equal((await call("/api/buyer/ping", { token: account.token })).status, 200);
  });

  it("blocks a blocked account on every protected route", async () => {
    const account = await register("blocked@example.test");
    assert.equal((await call("/api/me", { token: account.token })).status, 200);

    await db.collection("user").updateOne({ email: "blocked@example.test" }, { $set: { status: "blocked" } });
    const me = await call("/api/me", { token: account.token });
    assert.equal(me.status, 403);
    assert.equal(me.json?.code, "ACCOUNT_BLOCKED");
    assert.equal((await call("/api/admin/ping", { token: account.token })).status, 403);
  });

  it("returns consistent unauthorized responses", async () => {
    const response = await call("/api/admin/ping");
    assert.equal(response.status, 401);
    assert.equal(response.json?.code, "UNAUTHORIZED");
    assert.ok(response.json?.requestId);
  });
});
