# PixelMart Server

PixelMart API is the backend for the PixelMart digital-product marketplace (academic/demo project). It provides authentication/session bridging, catalog and marketplace APIs, seller/admin workflows, Stripe TEST MODE checkout/webhook handling, AI recommendation/assistant endpoints, and private file storage/download services.

## Live API

- Production API: https://pixelmart-server-b1vu.onrender.com
- Health endpoint: `GET /health` (https://pixelmart-server-b1vu.onrender.com/health)
- Client app: https://pixelmart-client-eight.vercel.app
- Server repository: https://github.com/mohhammadullah/PIXELMART_server
- Client repository: https://github.com/mohhammadullah/PIXELMART_client

## Technologies (from `package.json`)

| Area | Package / stack |
|---|---|
| Runtime/framework | Node.js (>=20), Express 5, TypeScript |
| Database | MongoDB (`mongodb` driver) |
| Auth | `better-auth` (session/auth), `jose` (JWT signing/verification) |
| Validation/security | `zod`, `helmet`, `cors`, `express-rate-limit` |
| Payments | `stripe` (TEST MODE integration) |
| Storage SDK | `@vercel/blob` (free Hobby private Blob store), `@aws-sdk/client-s3` (S3-compatible private object storage provider) |
| Config/logging | `dotenv`, structured JSON logger (project code) |
| Dev/test | `tsx`, `eslint`, `typescript-eslint`, `mongodb-memory-server` (tests), Node test runner |

## Architecture / Major Modules

```text
src/
  app.ts                 Express app composition, middleware, route mounting
  server.ts              Startup/shutdown, DB connect, indexes/categories/auth init
  config/                env validation, DB client, Better Auth, indexes/categories
  controllers/           Route handlers (auth/products/orders/files/admin/etc.)
  middleware/            request context, security, auth, RBAC, validation, errors
  routes/                API route definitions
  schemas/               Zod schemas/types
  services/              storage, analytics, recommendations, etc.
  utils/                 async handler, JWT, helpers
  errors/                AppError
```

## API Surface (high level)

- **Health:** `GET /health`
- **Auth:** Better Auth handler mounted at `/api/auth/*`; app session-token endpoint `GET /api/auth/session-token`; protected profile endpoints (`/api/me`)
- **Public catalog:** categories/products listing/detail/preview endpoints
- **Buyer:** orders, checkout session creation, downloads (paid/authorized), wishlist, reviews, buyer analytics
- **Seller:** seller applications (create/read/update own), seller products/files, seller orders/analytics
- **Admin:** users, seller applications decisions, product moderation, analytics exports/overview
- **Payments:** Stripe checkout session creation + Stripe webhook (`POST /api/buyer/webhook/stripe`, raw body verification)
- **AI:** recommendation endpoints (`/api/recommendations/*`) and assistant endpoint (`/api/assistant`)

## Authentication, Authorization, and Ownership

- **Better Auth** is configured in `src/config/auth.ts` with MongoDB adapter.
- **Email/password auth** is enabled. **Google social login** is enabled only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are configured.
- **Session/JWT bridge:** `GET /api/auth/session-token` verifies the Better Auth session server-side and issues an app JWT (`jose`, HS256) containing user/session identifiers.
- **JWT/session verification:** protected routes verify Bearer JWT, load the user from DB, confirm the session exists and is not expired, and reject blocked users.
- **RBAC:** role middleware enforces buyer/seller/admin access (`verifyBuyer*`, `verifySeller`, `verifyAdmin`, `verifyNotBlocked`).
- **Ownership checks:** seller product/file access is owner-scoped; buyer order access/download requires matching buyer ownership; seller order access is seller-owned (admin override where implemented).

## MongoDB, Models, Indexes, Analytics

- MongoDB connection/config is validated via env (`MONGODB_URI`, `MONGODB_DB`, `MONGO_TRANSACTIONS`).
- Collections used by the implementation include users/sessions/auth collections (Better Auth), `categories`, `products`, `files`, `seller_applications`, `orders`, `wishlist`, `reviews`, etc.
- Startup ensures indexes (`src/config/indexes.ts`) for auth/session lookups, product/catalog queries, seller application uniqueness (one pending per user), wishlist uniqueness, orders/payment lookup/idempotency fields, etc.
- Analytics endpoints provide buyer/seller/admin overview and export datasets (server-side aggregation/services).

## Catalog / Product Features

- Public approved-product listing and detail endpoints.
- Search/filter/sort/pagination for catalog queries (including category/price/search/sort/page/limit handling).
- Seller product CRUD (owner-scoped) and admin moderation endpoints.
- Public preview endpoint for approved products; private asset storage is separate from preview delivery.

## Seller Application and Admin Moderation

- Buyer can submit/read/update own seller application (pending-state rules enforced).
- Admin can list/review/decide seller applications.
- Admin moderation endpoints exist for users and products (including protected-role/safety checks in user admin flows).

## Stripe (TEST MODE) Checkout and Webhook

- Stripe is used for checkout session creation and webhook processing.
- **TEST MODE only:** use Stripe test keys (`sk_test_...`, `whsec_...`). Do not use live keys.
- Checkout session creation validates buyer auth, product approval/price server-side, and stores/reuses pending order state as implemented.
- Webhook endpoint uses raw request body and verifies Stripe signature (`STRIPE_WEBHOOK_SECRET`) before processing events.
- Payment/order status updates are driven by webhook verification; seller fulfillment status updates do not change payment status.

## AI Recommendation / Assistant Endpoints

- AI-powered recommendation/assistant endpoints exist (`/api/recommendations/*`, `/api/assistant`).
- AI is **disabled by default** (`AI_ENABLED=false`) and falls back to deterministic ranking when disabled/provider/key is missing.
- Supports Groq or Google Gemini via OpenAI-compatible configuration (server-side only; never expose AI key to client).
- AI behavior/quality depends on deployment env configuration and provider availability.

## Private File Upload/Download Architecture

- Seller uploads are stored as private files (never in MongoDB documents as blobs).
- `src/services/storage.service.ts` supports:
  - `local` private disk storage (dev/test; ephemeral on many hosts)
  - `s3` private S3-compatible object storage (AWS SDK S3 client; supports custom endpoint/path-style config for R2-compatible providers)
  - `vercel-blob` private Vercel Blob Hobby storage (`@vercel/blob`, no payment method, no overage charges; hard Hobby monthly caps with a 30-day block on exceed). Requires a **private** Blob store and `BLOB_READ_WRITE_TOKEN`. Enforces a server-side `STORAGE_BLOB_QUOTA_BYTES` cap (default 512 MB, below Hobby's 1 GB allowance), file-type/size allowlists, and safe cleanup via `deletePrivateFile`.
- Upload validation includes allowlists/size limits and checksum handling.
- Product previews and private assets are handled separately.
- Buyer download endpoint (`GET /api/buyer/orders/:id/download`) enforces:
  - authenticated buyer role
  - order ownership
  - paid/delivered order status
  - order-product linkage
  - product asset file record lookup
  - private storage read + attachment response headers

### Free private storage setup (Vercel Blob Hobby)
1. In the existing Hobby Vercel account, create a **Private** Blob store (no payment method required; no overage charges).
2. Generate a read-write token (`BLOB_READ_WRITE_TOKEN`) and set it **only** on the server (Render), together with `STORAGE_PROVIDER=vercel-blob`. Never expose it to the client.
3. Optionally set `STORAGE_BLOB_QUOTA_BYTES` lower if other projects on the same Hobby account also use Blob (the 1 GB/10k simple ops/2k advanced ops/10 GB transfer allowance is **account-wide**).
4. Uploads use private keys (`asset/<uuid>.<ext>`, `preview/<uuid>.<ext>`), never public URLs; delivery remains through authenticated server endpoints.

**Backup and recovery limitations:** Blob Hobby is a free quota-limited service with no SLA and a 30-day access block when quota is exceeded (no overage billing, but downloads fail during the block). Keep local masters of any original assets you own before uploading; there is no automated cross-provider backup or migration. Deleting a blob is permanent. No production files or environment variables are migrated or modified by this codebase.

### Important storage status (current)
- **Free Vercel Blob Hobby (`vercel-blob`) and S3-compatible (`s3`) providers are implemented in code**, but **no durable provider is configured in production yet**.
- Production Render storage env vars are not configured (no secrets are documented here).
- The original paid Card Kit download is currently blocked by a **missing stored asset/object** in production storage (not a UI route issue). Do not claim successful production downloads until the original asset is recovered and re-linked through the normal flow.

## Installation / Local Development

### Prerequisites
- Node.js `>=22` (required by `@vercel/blob` v3)
- npm
- MongoDB instance (local or Atlas)

### Setup
```bash
npm install
cp .env.example .env
npm run dev
```

Default local server: `http://localhost:4000` (per `PORT` default).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start dev server with watch (`tsx watch src/server.ts`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run start` | Run compiled server (`node dist/server.js`) |
| `npm run lint` | Run ESLint |
| `npm run type-check` | Run TypeScript checks (`tsc --noEmit`) |
| `npm run test` | Run Node test runner via tsx (`node --import tsx --test tests/*.test.ts`) |

## Environment Variables (from `.env.example` / code)

> Never commit real secrets. Use test credentials only for Stripe. Do not expose server secrets in client code.

| Variable | Required | Purpose / notes |
|---|---|---|
| `NODE_ENV` | Yes | `development` / `test` / `production` |
| `PORT` | Yes | API port (default `4000`) |
| `LOG_LEVEL` | Yes | `debug`/`info`/`warn`/`error` |
| `CLIENT_ORIGINS` | Yes | Comma-separated exact CORS/origin allowlist (no wildcard) |
| `RATE_LIMIT_WINDOW_MS` | Yes | Global API rate-limit window |
| `RATE_LIMIT_MAX` | Yes | Global API rate-limit max requests |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `MONGODB_DB` | Yes | Database name |
| `MONGO_TRANSACTIONS` | Yes | Enable transactions (replica set/Atlas) |
| `BETTER_AUTH_URL` | Yes | Better Auth base URL |
| `BETTER_AUTH_SECRET` | Yes | Better Auth secret (real secret required in prod) |
| `JWT_SECRET` | Yes | App JWT signing secret (real secret required in prod) |
| `JWT_ISSUER` | Yes | JWT issuer |
| `JWT_AUDIENCE` | Yes | JWT audience |
| `JWT_TTL_SECONDS` | Yes | JWT lifetime seconds |
| `GOOGLE_CLIENT_ID` | Optional | Google login client ID (optional; both Google vars required to enable) |
| `GOOGLE_CLIENT_SECRET` | Optional | Google login secret (optional; both Google vars required to enable) |
| `STORAGE_PROVIDER` | Yes | `local`, `s3`, or `vercel-blob` (private storage provider) |
| `ALLOW_EPHEMERAL_STORAGE_IN_PRODUCTION` | Optional | Explicit acknowledgement for ephemeral local storage in production (not durable) |
| `STORAGE_LOCAL_DIR` | Yes | Local private storage directory |
| `STORAGE_SIGN_TTL_SECONDS` | Yes | Signed/preview URL TTL seconds |
| `STORAGE_S3_BUCKET` | Required for `s3` | S3/R2 bucket name |
| `STORAGE_S3_REGION` | Required for `s3` | S3 region (`auto` may be used for R2 in deployment config) |
| `STORAGE_S3_ENDPOINT` | Optional/depends | S3-compatible endpoint (used for R2-compatible providers) |
| `STORAGE_S3_FORCE_PATH_STYLE` | Optional/code-supported | Force path-style S3 requests (code supports this env var) |
| `AWS_ACCESS_KEY_ID` | Required for `s3` | S3/R2 access key ID |
| `AWS_SECRET_ACCESS_KEY` | Required for `s3` | S3/R2 secret access key |
| `BLOB_READ_WRITE_TOKEN` | Required for `vercel-blob` | Private Vercel Blob store read-write token (server-only) |
| `STORAGE_BLOB_QUOTA_BYTES` | Optional for `vercel-blob` | Server-side upload cap in bytes (default 536870912 = 512 MB) |
| `STRIPE_SECRET_KEY` | Optional but required for payments | Stripe **test** secret key (`sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Optional but required for webhook verification | Stripe webhook signing secret (`whsec_...`) |
| `CLIENT_URL` | Yes | Client URL used for checkout redirects |
| `AI_ENABLED` | Optional | Enable AI features (`false` default) |
| `AI_PROVIDER` | Optional | `none` / `groq` / `google` |
| `AI_API_KEY` | Optional | AI provider API key (server-only) |
| `AI_MODEL` | Optional | AI model name |
| `AI_BASE_URL` | Optional | AI provider base URL |
| `AI_TIMEOUT_MS` | Optional | AI timeout |
| `AI_MAX_CANDIDATES` | Optional | Recommendation candidate cap |
| `AI_MAX_OUTPUT_TOKENS` | Optional | AI output token cap |
| `RECOMMENDATION_CACHE_TTL_MS` | Optional | Recommendation cache TTL |
| `RECOMMENDATION_RATE_LIMIT_WINDOW_MS` | Optional | Recommendation rate-limit window |
| `RECOMMENDATION_RATE_LIMIT_MAX` | Optional | Recommendation rate-limit max |
| `ANALYTICS_CACHE_TTL_MS` | Optional | Analytics cache TTL (0 disables) |

## Render Deployment (summary)

1. Create a Render Web Service from this repo/branch.
2. Set build/start commands (`npm install && npm run build` / `npm run start`) and Node runtime.
3. Configure env vars in Render dashboard (never commit secrets).
4. Set `BETTER_AUTH_URL`, `CLIENT_URL`, and `CLIENT_ORIGINS` to deployed URLs.
5. Use Stripe **TEST MODE** keys/webhook secret for test checkout.
6. Verify `GET /health` returns 200 and DB health is reported by the service.
7. For free durable uploads/downloads in production, configure a private Vercel Blob Hobby store (`STORAGE_PROVIDER=vercel-blob` + `BLOB_READ_WRITE_TOKEN`) and redeploy; alternatively configure private S3-compatible storage (`STORAGE_PROVIDER=s3` + required S3 vars/credentials).

## Known Limitations / Current Production Status

- **Stripe is TEST MODE only.** No live payment processing is claimed.
- One real Stripe TEST MODE purchase was verified on 2026-12-25 (Code Card Pack, $5.00): checkout session created, webhook marked order paid, 10% platform / 90% seller split recorded, authorized buyer download available, and a genuine verified-purchase review submitted.
- Pending order `6b2e42367fca6d2f62483f25` ($9.00, Express 5 + TypeScript Modular Server Starter) remains pending with no Stripe session/payment intent (left as-is; no cancel/pay/delete action taken).
- **Durable private provider (`vercel-blob`, free Hobby) is implemented and used for private storage; S3 is also supported.** Production storage config/secrets are managed in deployment env (not in repo).
- **Three legacy approved products have missing stored assets/previews** (Card Kit, Public Sans, Inter). Original assets were not fabricated/replaced.
- Google login is conditional on server env configuration (both Google vars required).
- AI features are config-dependent and disabled by default.

## Final Submission (2026-12-25)

- Final server branch/SHA: `feat/phase-14-full-execution-authorization` @ `ded4be53057cf8db9b8c425ffcff74c661b1d60c`
- Final client branch/SHA: `feat/phase-14-full-execution-authorization` @ `5afe52b561bc7a2f2ef2f90f2edfe57bfdfb06f9`
- Production API: https://pixelmart-server-b1vu.onrender.com (`/health` OK)
- Production client: https://pixelmart-client-eight.vercel.app
- Quality gates: build PASS, lint PASS (0 errors), tests 137/137 PASS.
- Admin password is not included in repo/docs; provide via secure submission channel.
