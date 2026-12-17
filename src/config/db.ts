import { MongoClient, ObjectId, type Db } from "mongodb";

import { env } from "./env.js";
import { logger } from "./logger.js";
import { AppError } from "../errors/app-error.js";

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectDb(): Promise<Db> {
  if (db && client) return db;

  const nextClient = new MongoClient(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5_000,
    maxPoolSize: 20,
  });

  try {
    await nextClient.connect();
    await nextClient.db("admin").command({ ping: 1 });
  } catch (error) {
    await nextClient.close().catch(() => undefined);
    logger.error("database connection failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  client = nextClient;
  db = nextClient.db(env.MONGODB_DB);
  logger.info("database connected", { database: env.MONGODB_DB });
  return db;
}

export function getDb(): Db {
  if (!db) {
    throw new AppError(503, "DATABASE_UNAVAILABLE", "Database is not connected");
  }
  return db;
}

export function getMongoClient(): MongoClient {
  if (!client) {
    throw new AppError(503, "DATABASE_UNAVAILABLE", "Database is not connected");
  }
  return client;
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
    logger.info("database closed");
  }
}

export function idFilter(id: string): ObjectId | string {
  return ObjectId.isValid(id) ? new ObjectId(id) : id;
}

export function idString(id: unknown): string {
  return id instanceof ObjectId ? id.toHexString() : String(id);
}

export interface UserDoc {
  _id: ObjectId | string;
  name: string;
  email: string;
  role: "buyer" | "seller" | "admin";
  status: "active" | "blocked";
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface SessionDoc {
  _id: ObjectId | string;
  userId: ObjectId | string;
  token: string;
  expiresAt: Date | string;
}
