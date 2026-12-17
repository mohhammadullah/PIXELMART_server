/**
 * Development/test-only helper. Creates an admin account through the real
 * sign-up endpoint, then promotes it with a direct DB write. Never expose
 * these credentials in code or commit them.
 *
 * Usage: ADMIN_EMAIL=... ADMIN_PASSWORD=... ADMIN_NAME=... node scripts/bootstrap-admin.mjs
 */
import { MongoClient } from "mongodb";

const apiUrl = process.env.API_URL ?? "http://localhost:4000";
const mongoUri = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const dbName = process.env.MONGODB_DB ?? "pixelmart";
const email = process.env.ADMIN_EMAIL;
const password = process.env.ADMIN_PASSWORD;
const name = process.env.ADMIN_NAME ?? "PixelMart Admin";

if (!email || !password) {
  throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD are required");
}

const signup = await fetch(`${apiUrl}/api/auth/sign-up/email`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name, email, password }),
});

if (!signup.ok && signup.status !== 409) {
  throw new Error(`Sign-up failed: HTTP ${signup.status} ${await signup.text()}`);
}

const client = new MongoClient(mongoUri);
try {
  await client.connect();
  const result = await client
    .db(dbName)
    .collection("user")
    .updateOne({ email: email.toLowerCase() }, { $set: { role: "admin", status: "active" } });

  if (result.matchedCount === 0) throw new Error("Admin account not found after sign-up");
  console.log(JSON.stringify({ email, role: "admin", matched: result.matchedCount }));
} finally {
  await client.close();
}
