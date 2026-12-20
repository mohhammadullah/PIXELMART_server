import { env } from "../../config/env.js";

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}
export interface AnalyticsCache {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
  clear(): void;
  readonly size: number;
}

export interface AnalyticsCacheOptions {
  ttlMs: number;
  maxEntries: number;
  /** Injectable clock (milliseconds) for deterministic tests. */
  now?: () => number;
}

/**
 * Small in-process TTL cache for analytics responses. Entries are cloned on the
 * way in and out so no request can mutate another request's cached payload.
 * Every key is scoped by role + authenticated owner id + resource + query, so
 * cached data can never cross buyer or seller boundaries. TTL 0 disables it.
 */
export function createAnalyticsCache(options: AnalyticsCacheOptions): AnalyticsCache {
  const store = new Map<string, CacheEntry>();
  const now = options.now ?? (() => Date.now());

  return {
    get<T>(key: string): T | null {
      if (options.ttlMs <= 0) return null;
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        store.delete(key);
        return null;
      }
      // Refresh insertion order so frequently read keys survive eviction.
      store.delete(key);
      store.set(key, entry);
      return structuredClone(entry.value) as T;
    },
    set<T>(key: string, value: T): void {
      if (options.ttlMs <= 0) return;
      if (store.size >= options.maxEntries && !store.has(key)) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(key, {
        value: structuredClone(value),
        expiresAt: now() + options.ttlMs,
      });
    },
    clear(): void {
      store.clear();
    },
    get size(): number {
      return store.size;
    },
  };
}

/**
 * Shared analytics cache. Disabled in tests so integration/E2E assertions
 * always observe freshly persisted orders; production uses a short TTL.
 */
export const analyticsCache: AnalyticsCache = createAnalyticsCache({
  ttlMs: env.NODE_ENV === "test" ? 0 : env.ANALYTICS_CACHE_TTL_MS,
  maxEntries: 256,
});

export function clearAnalyticsCache(): void {
  analyticsCache.clear();
}

export function analyticsCacheKey(
  scope: "admin" | "seller" | "buyer",
  ownerId: string,
  resource: string,
  params: Record<string, string | number>,
): string {
  const stable = Object.keys(params)
    .sort()
    .map((key) => `${key}=${String(params[key])}`)
    .join("&");
  return `${scope}:${ownerId}:${resource}:${stable}`;
}
