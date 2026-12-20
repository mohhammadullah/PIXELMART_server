// Set env BEFORE any imports that parse env (dotenv loads .env which has an Atlas URI)
process.env.NODE_ENV = "test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.MONGODB_DB = "pixelmart";
// Raise the API rate limit for parallel Playwright E2E workers sharing localhost.
process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MAX ?? "10000";
process.env.RECOMMENDATION_RATE_LIMIT_MAX =
  process.env.RECOMMENDATION_RATE_LIMIT_MAX ?? "10000";

import { MongoMemoryServer } from "mongodb-memory-server";
import { createServer } from "node:http";

// Start in-memory MongoDB
const mongo = await MongoMemoryServer.create();

const uri = mongo.getUri();
console.log(`MongoDB memory server URI: ${uri}`);

// Override MONGODB_URI before importing env-dependent modules
process.env.MONGODB_URI = uri;

// Now import env-dependent modules (env.ts parses process.env at import time)
const { connectDb, closeDb, getDb } = await import("../src/config/db.js");
const { ensureIndexes } = await import("../src/config/indexes.js");
const { ensureDefaultCategories } = await import("../src/config/categories.js");
const { initAuth, getAuth } = await import("../src/config/auth.js");
const { createApp } = await import("../src/app.js");

// Connect to DB, ensure indexes, ensure taxonomy categories, init auth, then create app
await connectDb();
await ensureIndexes(getDb());
await ensureDefaultCategories(getDb());
initAuth();

// Seed a test-only admin. Browser e2e cannot elevate a role through the UI,
// so the admin journey (application review queue) needs a seeded account.
// Credentials come from env; the defaults are for local e2e runs only — this
// script is never used outside tests.
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? "admin@pixelmart.test";
const adminPassword = process.env.E2E_ADMIN_PASSWORD ?? "AdminPass123!";
const users = getDb().collection("user");
const existingAdmin = await users.findOne({ email: adminEmail });
if (!existingAdmin) {
  await getAuth().api.signUpEmail({
    body: { name: "Test Admin", email: adminEmail, password: adminPassword },
  });
  // The Better Auth user-create hook pins role to "buyer"; promote afterwards.
  await users.updateOne(
    { email: adminEmail },
    { $set: { role: "admin", status: "active" } },
  );
  console.log(`Seeded test admin: ${adminEmail}`);
}

const app = createApp();
const server = await new Promise<import("node:http").Server>((resolve) => {
  const created = createServer(app);
  created.listen(4000, "127.0.0.1", () => resolve(created));
});
console.log("Server listening on http://127.0.0.1:4000");

// Keep process alive until interrupted
process.on("SIGINT", async () => {
  await server.close();
  await closeDb();
  await mongo.stop();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await server.close();
  await closeDb();
  await mongo.stop();
  process.exit(0);
});
