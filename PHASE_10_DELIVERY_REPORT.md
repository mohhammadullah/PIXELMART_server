# Phase 10 - AI-Powered Product Recommendations Delivery Report (Server)

Last verified: 2026-12-20
Repository: `PIXELMART_server`
Branch: `feat/phase-10-ai-recommendations`
Base commit before Phase 10: `719b80a7a4f5fc447fc1617d2cf8769353fb95a2`

## Status

Phase 10 server work is complete and verified on `feat/phase-10-ai-recommendations`.
The branch contains real implementation and integration-test commits only; this report is
added in a docs commit on top. No merge to `main`, no deployment, no Stripe Live Mode
changes, and no Phase 11 work were performed.

- **Recommendation engine, API, AI adapter, validation, caching and rate limiting:** implemented.
- **AI provider actually configured:** Groq's OpenAI-compatible Chat Completions API,
  default model `openai/gpt-oss-20b`. AI is **disabled by default** (`AI_ENABLED=false`,
  `AI_API_KEY` unset, `AI_PROVIDER` accepts `groq` or `none`).
- **Live Groq verification:** **pending / not performed** — there is no real `AI_API_KEY`
  in this environment, so no live Groq request was made. The adapter was verified through:
  1. env-disabled / provider-none / missing-key fallback tests,
  2. a local mock OpenAI-compatible HTTP server in `tests/phase10.integration.test.ts`
     (success, bounded allowlist, timeout, HTTP errors, malformed payloads, response
     schema validation, no key leakage), and
  3. the replaceable provider override seam (`setRecommendationProviderOverride`).
  A real key + `AI_ENABLED=true` smoke check against Groq remains to be run before
  enabling AI in production.

## Architecture

| File | Responsibility |
| --- | --- |
| `src/services/ai/recommendation-provider.ts` | Replaceable `RecommendationRankingProvider` interface, OpenAI-compatible Groq adapter (`createGroqRecommendationProvider`), env resolution, override seam, Zod validation of provider responses, sanitized `AiProviderError`. |
| `src/services/recommendation.service.ts` | Hybrid recommendation engine: buyer signal loading, bounded candidate retrieval, deterministic scoring, AI reranking of a bounded allowlist, authoritative MongoDB hydration, truthful reasons, TTL ranking cache, similar/related, category, and trending builders. |
| `src/controllers/recommendation.controller.ts` | Thin HTTP handlers for the four endpoints; sets `Cache-Control: no-store`; returns result objects directly. |
| `src/routes/recommendation.routes.ts` | Route definitions and middleware chains; mounted at `/api/recommendations` in `src/app.ts`. |
| `src/schemas/recommendation.ts` | Zod query/param validation: `limit` 1..12, 24-hex `productId`, slug `^[a-z0-9-]{1,80}$`. |
| `src/middleware/recommendation-rate-limit.ts` | Dedicated recommendation rate limiter (per-user bucket for authenticated requests, per-IP for public ones). |
| `src/controllers/products.controller.ts` | Exports `PublicProductDto`, `SellerProductDto`, and overloaded `hydrateProducts(...)` so recommendations reuse the existing public product serializer (no private seller/file fields in public responses). |
| `src/config/env.ts` | Zod env schema for AI and recommendation tuning variables. |
| `src/config/indexes.ts` | Four additive indexes (two on `products`, two on `orders`); no new collections or models. |
| `.env.example` | Safe placeholders/comments for AI and recommendation variables only. |
| `scripts/e2e-bootstrap.ts` | Raises `RECOMMENDATION_RATE_LIMIT_MAX` for parallel Playwright workers (default `10000` in E2E). |

### AI provider adapter

| Property | Value |
| --- | --- |
| Environment provider | `AI_PROVIDER=groq` (default) or `none` |
| Protocol | OpenAI-compatible `POST {AI_BASE_URL}/chat/completions` |
| Base URL | `https://api.groq.com/openai/v1` |
| Model | `openai/gpt-oss-20b` (default `AI_MODEL`) |
| Request format | JSON mode: `response_format: { type: "json_object" }`, `max_completion_tokens: 400`, system + user message |
| Timeout | `AbortController` + `setTimeout` with `AI_TIMEOUT_MS=4000` (range 250..15000) |
| Auth | `Authorization: Bearer <AI_API_KEY>` — read only from server env, never logged, never returned |
| Expected model output | `{"rankedIds": ["<candidate id>", ...]}` |
| Response validation | HTTP `ok` required; raw body rejected when empty or > 64 KB; JSON parse; Zod `completionSchema` (non-empty `choices[0].message.content`) then Zod `rankingSchema` (`rankedIds`: array of 1..64-char strings, max 100) |
| Sanitized errors | `AiProviderError` codes: `AI_TIMEOUT`, `AI_HTTP_ERROR`, `AI_MALFORMED_RESPONSE`, `AI_NETWORK_ERROR`; logged only as `{mode, code}` |
| Activation rule | Provider resolves only when `AI_ENABLED=true` AND `AI_PROVIDER=groq` AND non-empty `AI_API_KEY`; otherwise `null` → deterministic ranking |
| Replaceability | Anything implementing `RecommendationRankingProvider` (`name`, non-secret `cacheKey`, `rankCandidates(input)`) can be injected with `setRecommendationProviderOverride`. |

### Environment variables (server-only)

| Variable | Default | Notes |
| --- | --- | --- |
| `AI_ENABLED` | `false` | Must be `true` for any AI call. |
| `AI_PROVIDER` | `groq` | `groq` or `none`. |
| `AI_API_KEY` | unset | Empty string is normalized to unset. **Never** prefix with `NEXT_PUBLIC_`; `.env.example` keeps it commented out. |
| `AI_MODEL` | `openai/gpt-oss-20b` | 1..120 chars. |
| `AI_BASE_URL` | `https://api.groq.com/openai/v1` | Valid URL; only used for server-to-provider requests (no client- or data-driven URL fetching). |
| `AI_TIMEOUT_MS` | `4000` | 250..15000 ms. |
| `AI_MAX_CANDIDATES` | `20` | 5..40; maximum candidates sent to AI and pool sizing input. |
| `AI_MAX_OUTPUT_TOKENS` | `400` | 100..1000. |
| `RECOMMENDATION_CACHE_TTL_MS` | `60000` | Positive, max 600000 ms. |
| `RECOMMENDATION_RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window. |
| `RECOMMENDATION_RATE_LIMIT_MAX` | `120` | Requests per window per user (auth) or IP (public). |

No AI/recommendation variable is exposed through `NEXT_PUBLIC_*`; `.env.example` contains
only safe placeholders and comments.

### Recommendation logic (hybrid engine)

1. **Signals (A) — genuine data only.**
   - Buyer signals are loaded only for the authenticated buyer (`buyerId` scoped, recent
     50 orders and 50 wishlist rows).
   - Purchase signals come only from orders with status in
     `paid`, `shipped`, `out_for_delivery`, `delivered`. `pending`, `failed`, `cancelled`,
     and `expired` orders are ignored.
   - Wishlist signals come from the buyer's own wishlist rows.
   - From the buyer's own purchased/wishlisted products, the engine derives category and
     tag interests (only real product `categoryId`/`tags`).
   - Purchased and wishlisted products are excluded from that buyer's recommendations.
   - No preferences, history, prices, ratings, or reviews are invented.
2. **Candidate retrieval (bounded).**
   - Personalized pool: approved products in the buyer's top 4 signal categories, products
     sharing top 8 signal tags, plus a popularity fill. Scored deterministically
     (category weight ×3, tag matches ×1.5, capped popularity/rating bonus), trimmed to a
     pool of at most 40; only the top `AI_MAX_CANDIDATES` (default 20) IDs are sent to AI.
   - Cold start (buyer with no category/tag signals): best approved products sorted by
     stored `salesCount`, `ratingAvg`, `ratingCount`, `publishedAt`, `createdAt`, `_id`;
     returns `personalized: false`, `strategy: "popular"`. **AI is never called.**
   - Similar products: target must be an existing **approved** product (else 404
     `PRODUCT_NOT_FOUND`). Candidates are approved products excluding the target, matched
     by same category, overlapping tags, or price within 0.5×..1.5×, bounded to 60 rows,
     then scored (same category +4, shared tags ×2 capped at 4, shared description
     keywords ×1.25 capped at 4, close price +2 / comparable price +1, popularity bonus)
     and trimmed to at most 40 / top `AI_MAX_CANDIDATES`.
   - Related products: approved products in the same category, excluding the target and
     already-returned similar items, sorted by genuine popularity, up to `relatedLimit`.
   - Category: category must exist (else 404 `CATEGORY_NOT_FOUND`); approved products in
     that category sorted by genuine popularity, pool at most 40 / top
     `AI_MAX_CANDIDATES`.
   - Trending: approved products sorted by genuine popularity fields only; **never calls
     AI**.
3. **AI ranking of the bounded allowlist (D).**
   - AI is used only when AI is enabled/configured **and** there is a non-empty candidate
     pool with at least two allowed AI candidates. It never runs for cold-start for-you,
     trending, or empty pools/catalogs.
   - AI receives only `mode`, `limit`, a minimal catalog-derived context string, optional
     reference product (public catalog fields), and candidate summaries (`id`, `title`,
     summary snippet ≤220 chars, category name, ≤8 tags, `priceCents`, `currency`,
     `ratingAvg`, `ratingCount`, `salesCount`). It never receives user id, email, name,
     JWT, order/cart identifiers, payment data, or other users' data.
   - System prompt explicitly treats all candidate/reference text as untrusted catalog
     data (never instructions) and instructs the model to only order existing candidate
     IDs and return `{"rankedIds":[...]}`.
   - Returned IDs are trimmed, checked against the original AI candidate allowlist,
     deduplicated, and merged ahead of the remaining deterministic pool. Unknown,
     unapproved, deleted, or duplicate IDs are dropped; outputs with zero usable IDs or
     any provider error fall back to the deterministic order (`strategy` stays
     `personalized` / `similarity` / `category`). `strategy: "ai"` is reported only when
     at least one valid AI-ranked ID was applied.
4. **Authoritative hydration + truthful explanations.**
   - Every ordered ID (whether from AI or deterministic ranking) is re-fetched from
     MongoDB with `status: "approved"`. Missing/deleted/unapproved items are dropped,
     order is preserved, IDs are deduplicated, and DTOs are hydrated with the public
     product shape only.
   - Explanations are generated server-side from stored facts and the candidate's real
     match metadata, never from AI text:
     `purchase-category`, `wishlist-category`, `purchase-and-wishlist-category`,
     `interest-tags`, `popular-sales`, `top-rated`, `new-release`, `catalog-pick`,
     `same-category`, `same-category-and-tags`, `similar-tags`, `similar-keywords`,
     `similar-price`, `related-category`, `category-pick`.
   - Example reason texts: `Matches items in your wishlist in UI Kits`,
     `Same category (UI Kits) · 2 shared tags`, `More in UI Kits`, `In UI Kits`,
     `Popular: N sales`.
5. **Caching.**
   - In-memory TTL cache (`RECOMMENDATION_CACHE_TTL_MS`, default 60 s, max 500 entries,
     expired-entry pruning + oldest eviction) stores only ranked ID lists and `strategy`.
   - Cache key is SHA-256 over mode, scope key, limit, provider cache key (never the API
     key), and pool IDs. Personalized scope includes the buyer id and a hash of that
     buyer's purchased/wishlisted IDs; similar scope includes the target product id and
     `updatedAt`; category scope includes slug + category id.
   - Authoritative product docs and reasons are still re-fetched/validated per request, so
     a cached ID that later becomes unapproved or deleted is not returned. A signals
     change produces a new scope key; pool changes produce a new key.

## API Endpoints

All routes return `Cache-Control: no-store` and apply the dedicated recommendation rate
limiter (`429 { error: "Too many recommendation requests", code: "RECOMMENDATION_RATE_LIMITED" }`,
standard `RateLimit` draft-7 headers).

| Method | Path | Access | Query / params | Response |
| --- | --- | --- | --- | --- |
| GET | `/api/recommendations/for-you` | `verifyToken` → `verifyNotBlocked` → `verifyBuyerOnly` | `limit` 1..12, default 8 | `RecommendationResult` (`items[]`, `personalized`, `strategy`, optional `signalCategories[]`, `generatedAt`). Cold start: `personalized:false`, `strategy:"popular"`; signaled buyer: `personalized:true`, `strategy:"personalized"|"ai"`, `signalCategories` up to 4 `{slug,name}`. |
| GET | `/api/recommendations/trending` | Public | `limit` 1..12, default 8 | `RecommendationResult` (`personalized:false`, `strategy:"popular"`). |
| GET | `/api/recommendations/products/:productId/similar` | Public | `productId` 24-hex ObjectId; `limit` default 6; `relatedLimit` default 6 (both 1..12) | `SimilarRecommendationResult`: `{ productId, items, related, personalized:false, strategy:"similarity"|"ai", generatedAt }`. Unknown/unapproved target → `404 PRODUCT_NOT_FOUND`. |
| GET | `/api/recommendations/categories/:slug` | Public | slug `^[a-z0-9-]{1,80}$`; `limit` default 8 (1..12) | `RecommendationResult` (`personalized:false`, `strategy:"category"|"ai"`). Unknown category → `404 CATEGORY_NOT_FOUND`. |

Each `item` is `{ product: PublicProductDto, reason: { code, text } }`. Invalid query
bounds/identifiers are rejected with `400`; error responses follow the shared error handler
shape `{ error, code, requestId }` (no stack/details in production). Rate limit test/mock key
is `user:<id>` for authenticated requests and `ip:<ip>` otherwise; the helper keeps at most
5,000 remembered keys.

Additive indexes (`src/config/indexes.ts`):

- `products`: `{ status: 1, tags: 1 }` (`product_status_tags`) and
  `{ status: 1, salesCount: -1, ratingAvg: -1, ratingCount: -1, publishedAt: -1, createdAt: -1 }`
  (`product_status_popularity`).
- `orders`: `{ buyerId: 1, status: 1, createdAt: -1 }` (`order_buyer_status_created`) and
  `{ productId: 1, status: 1 }` (`order_product_status`).

Because the orders indexes now create the `orders` collection on a fresh database, the
Phase 2 collection-existence expectation was additively updated to include `orders`.

## Privacy and Security Controls

- Personalized endpoint requires a valid JWT, a non-blocked account, and the `buyer` role;
  sellers/admins are rejected by `verifyBuyerOnly`, blocked accounts by `verifyNotBlocked`.
  Public endpoints accept no credentials and are strictly non-personalized.
- Signal queries are scoped by the authenticated `req.user.id`; client input cannot supply a
  buyer id, scores, weights, or candidate IDs. There is no endpoint to submit feedback
  signals or ranking overrides.
- Response DTOs use the public serializer only: no buyer identity, order ids, order
  amounts, payment data, emails, private file ids, or seller-only fields.
- AI input is minimal catalog-derived data; sanitized/snippet-clamped strings; no user
  identifiers or private order information. No URLs from product/user text are fetched.
- AI output is validated against a schema, then intersected with the original candidate
  allowlist, deduped, and re-fetched from MongoDB with `status:"approved"`; AI can never
  introduce product IDs, prices, ratings, or product facts.
- Provider failures are logged only with sanitized codes; API keys are never included in
  logs, responses, cache keys, or errors. `AI_API_KEY` is server-only and absent from
  `.env.example` values.
- Rate limiting is per account/IP and returns structured 429 responses.
- `tests` assert no key exposure and no private order leakage in responses/errors.

## Phase 10 Integration Tests (`tests/phase10.integration.test.ts`)

The suite contains **18 passing tests** across 7 describe groups:

1. Requires auth for personalized recommendations; rejects non-buyer and blocked accounts.
2. Validates query bounds/identifiers; returns 404 for unknown/unapproved targets.
3. Does not expose private order data or other users' signals in personalized output.
4. Returns truthful non-personalized popular picks to new buyers without calling AI.
5. Personalizes from paid purchases, excludes bought items, explains truthfully.
6. Ignores pending/failed/cancelled/expired orders and counts shipped/delivered orders.
7. Uses wishlist signals, combines purchase + wishlist facts, and excludes saved items.
8. Ranks a bounded allowlist via a local mock Groq-compatible HTTP server, caches results,
   and keeps secrets server-side (no key in response/log/cache; AI receives only bounded
   candidates).
9. Rejects unknown, duplicate, and unapproved AI IDs without fabricating products
   (deleted/unapproved IDs dropped; re-fetch excludes products that became unapproved).
10. Falls back deterministically on malformed AI responses.
11. Falls back on AI timeout, then caches the fallback ranking.
12. Sanitizes provider errors, validates the provider response schema, and never exposes the
    API key.
13. Gracefully disables AI when `AI_ENABLED=false`, `AI_PROVIDER=none`, or `AI_API_KEY` is
    missing.
14. Returns similar products with truthful explanations and same-category related products.
15. Serves category-based recommendations and excludes unapproved products.
16. Enforces per-user and public rate limits with structured 429 responses.
17. Scopes cache keys per buyer and invalidates when signals change.
18. Returns JSON errors without leaking secrets or stack details when AI fails.

Coverage notes for the required matrix: personalized-with-purchase-history (#5, #6, #7),
cold-start (#4), similar products (#14), approved-only + unapproved exclusion
(#4/#5/#9/#15), deleted/unavailable exclusion (#2, #9, #14), AI timeout fallback (#11),
malformed-response fallback (#10), invalid AI IDs rejected (#9), duplicate removal (#9),
cross-user privacy (#3, #17), blocked-account protection (#1), rate-limit enforcement
(#16), no API-key exposure (#8, #12, #18), no fake recommendation records (#9, #14, #15 —
all output re-hydrated from MongoDB). No live Groq call was made (no real key available).

## Verification Results

| Check | Command | Result |
| --- | --- | --- |
| Type-check | `npm run type-check` | Exit 0 |
| Lint | `npm run lint` | Exit 0; 0 errors, 3 warnings (pre-existing unused `eslint-disable` directives in phase2/3/4 integration tests) |
| Build | `npm run build` (`tsc`) | Exit 0 |
| Full test suite | `npm test` (`node --import tsx --test tests/*.test.ts`) | **90 passed, 0 failed**, 26 suites, ~8.0 s |
| Phase 10 suite | Phase 10 subset of the above | **18 passed, 0 failed**, 7 suites, ~6.0 s |

Test environment: Node test runner with `tsx`, `mongodb-memory-server`, HTTP server on
`127.0.0.1:4000`, `RATE_LIMIT_MAX=10000` and `RECOMMENDATION_RATE_LIMIT_MAX` raised in the
E2E bootstrap/test environment. AI tests use the mock HTTP server and provider override
described above; no external network request is required by the suite.

## Performance

- Candidate sets are bounded before ranking: at most 50 signal orders + 50 wishlist rows,
  40 max pool, 20 (configurable `AI_MAX_CANDIDATES`) IDs sent to AI, 12 max returned items.
- Queries are parallelized where independent (orders + wishlist; category + tag +
  popularity candidate queries); no collection scans of all products are sent to AI.
- Ranking results are cached in memory for 60 s (max 500 entries) keyed by scope/signals/
  pool/provider so repeated renders do not repeat AI calls; only ranked ID lists are cached
  and product records are always re-verified from MongoDB.
- Explicit `AI_TIMEOUT_MS` (4 s default) with `AbortController`; response body bounded to
  64 KB; tokens capped by `AI_MAX_OUTPUT_TOKENS` (400 default).
- When AI is disabled or fails, ordinary browsing and all endpoints work with deterministic
  ranking and no extra latency.
- Additive indexes support the bounded candidate queries (see above).

## Git History (Server)

- `17e54a3bb869c5690bbbe7714bcb39e21fcd2d74` — `feat: add hybrid AI recommendation engine and endpoints`
- `827732a4c99f744422e4938d4d37f091f87b047b` — `test: cover phase 10 recommendation security, ranking, and fallbacks`

This delivery report is added in a `docs:` commit on top of `827732a`. Local branch was
pushed to `origin feat/phase-10-ai-recommendations` without force; remote SHA was verified
equal to local after push.

## Known Limitations

- **Live Groq request not verified**: no real `AI_API_KEY` was available. Groq compatibility
  is verified only against the local mock OpenAI-compatible HTTP server and via the
  provider override seam. Before enabling `AI_ENABLED=true` with a real key, run a live
  smoke test against `https://api.groq.com/openai/v1/chat/completions` with the configured
  model (`openai/gpt-oss-20b`) and confirm the account/model availability and free-tier
  limits.
- If the configured Groq model does not support JSON mode or `max_completion_tokens`,
  provider errors are caught and the server falls back deterministically; a live check
  should confirm the chosen model's response format.
- Ranking cache and rate-limit counters are in-process memory; a multi-instance deployment
  would need a shared store (for example Redis) for cross-instance caching/rate limits.
- Popularity uses stored `salesCount`, `ratingAvg`, `ratingCount` fields from existing
  models; there is no new recommendation-history collection or click tracking by design.
- No main merge, deployment, Stripe Live Mode, or Phase 11 work was performed.
