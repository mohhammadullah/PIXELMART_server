import { createHash } from "node:crypto";
import type { Filter, ObjectId, Sort } from "mongodb";

import { getDb, idFilter, idString } from "../config/db.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { hydrateProducts, type PublicProductDto } from "../controllers/products.controller.js";
import { AppError } from "../errors/app-error.js";
import type { CategoryDoc, ProductDoc } from "../types/product.js";
import {
  AiProviderError,
  type AiCandidate,
  type AiRankingInput,
  type RecommendationRankingProvider,
  resolveRecommendationProvider,
} from "./ai/recommendation-provider.js";

/**
 * Phase 10 hybrid recommendation engine.
 *
 * Design rules enforced here:
 * - MongoDB is always the source of truth: only approved, existing products are
 *   returned, and every ranked ID is re-fetched authoritatively before response.
 * - Signals come only from genuine stored data: paid/fulfilled orders, wishlist
 *   entries, approved product metadata, and stored popularity/rating fields.
 * - AI providers only reorder a bounded candidate allowlist of product IDs.
 *   Unknown IDs, duplicates, malformed payloads, and failures fall back to
 *   deterministic ranking. The client never controls scores or candidate IDs.
 * - Personalized results are scoped per buyer and never include other buyers'
 *   orders, identities, or private data. API keys stay server-side.
 */

const PAID_ORDER_STATUSES = ["paid", "shipped", "out_for_delivery", "delivered"] as const;
const SIGNAL_LOOKBACK_LIMIT = 50;
const SIMILAR_CANDIDATE_QUERY_LIMIT = 60;
const MAX_CACHE_ENTRIES = 500;

const POPULARITY_SORT: Sort = {
  salesCount: -1,
  ratingAvg: -1,
  ratingCount: -1,
  publishedAt: -1,
  createdAt: -1,
  _id: 1,
};

const STOP_WORDS = new Set([
  "with",
  "from",
  "that",
  "this",
  "your",
  "into",
  "includes",
  "include",
  "product",
  "products",
  "digital",
  "template",
  "templates",
  "files",
  "file",
  "and",
  "the",
  "for",
  "you",
  "are",
  "not",
  "but",
  "all",
  "can",
  "has",
  "have",
  "will",
  "our",
  "its",
  "use",
  "using",
  "make",
  "made",
  "more",
  "than",
  "also",
  "plus",
  "pack",
  "they",
  "their",
  "them",
  "when",
  "what",
  "which",
  "while",
  "about",
  "after",
  "before",
  "over",
  "under",
  "each",
  "every",
  "easy",
  "best",
  "perfect",
  "ultimate",
  "complete",
  "instant",
  "download",
  "printable",
  "editable",
  "customizable",
]);

export type RecommendationReasonCode =
  | "purchase-category"
  | "wishlist-category"
  | "purchase-and-wishlist-category"
  | "interest-tags"
  | "popular-sales"
  | "top-rated"
  | "new-release"
  | "catalog-pick"
  | "same-category"
  | "same-category-and-tags"
  | "similar-tags"
  | "similar-keywords"
  | "similar-price"
  | "related-category"
  | "category-pick";

export interface RecommendationReason {
  code: RecommendationReasonCode;
  text: string;
}

export interface RecommendationItem {
  product: PublicProductDto;
  reason: RecommendationReason;
}

export type RecommendationStrategy = "ai" | "personalized" | "popular" | "similarity" | "category";

export interface SignalCategory {
  slug: string;
  name: string;
}

export interface RecommendationResult {
  items: RecommendationItem[];
  personalized: boolean;
  strategy: RecommendationStrategy;
  signalCategories?: SignalCategory[];
  generatedAt: string;
}

export interface SimilarRecommendationResult {
  productId: string;
  items: RecommendationItem[];
  related: RecommendationItem[];
  personalized: false;
  strategy: RecommendationStrategy;
  generatedAt: string;
}

interface OrderSignalRecord {
  buyerId: string | ObjectId;
  productId: string | ObjectId;
  status: string;
  createdAt: Date | string;
}

interface WishlistSignalRecord {
  userId: string | ObjectId;
  productId: string | ObjectId;
  createdAt: Date | string;
}

interface CategorySignal {
  categoryId: string;
  purchaseProducts: Set<string>;
  wishlistProducts: Set<string>;
}

interface TagSignal {
  display: string;
  purchasedProducts: Set<string>;
  wishlistedProducts: Set<string>;
}

interface BuyerSignals {
  purchasedProductIds: string[];
  wishlistedProductIds: string[];
  excludedIds: Set<string>;
  categories: Map<string, CategorySignal>;
  tags: Map<string, TagSignal>;
  sortedCategoryIds: string[];
  sortedTagKeys: string[];
  hasSignals: boolean;
}

interface PersonalMatch {
  matchedCategoryId: string | null;
  matchedTags: string[];
}

interface SimilarMatch {
  sameCategory: boolean;
  sharedTags: string[];
  sharedKeywords: string[];
  priceSimilar: boolean;
  priceClose: boolean;
}

interface ScoredCandidate<M> {
  doc: ProductDoc;
  score: number;
  match: M;
}

interface CacheEntry {
  ids: string[];
  strategy: RecommendationStrategy;
  expiresAt: number;
}

const rankingCache = new Map<string, CacheEntry>();

/** Test/operations helper: drops cached ranking ID lists. */
export function clearRecommendationCache(): void {
  rankingCache.clear();
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

function sanitizeSnippet(value: string, maxLength: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function toTimestamp(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function popularityCompare(a: ProductDoc, b: ProductDoc): number {
  return (
    b.salesCount - a.salesCount ||
    b.ratingAvg - a.ratingAvg ||
    b.ratingCount - a.ratingCount ||
    toTimestamp(b.publishedAt) - toTimestamp(a.publishedAt) ||
    toTimestamp(b.createdAt) - toTimestamp(a.createdAt) ||
    idString(a._id).localeCompare(idString(b._id))
  );
}

/** Genuine popularity/rating/recency explanation. Never invents facts. */
function popularityReason(doc: ProductDoc): RecommendationReason {
  if (doc.salesCount > 0) {
    return {
      code: "popular-sales",
      text: doc.salesCount === 1 ? "Popular: 1 sale" : `Popular: ${doc.salesCount} sales`,
    };
  }
  if (doc.ratingCount > 0) {
    return {
      code: "top-rated",
      text: `Rated ${doc.ratingAvg.toFixed(1)} by ${doc.ratingCount} ${doc.ratingCount === 1 ? "review" : "reviews"}`,
    };
  }
  if (doc.publishedAt && toTimestamp(doc.publishedAt) > 0) {
    return { code: "new-release", text: "Newly published in the catalog" };
  }
  return { code: "catalog-pick", text: "Available in the catalog" };
}

function clampReason(reason: RecommendationReason): RecommendationReason {
  const text = sanitizeSnippet(reason.text, 160);
  return { code: reason.code, text: text.length > 0 ? text : "Available in the catalog" };
}

function categorySignalWeight(signal: CategorySignal): number {
  return signal.purchaseProducts.size * 3 + signal.wishlistProducts.size * 2;
}

function tagSignalWeight(signal: TagSignal): number {
  return signal.purchasedProducts.size * 2 + signal.wishlistedProducts.size;
}

/**
 * Loads personalized signals for one buyer only. Uses paid/fulfilled orders
 * (never pending, failed, cancelled, or expired) plus wishlist entries. Each
 * query is scoped to the authenticated buyer and bounded to 50 recent rows.
 */
async function loadBuyerSignals(buyerId: string): Promise<BuyerSignals> {
  const db = getDb();
  const buyerRefs: Array<string | ObjectId> = [buyerId, idFilter(buyerId)];

  const [orders, wishlist] = await Promise.all([
    db
      .collection<OrderSignalRecord>("orders")
      .find(
        { buyerId: { $in: buyerRefs }, status: { $in: [...PAID_ORDER_STATUSES] } },
        { projection: { productId: 1, createdAt: 1 } },
      )
      .sort({ createdAt: -1, _id: -1 })
      .limit(SIGNAL_LOOKBACK_LIMIT)
      .toArray(),
    db
      .collection<WishlistSignalRecord>("wishlist")
      .find({ userId: { $in: buyerRefs } }, { projection: { productId: 1, createdAt: 1 } })
      .sort({ createdAt: -1, _id: -1 })
      .limit(SIGNAL_LOOKBACK_LIMIT)
      .toArray(),
  ]);

  const purchasedProductIds = uniqueStrings(orders.map((order) => idString(order.productId)));
  const wishlistedProductIds = uniqueStrings(wishlist.map((item) => idString(item.productId)));
  const allProductIds = uniqueStrings([...purchasedProductIds, ...wishlistedProductIds]);
  const excludedIds = new Set(allProductIds);

  const categories = new Map<string, CategorySignal>();
  const tags = new Map<string, TagSignal>();

  if (allProductIds.length > 0) {
    const signalDocs = await db
      .collection<ProductDoc>("products")
      .find(
        { _id: { $in: allProductIds.map(idFilter) } },
        { projection: { _id: 1, categoryId: 1, tags: 1 } },
      )
      .toArray();
    const docById = new Map(signalDocs.map((doc) => [idString(doc._id), doc]));

    const recordProduct = (productId: string, source: "purchase" | "wishlist"): void => {
      const doc = docById.get(productId);
      if (!doc || !doc.categoryId) return;
      const categoryId = idString(doc.categoryId);

      let categorySignal = categories.get(categoryId);
      if (!categorySignal) {
        categorySignal = {
          categoryId,
          purchaseProducts: new Set(),
          wishlistProducts: new Set(),
        };
        categories.set(categoryId, categorySignal);
      }
      if (source === "purchase") categorySignal.purchaseProducts.add(productId);
      else categorySignal.wishlistProducts.add(productId);

      const docTags = Array.isArray(doc.tags) ? doc.tags.slice(0, 12) : [];
      for (const rawTag of docTags) {
        const display = rawTag.trim();
        if (!display) continue;
        const key = display.toLowerCase();
        let tagSignal = tags.get(key);
        if (!tagSignal) {
          tagSignal = {
            display,
            purchasedProducts: new Set(),
            wishlistedProducts: new Set(),
          };
          tags.set(key, tagSignal);
        }
        if (source === "purchase") tagSignal.purchasedProducts.add(productId);
        else tagSignal.wishlistedProducts.add(productId);
      }
    };

    for (const productId of purchasedProductIds) recordProduct(productId, "purchase");
    for (const productId of wishlistedProductIds) recordProduct(productId, "wishlist");
  }

  const sortedCategoryIds = [...categories.values()]
    .sort(
      (a, b) =>
        categorySignalWeight(b) - categorySignalWeight(a) || a.categoryId.localeCompare(b.categoryId),
    )
    .map((signal) => signal.categoryId);
  const sortedTagKeys = [...tags.entries()]
    .sort(
      ([, a], [, b]) =>
        tagSignalWeight(b) - tagSignalWeight(a) ||
        a.display.toLowerCase().localeCompare(b.display.toLowerCase()),
    )
    .map(([key]) => key);

  return {
    purchasedProductIds,
    wishlistedProductIds,
    excludedIds,
    categories,
    tags,
    sortedCategoryIds,
    sortedTagKeys,
    hasSignals: sortedCategoryIds.length > 0 || sortedTagKeys.length > 0,
  };
}

async function loadCategorySummaries(ids: string[]): Promise<Map<string, SignalCategory>> {
  const unique = uniqueStrings(ids);
  if (unique.length === 0) return new Map();
  const docs = await getDb()
    .collection<CategoryDoc>("categories")
    .find({ _id: { $in: unique.map(idFilter) } }, { projection: { slug: 1, name: 1 } })
    .toArray();
  return new Map(
    docs.map((doc) => [idString(doc._id), { slug: doc.slug, name: doc.name }]),
  );
}

function namesFromSummaries(summaries: Map<string, SignalCategory>): Map<string, string> {
  return new Map([...summaries.entries()].map(([id, summary]) => [id, summary.name]));
}

function scorePersonalCandidate(doc: ProductDoc, signals: BuyerSignals): ScoredCandidate<PersonalMatch> {
  const categoryId = idString(doc.categoryId);
  const categorySignal = signals.categories.get(categoryId);

  const matchedTags: Array<{ tag: string; weight: number }> = [];
  const seenTagKeys = new Set<string>();
  for (const rawTag of Array.isArray(doc.tags) ? doc.tags : []) {
    const key = normalizeTag(rawTag);
    if (!key || seenTagKeys.has(key)) continue;
    const tagSignal = signals.tags.get(key);
    if (!tagSignal) continue;
    seenTagKeys.add(key);
    matchedTags.push({ tag: rawTag.trim(), weight: tagSignalWeight(tagSignal) });
  }
  matchedTags.sort((a, b) => b.weight - a.weight || a.tag.localeCompare(b.tag));

  const categoryScore = categorySignal ? categorySignalWeight(categorySignal) * 3 : 0;
  const tagScore = matchedTags.reduce((sum, item) => sum + item.weight * 1.5, 0);
  const popularityScore = Math.min(
    1.5,
    Math.log1p(Math.max(0, doc.salesCount)) * 0.3 +
      (doc.ratingCount > 0 ? (doc.ratingAvg / 5) * 0.3 : 0),
  );

  return {
    doc,
    score: categoryScore + tagScore + popularityScore,
    match: {
      matchedCategoryId: categorySignal ? categoryId : null,
      matchedTags: matchedTags.map((item) => item.tag),
    },
  };
}

/**
 * Bounded candidate retrieval for personalized recommendations. Only signal
 * categories/tags plus a bounded popularity fill are queried; the union is
 * scored deterministically and trimmed to the configured pool size before AI
 * ever sees it.
 */
async function retrievePersonalizedPool(
  signals: BuyerSignals,
  limit: number,
): Promise<Array<ScoredCandidate<PersonalMatch>>> {
  if (!signals.hasSignals) return [];

  const products = getDb().collection<ProductDoc>("products");
  const poolSize = Math.min(40, Math.max(limit, env.AI_MAX_CANDIDATES));
  const excludedRefs = [...signals.excludedIds].map(idFilter);
  const excludedFilter: Filter<ProductDoc> =
    excludedRefs.length > 0 ? { _id: { $nin: excludedRefs } } : {};

  const categoryRefs: Array<string | ObjectId> = [];
  for (const categoryId of signals.sortedCategoryIds.slice(0, 4)) {
    categoryRefs.push(categoryId, idFilter(categoryId));
  }
  const topTags: string[] = [];
  for (const key of signals.sortedTagKeys.slice(0, 8)) {
    const tagSignal = signals.tags.get(key);
    if (tagSignal?.display) topTags.push(tagSignal.display);
  }

  const [byCategory, byTags, byPopularity] = await Promise.all([
    categoryRefs.length > 0
      ? products
          .find({ status: "approved", ...excludedFilter, categoryId: { $in: categoryRefs } })
          .sort(POPULARITY_SORT)
          .limit(30)
          .toArray()
      : Promise.resolve<ProductDoc[]>([]),
    topTags.length > 0
      ? products
          .find({ status: "approved", ...excludedFilter, tags: { $in: topTags } })
          .sort(POPULARITY_SORT)
          .limit(30)
          .toArray()
      : Promise.resolve<ProductDoc[]>([]),
    products
      .find({ status: "approved", ...excludedFilter })
      .sort(POPULARITY_SORT)
      .limit(poolSize)
      .toArray(),
  ]);

  const docsById = new Map<string, ProductDoc>();
  for (const doc of [...byCategory, ...byTags, ...byPopularity]) {
    docsById.set(idString(doc._id), doc);
  }

  const scored = [...docsById.values()].map((doc) => scorePersonalCandidate(doc, signals));
  scored.sort((a, b) => b.score - a.score || popularityCompare(a.doc, b.doc));
  return scored.slice(0, poolSize);
}

function buildForYouContext(signals: BuyerSignals, categoryNames: Map<string, string>): string {
  const categoryParts: string[] = [];
  for (const categoryId of signals.sortedCategoryIds.slice(0, 4)) {
    const signal = signals.categories.get(categoryId);
    const name = categoryNames.get(categoryId);
    if (!signal || !name) continue;
    const modes: string[] = [];
    if (signal.purchaseProducts.size > 0) modes.push("purchased");
    if (signal.wishlistProducts.size > 0) modes.push("wishlisted");
    categoryParts.push(`${sanitizeSnippet(name, 60)} (${modes.join(", ")})`);
  }
  const tagParts: string[] = [];
  for (const key of signals.sortedTagKeys.slice(0, 8)) {
    const tagSignal = signals.tags.get(key);
    if (tagSignal?.display) tagParts.push(sanitizeSnippet(tagSignal.display, 32));
  }
  const pieces: string[] = [];
  if (categoryParts.length > 0) pieces.push(`Buyer interest categories: ${categoryParts.join("; ")}.`);
  if (tagParts.length > 0) pieces.push(`Buyer interest tags: ${tagParts.join(", ")}.`);
  return sanitizeSnippet(pieces.join(" "), 400);
}

function forYouReason(
  product: PublicProductDto,
  doc: ProductDoc,
  signals: BuyerSignals,
  categoryNames: Map<string, string>,
  match: PersonalMatch,
): RecommendationReason {
  if (match.matchedCategoryId) {
    const signal = signals.categories.get(match.matchedCategoryId);
    if (signal) {
      const categoryName = product.category?.name ?? categoryNames.get(signal.categoryId) ?? null;
      const purchased = signal.purchaseProducts.size > 0;
      const wishlisted = signal.wishlistProducts.size > 0;
      if (categoryName && purchased && wishlisted) {
        return {
          code: "purchase-and-wishlist-category",
          text: `Matches your purchases and wishlist in ${categoryName}`,
        };
      }
      if (categoryName && purchased) {
        return {
          code: "purchase-category",
          text: `Matches your purchase history in ${categoryName}`,
        };
      }
      if (categoryName) {
        return {
          code: "wishlist-category",
          text: `Matches items in your wishlist in ${categoryName}`,
        };
      }
      if (purchased && wishlisted) {
        return { code: "purchase-and-wishlist-category", text: "Matches your purchases and wishlist" };
      }
      if (purchased) {
        return { code: "purchase-category", text: "Matches your purchase history" };
      }
      return { code: "wishlist-category", text: "Matches items in your wishlist" };
    }
  }
  if (match.matchedTags.length > 0) {
    return {
      code: "interest-tags",
      text: `Shares tags with your purchases or wishlist: ${match.matchedTags.slice(0, 2).join(", ")}`,
    };
  }
  return popularityReason(doc);
}

function toAiCandidate(doc: ProductDoc, categoryName: string | null): AiCandidate {
  return {
    id: idString(doc._id),
    title: sanitizeSnippet(doc.title, 120),
    summary: sanitizeSnippet(doc.summary, 220),
    category: categoryName ? sanitizeSnippet(categoryName, 80) : null,
    tags: (Array.isArray(doc.tags) ? doc.tags : [])
      .slice(0, 8)
      .map((tag) => sanitizeSnippet(tag, 40))
      .filter(Boolean),
    priceCents: doc.priceCents,
    currency: doc.currency,
    ratingAvg: doc.ratingAvg,
    ratingCount: doc.ratingCount,
    salesCount: doc.salesCount,
  };
}

function tokenizeText(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const token of matches) {
    if (tokens.size >= 90) break;
    if (token.length >= 4 && !STOP_WORDS.has(token)) tokens.add(token);
  }
  return tokens;
}

function scoreSimilarCandidate(
  target: ProductDoc,
  targetTokens: Set<string>,
  candidate: ProductDoc,
): ScoredCandidate<SimilarMatch> {
  const sameCategory = idString(candidate.categoryId) === idString(target.categoryId);

  const targetTagKeys = new Set(
    (Array.isArray(target.tags) ? target.tags : []).map(normalizeTag).filter(Boolean),
  );
  const sharedTags: string[] = [];
  const seenSharedTags = new Set<string>();
  for (const rawTag of Array.isArray(candidate.tags) ? candidate.tags : []) {
    const key = normalizeTag(rawTag);
    if (!key || seenSharedTags.has(key) || !targetTagKeys.has(key)) continue;
    seenSharedTags.add(key);
    sharedTags.push(rawTag.trim());
  }

  const candidateText = `${candidate.title} ${candidate.summary} ${(candidate.description ?? "").slice(0, 800)}`;
  const candidateTokens = tokenizeText(candidateText);
  const sharedKeywords: string[] = [];
  for (const token of targetTokens) {
    if (candidateTokens.has(token)) sharedKeywords.push(token);
  }

  const diffRatio =
    target.priceCents > 0
      ? Math.abs(candidate.priceCents - target.priceCents) / target.priceCents
      : 1;
  const priceClose = diffRatio <= 0.25;
  const priceSimilar = diffRatio <= 0.5;

  const popularityScore = Math.min(
    1.2,
    Math.log1p(Math.max(0, candidate.salesCount)) * 0.3 +
      (candidate.ratingCount > 0 ? (candidate.ratingAvg / 5) * 0.3 : 0),
  );

  const score =
    (sameCategory ? 4 : 0) +
    Math.min(sharedTags.length, 4) * 2 +
    Math.min(sharedKeywords.length, 4) * 1.25 +
    (priceClose ? 2 : priceSimilar ? 1 : 0) +
    popularityScore;

  return {
    doc: candidate,
    score,
    match: { sameCategory, sharedTags, sharedKeywords, priceSimilar, priceClose },
  };
}

function similarReason(
  product: PublicProductDto,
  match: SimilarMatch,
  categoryName: string | null,
): RecommendationReason {
  const facts: string[] = [];
  const categoryLabel = product.category?.name ?? categoryName;
  if (match.sameCategory) {
    facts.push(categoryLabel ? `Same category (${categoryLabel})` : "Same category");
  }
  if (match.sharedTags.length > 0) {
    const count = match.sharedTags.length;
    facts.push(`${count} shared ${count === 1 ? "tag" : "tags"}`);
  }
  if (match.sharedKeywords.length > 0) facts.push("Similar description");
  if (match.priceClose) facts.push("Similar price");
  else if (match.priceSimilar) facts.push("Comparable price");

  let code: RecommendationReasonCode;
  if (match.sameCategory && match.sharedTags.length > 0) code = "same-category-and-tags";
  else if (match.sameCategory) code = "same-category";
  else if (match.sharedTags.length > 0) code = "similar-tags";
  else if (match.sharedKeywords.length > 0) code = "similar-keywords";
  else code = "similar-price";

  return {
    code,
    text: facts.length > 0 ? facts.join(" · ") : "Similar to this product",
  };
}

function cacheGet(key: string): CacheEntry | null {
  const entry = rankingCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    rankingCache.delete(key);
    return null;
  }
  return entry;
}

function cacheSet(key: string, entry: CacheEntry): void {
  if (entry.expiresAt <= Date.now()) return;
  if (rankingCache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [existingKey, value] of rankingCache) {
      if (value.expiresAt <= now) rankingCache.delete(existingKey);
    }
    while (rankingCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = rankingCache.keys().next().value;
      if (!oldestKey) break;
      rankingCache.delete(oldestKey);
    }
  }
  rankingCache.delete(key);
  rankingCache.set(key, entry);
}

function buildRankingCacheKey(params: {
  mode: string;
  scopeKey: string;
  limit: number;
  providerKey: string;
  poolIds: string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        m: params.mode,
        s: params.scopeKey,
        l: params.limit,
        p: params.providerKey,
        c: params.poolIds,
      }),
    )
    .digest("hex");
}

/**
 * Validates provider output against the original candidate allowlist, removes
 * duplicates/unknown IDs, then appends the remaining bounded pool in
 * deterministic order. Returns null when the provider produced no usable IDs.
 */
function mergeAiRanking(
  returnedIds: string[],
  aiCandidateIds: string[],
  poolIds: string[],
): string[] | null {
  const allowed = new Set(aiCandidateIds);
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const rawId of returnedIds) {
    const id = rawId.trim();
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  if (merged.length === 0) return null;

  for (const id of poolIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/**
 * Shared ranking step: checks cache, optionally asks the AI provider to rank
 * the bounded candidate subset, and falls back to deterministic ordering on
 * disablement, timeout, malformed response, or invalid IDs.
 */
async function rankCandidatePool(params: {
  mode: "for-you" | "similar" | "category";
  scopeKey: string;
  poolIds: string[];
  aiCandidateIds: string[];
  fallbackStrategy: RecommendationStrategy;
  limit: number;
  buildAiInput: (aiCandidateIds: string[]) => AiRankingInput;
}): Promise<{ ids: string[]; strategy: RecommendationStrategy }> {
  const provider: RecommendationRankingProvider | null = resolveRecommendationProvider();
  const cacheKey = buildRankingCacheKey({
    mode: params.mode,
    scopeKey: params.scopeKey,
    limit: params.limit,
    providerKey: provider?.cacheKey ?? "none",
    poolIds: params.poolIds,
  });

  const cached = params.poolIds.length > 0 ? cacheGet(cacheKey) : null;
  if (cached) {
    return { ids: cached.ids.slice(0, params.limit), strategy: cached.strategy };
  }

  let ids = params.poolIds;
  let strategy: RecommendationStrategy = params.fallbackStrategy;
  const allowedAiIds = params.aiCandidateIds.filter((id) => params.poolIds.includes(id));

  if (provider && allowedAiIds.length > 1) {
    try {
      const returnedIds = await provider.rankCandidates(params.buildAiInput(allowedAiIds));
      const merged = mergeAiRanking(returnedIds, allowedAiIds, params.poolIds);
      if (merged) {
        ids = merged;
        strategy = "ai";
      }
    } catch (error) {
      const code = error instanceof AiProviderError ? error.code : "AI_PROVIDER_ERROR";
      // Log only sanitized error codes — never prompts, API keys, or raw bodies.
      logger.warn("recommendation ai fallback", { mode: params.mode, code });
    }
  }

  const finalIds = ids.slice(0, params.limit);
  if (params.poolIds.length > 0) {
    cacheSet(cacheKey, {
      ids: finalIds,
      strategy,
      expiresAt: Date.now() + env.RECOMMENDATION_CACHE_TTL_MS,
    });
  }
  return { ids: finalIds, strategy };
}

/**
 * Authoritative final hydration: re-fetches ordered IDs from MongoDB restricting
 * to approved, existing products, drops anything deleted/unapproved/missing,
 * dedupes, preserves ranking order, and hydrates public DTOs.
 */
async function finalizeItems(
  orderedIds: string[],
  limit: number,
  reasonFor: (dto: PublicProductDto, doc: ProductDoc) => RecommendationReason,
): Promise<RecommendationItem[]> {
  const ids = uniqueStrings(orderedIds).slice(0, limit);
  if (ids.length === 0) return [];

  const docs = await getDb()
    .collection<ProductDoc>("products")
    .find({ _id: { $in: ids.map(idFilter) }, status: "approved" })
    .toArray();
  const docById = new Map(docs.map((doc) => [idString(doc._id), doc]));

  const orderedDocs: ProductDoc[] = [];
  for (const id of ids) {
    const doc = docById.get(id);
    if (doc && doc.status === "approved") orderedDocs.push(doc);
  }
  if (orderedDocs.length === 0) return [];

  const dtos = await hydrateProducts(orderedDocs, false);
  const items: RecommendationItem[] = [];
  for (let index = 0; index < orderedDocs.length; index++) {
    const doc = orderedDocs[index];
    const product = dtos[index];
    if (!doc || !product) continue;
    items.push({ product, reason: clampReason(reasonFor(product, doc)) });
  }
  return items;
}

/**
 * Personalized "for you" recommendations for a buyer.
 * Cold start (no purchases/wishlist/category signals) never calls AI and never
 * claims personalization: it returns popular approved products truthfully.
 */
export async function buildForYouRecommendations(
  buyerId: string,
  limit: number,
): Promise<RecommendationResult> {
  const signals = await loadBuyerSignals(buyerId);

  if (!signals.hasSignals) {
    const docs = await getDb()
      .collection<ProductDoc>("products")
      .find({ status: "approved" })
      .sort(POPULARITY_SORT)
      .limit(limit)
      .toArray();
    const items = await finalizeItems(
      docs.map((doc) => idString(doc._id)),
      limit,
      (_product, doc) => popularityReason(doc),
    );
    return {
      items,
      personalized: false,
      strategy: "popular",
      generatedAt: new Date().toISOString(),
    };
  }

  const pool = await retrievePersonalizedPool(signals, limit);
  const poolById = new Map(pool.map((candidate) => [idString(candidate.doc._id), candidate]));
  const poolIds = pool.map((candidate) => idString(candidate.doc._id));

  const categorySummaries = await loadCategorySummaries([
    ...signals.sortedCategoryIds.slice(0, 4),
    ...pool.map((candidate) => idString(candidate.doc.categoryId)),
  ]);
  const categoryNames = namesFromSummaries(categorySummaries);

  const signalCategories: SignalCategory[] = [];
  for (const categoryId of signals.sortedCategoryIds.slice(0, 4)) {
    const summary = categorySummaries.get(categoryId);
    if (summary) signalCategories.push(summary);
  }

  const signalDigest = createHash("sha256")
    .update(
      JSON.stringify({
        p: signals.purchasedProductIds,
        w: signals.wishlistedProductIds,
      }),
    )
    .digest("hex");
  const scopeKey = `buyer:${buyerId}:signals:${signalDigest}`;

  const ranked = await rankCandidatePool({
    mode: "for-you",
    scopeKey,
    poolIds,
    aiCandidateIds: poolIds.slice(0, env.AI_MAX_CANDIDATES),
    fallbackStrategy: "personalized",
    limit,
    buildAiInput: (aiCandidateIds) => ({
      mode: "for-you",
      limit: aiCandidateIds.length,
      context: buildForYouContext(signals, categoryNames),
      reference: null,
      candidates: aiCandidateIds.flatMap((id) => {
        const candidate = poolById.get(id);
        if (!candidate) return [];
        const categoryId = idString(candidate.doc.categoryId);
        return [toAiCandidate(candidate.doc, categoryNames.get(categoryId) ?? null)];
      }),
    }),
  });

  const items = await finalizeItems(ranked.ids, limit, (product, doc) => {
    const candidate = poolById.get(product.id);
    if (!candidate) return popularityReason(doc);
    return forYouReason(product, doc, signals, categoryNames, candidate.match);
  });

  return {
    items,
    personalized: true,
    strategy: ranked.strategy,
    ...(signalCategories.length > 0 ? { signalCategories } : {}),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Similar products for an approved product (public, non-personal) plus
 * same-category related products excluding the target and already-shown items.
 */
export async function buildSimilarRecommendations(
  productId: string,
  limit: number,
  relatedLimit: number,
): Promise<SimilarRecommendationResult> {
  const products = getDb().collection<ProductDoc>("products");
  const target = await products.findOne({ _id: idFilter(productId), status: "approved" });
  if (!target) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }
  const targetId = idString(target._id);

  const priceMin = Math.max(1, Math.floor(target.priceCents * 0.5));
  const priceMax = Math.max(priceMin, Math.ceil(target.priceCents * 1.5));
  const similarConditions: Filter<ProductDoc>[] = [
    { categoryId: target.categoryId },
    { priceCents: { $gte: priceMin, $lte: priceMax } },
  ];
  if (Array.isArray(target.tags) && target.tags.length > 0) {
    similarConditions.push({ tags: { $in: target.tags } });
  }

  const candidates = await products
    .find({
      status: "approved",
      _id: { $ne: idFilter(targetId) },
      $or: similarConditions,
    })
    .sort(POPULARITY_SORT)
    .limit(SIMILAR_CANDIDATE_QUERY_LIMIT)
    .toArray();

  const targetText = `${target.title} ${target.summary} ${(target.description ?? "").slice(0, 800)}`;
  const targetTokens = tokenizeText(targetText);
  const scored = candidates
    .map((candidate) => scoreSimilarCandidate(target, targetTokens, candidate))
    .filter((candidate) => candidate.score > 0);
  scored.sort((a, b) => b.score - a.score || popularityCompare(a.doc, b.doc));

  const poolSize = Math.min(
    SIMILAR_CANDIDATE_QUERY_LIMIT,
    Math.max(limit, env.AI_MAX_CANDIDATES),
  );
  const pool = scored.slice(0, poolSize);
  const poolById = new Map(pool.map((candidate) => [idString(candidate.doc._id), candidate]));
  const poolIds = pool.map((candidate) => idString(candidate.doc._id));

  const categorySummaries = await loadCategorySummaries([
    idString(target.categoryId),
    ...pool.map((candidate) => idString(candidate.doc.categoryId)),
  ]);
  const categoryNames = namesFromSummaries(categorySummaries);
  const targetCategoryName = categoryNames.get(idString(target.categoryId)) ?? null;

  const ranked = await rankCandidatePool({
    mode: "similar",
    scopeKey: `product:${targetId}:${String(target.updatedAt)}`,
    poolIds,
    aiCandidateIds: poolIds.slice(0, env.AI_MAX_CANDIDATES),
    fallbackStrategy: "similarity",
    limit,
    buildAiInput: (aiCandidateIds) => ({
      mode: "similar",
      limit: aiCandidateIds.length,
      context: "Rank approved catalog products that are most similar to the reference product.",
      reference: toAiCandidate(target, targetCategoryName),
      candidates: aiCandidateIds.flatMap((id) => {
        const candidate = poolById.get(id);
        if (!candidate) return [];
        return [
          toAiCandidate(
            candidate.doc,
            categoryNames.get(idString(candidate.doc.categoryId)) ?? null,
          ),
        ];
      }),
    }),
  });

  const similarItems = await finalizeItems(ranked.ids, limit, (product, doc) => {
    const candidate = poolById.get(product.id);
    if (!candidate) return popularityReason(doc);
    return similarReason(product, candidate.match, targetCategoryName);
  });

  const relatedExcludedRefs = [
    idFilter(targetId),
    ...similarItems.map((item) => idFilter(item.product.id)),
  ];
  const relatedDocs = await products
    .find({
      status: "approved",
      categoryId: target.categoryId,
      _id: { $nin: relatedExcludedRefs },
    })
    .sort(POPULARITY_SORT)
    .limit(relatedLimit)
    .toArray();
  const relatedItems = await finalizeItems(
    relatedDocs.map((doc) => idString(doc._id)),
    relatedLimit,
    (product, doc) => {
      const name = product.category?.name ?? targetCategoryName;
      if (name) return { code: "related-category", text: `More in ${name}` };
      return popularityReason(doc);
    },
  );

  return {
    productId: targetId,
    items: similarItems,
    related: relatedItems,
    personalized: false,
    strategy: ranked.strategy,
    generatedAt: new Date().toISOString(),
  };
}

/** Category-based recommendations (public, non-personal). */
export async function buildCategoryRecommendations(
  slug: string,
  limit: number,
): Promise<RecommendationResult> {
  const db = getDb();
  const category = await db.collection<CategoryDoc>("categories").findOne({ slug });
  if (!category) {
    throw new AppError(404, "CATEGORY_NOT_FOUND", "Category not found");
  }
  const categoryId = idString(category._id);

  const poolSize = Math.min(40, Math.max(limit, env.AI_MAX_CANDIDATES));
  const docs = await db
    .collection<ProductDoc>("products")
    .find({ status: "approved", categoryId: { $in: [categoryId, idFilter(categoryId)] } })
    .sort(POPULARITY_SORT)
    .limit(poolSize)
    .toArray();
  const poolIds = docs.map((doc) => idString(doc._id));
  const docById = new Map(docs.map((doc) => [idString(doc._id), doc]));
  const categoryLabel = sanitizeSnippet(category.name, 80) || "this category";

  const ranked = await rankCandidatePool({
    mode: "category",
    scopeKey: `category:${category.slug}:${categoryId}`,
    poolIds,
    aiCandidateIds: poolIds.slice(0, env.AI_MAX_CANDIDATES),
    fallbackStrategy: "category",
    limit,
    buildAiInput: (aiCandidateIds) => ({
      mode: "category",
      limit: aiCandidateIds.length,
      context: `Rank approved catalog products for a shopper browsing the ${categoryLabel} category.`,
      reference: null,
      candidates: aiCandidateIds.flatMap((id) => {
        const doc = docById.get(id);
        return doc ? [toAiCandidate(doc, category.name)] : [];
      }),
    }),
  });

  const items = await finalizeItems(ranked.ids, limit, (product, doc) => {
    const name = product.category?.name ?? (category.name || null);
    if (name) return { code: "category-pick", text: `In ${name}` };
    return popularityReason(doc);
  });

  return {
    items,
    personalized: false,
    strategy: ranked.strategy,
    generatedAt: new Date().toISOString(),
  };
}

/** Trending approved products ranked by genuine stored popularity signals. */
export async function buildTrendingRecommendations(limit: number): Promise<RecommendationResult> {
  const docs = await getDb()
    .collection<ProductDoc>("products")
    .find({ status: "approved" })
    .sort(POPULARITY_SORT)
    .limit(limit)
    .toArray();
  const items = await finalizeItems(
    docs.map((doc) => idString(doc._id)),
    limit,
    (_product, doc) => popularityReason(doc),
  );
  return {
    items,
    personalized: false,
    strategy: "popular",
    generatedAt: new Date().toISOString(),
  };
}
