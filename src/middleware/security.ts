import cors from "cors";
import type { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";

import { env } from "../config/env.js";
import { AppError } from "../errors/app-error.js";

export const securityHeaders = helmet(
  env.NODE_ENV === "production"
    ? { referrerPolicy: { policy: "strict-origin-when-cross-origin" } }
    : {
        contentSecurityPolicy: false,
        referrerPolicy: { policy: "strict-origin-when-cross-origin" },
      },
);

export const corsPolicy = cors({
  origin: (origin, callback) => {
    // Same-origin / non-browser clients send no Origin header.
    if (!origin || env.CLIENT_ORIGINS.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new AppError(403, "ORIGIN_NOT_ALLOWED", "Origin is not allowed"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
});

export const apiRateLimit = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  limit: env.RATE_LIMIT_MAX,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests", code: "RATE_LIMITED" },
});

/** Reserved for the webhook route, which must keep its raw body intact. */
export function rawBodyGuard(req: Request, _res: Response, next: NextFunction): void {
  if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
    next();
    return;
  }
  next(new AppError(400, "INVALID_RAW_BODY", "Expected a raw request body"));
}
