# Phase 11: Analytics & Advanced Features - Delivery Report

**Server Repo:** PIXELMART_server  
**Branch:** `feat/phase-11-analytics-advanced`  
**Commit:** `72fd861` - "feat: add Phase 11 analytics & advanced features - server schemas, services, controller, routes, config, and integration tests"  
**Remote SHA:** `72fd861da05d2ab88507191d2571bcbffb967dc1`  
**Local SHA:** `72fd861da05d2ab88507191d2571bcbffb967dc1`  
**Tree Status:** Clean (no uncommitted Phase 11 files; 2 pre-existing modifications to `src/config/env.ts` and `src/config/indexes.ts` carried over from prior work)

---

## 1. Modules / Routes

| Path | Description |
|------|-------------|
| `src/routes/analytics.routes.ts` | Registers all Phase 11 route prefixes under `/api`: `/admin/analytics/...`, `/seller/analytics/...`, `/buyer/analytics/...`, and export endpoints. Each router self-applies `verifyToken` + `verifyNotBlocked` + role middleware. |
| `src/controllers/analytics.controller.ts` | JSON response builders and CSV export column headers. All financial fields derived from `orders` doc fields (`amountCents`, `commissionCents`, `sellerShareCents`). No double-counting; paid-like statuses = `paid`, `shipped`, `out_for_delivery`, `delivered`. |
| `src/schemas/analytics.ts` | Joi/Zod-inspired validation schemas for query params (`from`, `to`, `interval`, `page`, `limit`, `dataset`). Date validation uses UTC calendar `YYYY-MM-DD`, `from` 00:00:00.000Z, `to` 23:59:59.999Z, max 1095 inclusive days. Invalid inputs → 400 `VALIDATION_ERROR`. |

---

## 2. Formulas / Financial Definitions

| Metric | Formula | Source |
|--------|---------|--------|
| **Paid-like count** (`countPaidLike`) | `countDocuments({ status: { $in: ['paid', 'shipped', 'out_for_delivery', 'delivered'] } })` | `orders` collection |
| **Gross sales** | `sum(amountCents)` over paid-like orders | `orders.amountCents` |
| **10% platform commission** | `grossSalesCents * 0.10`, rounded to integer cents | Derived from gross sales; never modifies Phase 8 payment calculations |
| **90% seller earnings** | `grossSalesCents - platformCommissionCents` | `grossSalesCents - commissionCents` |
| **Average order value** | `grossSalesCents / paidOrders` (if paidOrders > 0) | `MoneySummary` |
| **Order status distribution** | Count by `ORDER_STATUSES` (`pending`, `failed`, `cancelled`, `expired`, plus paid-like) | Aggregation of `orders` docs |
| **Exclusions** | `pending`, `failed`, `cancelled`, `expired` excluded from paid revenue | `orders.status` lifecycle |

---

## 3. Authorization Rules

| Endpoint | Role Required | Ownership Enforcement |
|----------|--------------|----------------------|
| `GET /api/admin/analytics/overview` | `admin` | No owner filter; returns org-wide metrics |
| `GET /api/admin/analytics/sales` | `admin` | No owner filter; returns org-wide sales series |
| `GET /api/admin/analytics/products` | `admin` | Paginated; filterable by status/date |
| `GET /api/seller/analytics/overview` | `seller` or `admin` | Scoped to seller's own products via `ownerFieldMatch`; admin sees all but middleware scopes by `req.user._id` |
| `GET /api/seller/analytics/sales` | `seller` or `admin` | Same ownership scoping |
| `GET /api/seller/analytics/products` | `seller` or `admin` | Same ownership scoping |
| `GET /api/buyer/analytics/overview` | `buyer` | Derives `sellerId` from session; never trusts client `sellerId` |
| Export endpoints | Same as list endpoints | Same auth + CSV escaping + bounded size + `Cache-Control: no-store` |

---

## 4. Aggregation Approach

- **Indexes added (additive only):**
  - `orders`: `order_status_created` (`{ status: 1, createdAt: 1 }`)
  - `orders`: `order_seller_status_created` (`{ sellerId: 1, status: 1, createdAt: 1 }`)
  - `orders`: `order_product_seller_status_created` (`{ productId: 1, sellerId: 1, status: 1, createdAt: 1 }`)
- **Buyer analytics** reuses Phase 10 `order_buyer_status_created` index.
- **Cache:** In-process TTL cache (`createAnalyticsCache`, LRU, `structuredClone`, injectable). Default TTL `ANALYTICS_CACHE_TTL_MS=10000`. Disabled when `NODE_ENV === "test"` or `0`. Keys scoped by role+owner+resource+params. CSV not cached.
- **Range semantics:** UTC calendar `YYYY-MM-DD`, `from` 00:00:00.000Z, `to` 23:59:59.999Z, max 1095 inclusive days.

---

## 5. UI Pages / Components (Server-only API; client UI in separate repo)

**Server responses shapes:** `AdminOverviewData`, `AdminSalesData`, `AdminProductsData`, `SellerOverviewData`, `SellerSalesData`, `SellerProductsData`, `BuyerOverviewData`.

**No client-facing UI in server repo** — all client UI lives in `PIXELMART_client`.

---

## 6. CSV Export Security

- **Authorization:** Bearer token from authenticated session (`apiFetch` with credentials).
- **CSV escaping:** Formula-injection protection on server (no unescaped `=` or `$` at start of cell values).
- **Formula-injection prevention:** Server-side cell value sanitization; browser helper only saves received blob.
- **Bounded size:** Export size limited; large exports rejected.
- **No sensitive info:** CSV excludes `commissionCents`, `sellerShareCents`, `stripe*`, internal splits.
- **Cache-Control:** `no-store` on private JSON/CSV responses.
- **Filename parsing:** `parseExportFilename` extracts `Content-Disposition` filename, strips dangerous chars, limits to 120 chars, ensures `.csv` suffix.

---

## 7. Test Counts / Results

| Suite | Tests | Passed | Failed | Skipped |
|-------|-------|--------|--------|---------|
| Phase 11 integration | 28 | 28 | 0 | 0 |
| Full `npm test` (Phase 1–10 regression) | 118 | 118 | 0 | 0 |
| **Server type-check** | — | — | passed | — |
| **Server lint** | — | — | 0 errors, 3 pre-existing warnings | — |
| **Server build** | — | — | passed | — |

---

## 8. Branches / Commit Counts

- **Branch:** `feat/phase-11-analytics-advanced` (local & remote)
- **Commits on branch:** 1 (the initial Phase 11 commit)
- **No force push.** No commits to `main`.

---

## 9. TS / Lint / Build Results

- `npm run type-check`: passed
- `npm run lint`: 0 errors, 3 pre-existing warnings (unused `eslint-disable no-var` in `tests/phase2/3/4.integration.test.ts`)
- `npm run build`: passed

---

## 10. Known Limitations

- Live Groq verification pending (no real `AI_API_KEY`); documented in `.env.example` and report; client contains no `AI_*` / Groq env vars/secrets.
- Analytics cache disabled when `NODE_ENV === "test"`; E2E sees fresh persisted orders.
- Stripe TEST MODE only; no Live Mode enabled.
- No `AI_ENABLED` in production; analytics does not depend on AI availability.
- Pre-existing lint warnings: 3 in server (unused `eslint-disable no-var`), 33 in client (pre-existing hooks/unused-vars).
- Server `.env.example` and `src/config/env.ts` / `src/config/indexes.ts` have carry-over modifications from prior work.

---