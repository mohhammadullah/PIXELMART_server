import type { Request } from "express";
import { rateLimit } from "express-rate-limit";

import { env } from "../config/env.js";

const seenKeys = new Set<string>();

/**
 * Per-account bucket for authenticated recommendation requests and per-IP
 * bucket for public ones. This keeps one user's traffic from throttling
 * another user sharing the same network.
 */
export function recommendationRateLimitKey(req: Request): string {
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

export const recommendationRateLimit = rateLimit({
  windowMs: env.RECOMMENDATION_RATE_LIMIT_WINDOW_MS,
  limit: env.RECOMMENDATION_RATE_LIMIT_MAX,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: recommendationRateLimitKey,
  message: { error: "Too many recommendation requests", code: "RECOMMENDATION_RATE_LIMITED" },
});

/** Test helper: clears in-memory counters for every key observed so far. */
export async function resetRecommendationRateLimitsForTests(): Promise<void> {
  const keys = [...seenKeys];
  seenKeys.clear();
  await Promise.all(keys.map((key) => recommendationRateLimit.resetKey(key)));
}
