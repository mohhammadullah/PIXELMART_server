import type { Request } from "express";
import { rateLimit } from "express-rate-limit";

const seenKeys = new Set<string>();

export function assistantRateLimitKey(req: Request): string {
  const key = req.user ? `user:${req.user.id}` : `ip:${req.ip ?? "unknown"}`;
  if (!seenKeys.has(key)) {
    if (seenKeys.size >= 5_000) {
      const oldest = seenKeys.values().next().value;
      if (oldest) seenKeys.delete(oldest);
    }
    seenKeys.add(key);
  }
  return key;
}

export const assistantRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: assistantRateLimitKey,
  message: { error: "Too many assistant requests. Please wait a moment.", code: "ASSISTANT_RATE_LIMITED" },
});
