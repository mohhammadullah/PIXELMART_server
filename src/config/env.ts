import { z } from "zod";

// Only load dotenv in non-test environments (test provides its own env via process.env)
if (process.env.NODE_ENV !== "test") {
  await import("dotenv/config");
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().max(65535).default(4000),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
    CLIENT_ORIGINS: z
      .string()
      .min(1)
      .default("http://localhost:3000")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),

    MONGODB_URI: z.string().min(1).default("mongodb://127.0.0.1:27017"),
    MONGODB_DB: z.string().min(1).default("pixelmart"),
    MONGO_TRANSACTIONS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),

    BETTER_AUTH_URL: z.string().url().default("http://localhost:4000"),
    BETTER_AUTH_SECRET: z.string().min(16).default("dev-only-change-me-better-auth-secret"),
    JWT_SECRET: z.string().min(16).default("dev-only-change-me-jwt-signing-secret"),
    JWT_ISSUER: z.string().min(1).default("pixelmart-api"),
    JWT_AUDIENCE: z.string().min(1).default("pixelmart-client"),
    JWT_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(900),

    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),

    // File storage. "local" writes to disk and is for development/tests only —
    // cloud hosts (e.g. Render) have ephemeral local filesystems. Production
    // must use a durable object-storage provider.
    STORAGE_PROVIDER: z.enum(["local", "s3", "vercel-blob"]).default("local"),
    // Free cloud plans have no durable disk. Opting in explicitly acknowledges
    // that local uploads are ephemeral and disappear on redeploy/restart.
    ALLOW_EPHEMERAL_STORAGE_IN_PRODUCTION: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    STORAGE_LOCAL_DIR: z.string().min(1).default("var/uploads"),
    STORAGE_SIGN_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(300),
    // Durable S3/R2-compatible private object storage. Required when STORAGE_PROVIDER=s3.
    STORAGE_S3_BUCKET: z.string().min(1).optional(),
    STORAGE_S3_REGION: z.string().min(1).optional(),
    STORAGE_S3_ENDPOINT: z.string().url().optional(),
    STORAGE_S3_FORCE_PATH_STYLE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    AWS_ACCESS_KEY_ID: z.string().min(1).optional(),
    AWS_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    // Free, no-overage private object storage on Vercel Blob Hobby. A read-write
    // token is required when STORAGE_PROVIDER=vercel-blob (code outside Vercel,
    // e.g. Render, cannot use OIDC). Kept server-side only.
    BLOB_READ_WRITE_TOKEN: z.string().min(1).optional(),
    // Server-side safety cap below Vercel Blob Hobby's 1 GB monthly storage limit.
    STORAGE_BLOB_QUOTA_BYTES: z.coerce.number().int().positive().max(1024 * 1024 * 1024).default(800 * 1024 * 1024),

    // Phase 10: server-only AI recommendation provider configuration.
    // AI is opt-in and degrades gracefully to deterministic ranking whenever it
    // is disabled, unconfigured, or fails. Secrets are never exposed to clients.
    AI_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    AI_PROVIDER: z.enum(["groq", "google", "none"]).default("groq"),
    AI_API_KEY: z
      .string()
      .trim()
      .optional()
      .transform((value) => (value && value.length > 0 ? value : undefined)),
    AI_MODEL: z.string().trim().min(1).max(120).default("openai/gpt-oss-20b"),
    AI_BASE_URL: z.string().url().default("https://api.groq.com/openai/v1"),
    AI_TIMEOUT_MS: z.coerce.number().int().min(250).max(15000).default(4000),
    AI_MAX_CANDIDATES: z.coerce.number().int().min(5).max(40).default(20),
    AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(1000).default(400),
    RECOMMENDATION_CACHE_TTL_MS: z.coerce.number().int().positive().max(600000).default(60000),
    RECOMMENDATION_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
    RECOMMENDATION_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),

    // Phase 11: analytics response cache (milliseconds; 0 disables).
    // Short-lived, scoped per role + authenticated user + query. Always disabled
    // under NODE_ENV=test so automated assertions see freshly persisted data.
    ANALYTICS_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300000).default(10000),
  })
  .superRefine((data, ctx) => {
    if (data.STORAGE_PROVIDER === "s3") {
      for (const key of ["STORAGE_S3_BUCKET", "STORAGE_S3_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] as const) {
        if (!data[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when STORAGE_PROVIDER=s3`,
          });
        }
      }
    }
    if (data.STORAGE_PROVIDER === "vercel-blob" && !data.BLOB_READ_WRITE_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["BLOB_READ_WRITE_TOKEN"],
        message: "BLOB_READ_WRITE_TOKEN is required when STORAGE_PROVIDER=vercel-blob",
      });
    }
    if (data.NODE_ENV !== "production") return;
    // Fail fast instead of silently writing uploads to ephemeral disk in
    // production: local storage is development/test only.
    if (
      data.STORAGE_PROVIDER !== "s3" &&
      data.STORAGE_PROVIDER !== "vercel-blob" &&
      !data.ALLOW_EPHEMERAL_STORAGE_IN_PRODUCTION
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STORAGE_PROVIDER"],
        message:
          "STORAGE_PROVIDER must be 's3' or 'vercel-blob' (durable private object storage) in production, or set ALLOW_EPHEMERAL_STORAGE_IN_PRODUCTION=true to acknowledge ephemeral local disk",
      });
    }
    if (!process.env.BETTER_AUTH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["BETTER_AUTH_SECRET"],
        message: "BETTER_AUTH_SECRET is required in production",
      });
    }
    if (!process.env.JWT_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["JWT_SECRET"],
        message: "JWT_SECRET is required in production",
      });
    }
    if (!process.env.MONGODB_URI || process.env.MONGODB_URI === "mongodb://127.0.0.1:27017") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MONGODB_URI"],
        message: "A real MONGODB_URI is required in production",
      });
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${issues}`);
}

export const env = parsed.data;
export type Env = typeof env;
