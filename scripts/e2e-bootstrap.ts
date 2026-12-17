// Set env BEFORE any imports that parse env (dotenv loads .env which has an Atlas URI)
process.env.NODE_ENV = "test";
process.env.MONGO_TRANSACTIONS = "false";
process.env.MONGODB_DB = "pixelmart";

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
const { initAuth } = await import("../src/config/auth.js");
const { createApp } = await import("../src/app.js");

// Connect to DB, ensure indexes, init auth, then create app
await connectDb();
await ensureIndexes(getDb());
initAuth();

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
