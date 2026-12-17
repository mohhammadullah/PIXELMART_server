import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";

import { getDb, getMongoClient } from "./db.js";
import { env } from "./env.js";
import { AppError } from "../errors/app-error.js";

function createBetterAuth() {
  return betterAuth({
    appName: "PixelMart",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: env.CLIENT_ORIGINS,
    database: mongodbAdapter(getDb(), {
      client: getMongoClient(),
      transaction: env.MONGO_TRANSACTIONS,
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "buyer",
          input: false,
        },
        status: {
          type: "string",
          required: false,
          defaultValue: "active",
          input: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user: Record<string, unknown>) => ({
            data: { ...user, role: "buyer", status: "active" },
          }),
        },
      },
    },
    socialProviders:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          }
        : {},
    advanced: {
      cookiePrefix: "pixelmart",
      defaultCookieAttributes: {
        httpOnly: true,
        path: "/",
        sameSite: env.NODE_ENV === "production" ? "none" : "lax",
        secure: env.NODE_ENV === "production",
      },
    },
  });
}

type Auth = ReturnType<typeof createBetterAuth>;

let auth: Auth | null = null;

/** Called once, after the database connection is established. */
export function initAuth(): Auth {
  auth = createBetterAuth();
  return auth;
}

export function getAuth(): Auth {
  if (!auth) {
    throw new AppError(503, "AUTH_UNAVAILABLE", "Authentication is not initialized");
  }
  return auth;
}
