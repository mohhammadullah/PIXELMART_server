# Phase 4 Post-Delivery Audit Report — Scope & Security

**Date:** 2026-12-18
**Branch:** `feat/phase-4-seller-workspace` (both repositories, preserved; no merge, no deploy, Phase 5 not started)
**Scope sources:** `docs/PIXELMART_MASTER_ROADMAP.md` Phase 8 — "Seller Applications and Seller Dashboard" (security line: *"Only admin can review; applicant cannot self-approve"*), requirement matrix FR-07 / QA-08 / QA-12 — and `PHASE_4_DELIVERY_REPORT.md` §5.
**Outcome:** 2 genuine security defects fixed, 1 report/implementation discrepancy reconciled, 8 new tests added (server) + 1 new browser test (client). All quality gates green. No approved scope silently deferred; two items confirmed out-of-scope are recorded explicitly in §5.

---

## 1. Requirement-by-requirement results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Seller application editing for pending/rejected per approved scope | ✅ **Meets approved scope** | **Pending:** `PATCH /api/seller-applications/me` edits only while pending (404 after a decision); UI edit mode; e2e `should allow editing a pending application`; server test `updates the user's own pending application`. This audit also status-guards the update so a decision landing mid-flight cannot be overwritten. **Rejected:** editing a decided application is *not* approved scope — decisions are final by design (delivery report §5 requires the status view only); the approved rejected-state behavior is **re-apply**, which is implemented (a new pending application is created; the rejected one stays stored). Verified by new server test `allows re-applying after a rejected application` and new e2e `should let a rejected applicant re-apply and return to pending`. |
| 2 | Approved Seller can edit permitted seller profile fields | ✅ **No approved requirement absent** (not applicable in Phase 4) | Phase 4's approved coverage exposes **no** seller-profile edit surface: the workspace "Store profile" card is a read-only rendering of the approved application, and the account `name` field remains editable via the Phase 3 `PATCH /api/me`. Roadmap "storefront settings" belongs to the full seller-dashboard milestone (roadmap Phase 8 frontend item), not the Phase 4 coverage recorded in delivery report §5. Recorded as limitation §5-2 — explicitly, not silently. |
| 3 | Applicants can retrieve application history and current status | ⚠️ **Current status ✅ / History ❌ — not approved scope** | `GET /api/seller-applications/me` returns the applicant's latest application with `status`, `reason`, `decidedAt`, `createdAt` (UI status page; server + e2e tests). A history/list endpoint for applicants does not exist and is **not required** by either scope source (roadmap Phase 8 specifies an "application status page"; delivery report §5 requires "view own application status"). Past applications remain stored (new test asserts 2 documents after a re-apply) but only the latest is served. Recorded as limitation §5-1 for your decision. |
| 4 | Admin cannot approve their own application | ❌ → ✅ **Fixed** | **Before:** `decideSellerApplication` had no actor-vs-applicant guard, and `POST /api/seller-applications` accepted the `admin` role (`verifyBuyer` includes admin) — an admin could hold an application and approve it themselves. **After:** admins are blocked from applying (`403 ADMIN_CANNOT_APPLY`) and self-decisions are rejected (`403 SELF_APPROVAL_FORBIDDEN`, `actorId` vs application `userId`), matching the roadmap security rule. Tests: `prevents an admin from applying to become a seller`, `prevents an admin from deciding their own application (self-approval)`. |
| 5 | Atomic/concurrency-safe decisions — no conflicting state or unintended role promotion | ❌ → ✅ **Fixed** | **Before:** read-then-write (`findOne` status check, then `updateOne({_id})` with no status predicate) while `MONGO_TRANSACTIONS` defaults to `false` — concurrent approve/reject could both pass the check and overwrite each other; application creation was `findOne`-then-`insertOne` (duplicate pendings possible under race). **After:** decisions transition atomically via `updateOne({_id, status: "pending"})`; a lost race returns `400 APPLICATION_ALREADY_DECIDED` (same contract as the sequential path); a **unique partial index** `seller_application_one_pending_unique` enforces one pending application per applicant at the database layer (E11000 → `409 APPLICATION_PENDING`), reconciling the delivery report §3 claim that previously had no backing index. Tests: `allows only one winner when approve and race a reject concurrently` (exactly `[200, 400]`, consistent final state), `allows only one of two concurrent duplicate applications` (exactly `[201, 409]`, 1 document stored). |
| 6 | Rejected preserves Buyer role; approved promotes exactly once | ✅ **Verified (reject) / Fixed (approve)** | The rejection path never writes to the `user` document (existing `reject without promoting` test; race test asserts role stays `buyer`). Approval now promotes through `updateOne({_id, role: "buyer"})` — the flip happens exactly once, is idempotent, and **never demotes an admin** (new test `never demotes an admin when their application is approved`). Existing tests confirm approve → `seller`, reject → `buyer`. |
| 7 | Authorization, blocked-account and ownership protections | ✅ **Verified + tests added** | All `/api` routes run behind `verifyToken` + `verifyNotBlocked` (role and status reloaded from the database on every request — never trusted from token or client); `/api/admin` (including the seller-application review routes) is additionally behind `verifyAdmin`; applicant `/me` endpoints are scoped to `req.user.id` (ownership); Phase 3 last-active-admin protection unchanged. New test: blocked account receives `403 ACCOUNT_BLOCKED` on create/read/update of seller applications. Existing tests: `401` unauthenticated create, `403` non-admin on admin endpoints. Admin-apply vector closed (check 4). |
| 8 | Missing implementation/tests for absent approved scope | ✅ **Done** | No delivery-report §5 requirement was absent. The genuinely missing items were the roadmap Phase 8 **security** requirements (self-approval) and **atomicity** — both implemented and tested (commits §2). Out-of-scope items (history endpoint, seller profile edit) are recorded in §5 rather than deferred silently. |
| 9 | Rerun Phase 2/3/4 server tests + client tests, lint, type-check, build | ✅ **All green** | See §3. Server 39/39 (was 32/32), client e2e 28/28 (was 27/27), lint/type-check/build clean in both repos. |
| 10 | Reconcile `45c2723` vs `c8180c1` | ✅ **Reconciled** | The actual pre-audit remote tip was **`45c2723`** (`45c2723fbf490090c675cdc6eedf379b39d2afd8`), not `c8180c1`. `45c2723` is the delivery-report commit whose parent is `c8180c1` (the last feature commit) — a linear chain `c8180c1 → 45c2723 → 613d91e`. Local and remote both pointed at `45c2723` before this audit. Ancestry verified with `git merge-base --is-ancestor` (exit 0 for `c8180c1 ⊂ 45c2723`, `45c2723 ⊂ HEAD`, `c8180c1 ⊂ HEAD`), `git branch -r --contains 45c2723` → `origin/feat/phase-4-seller-workspace`, and `git ls-tree origin/… PHASE_4_DELIVERY_REPORT.md` → present. **The delivery report was already in the pushed branch**; the "discrepancy" came from delivery report §2 recording the *feature tip* (`c8180c1`) while the branch tip also included the report commit itself (`45c2723`). |

## 2. Commits added by this audit

| Repo | Commit | Message | Files |
|---|---|---|---|
| `PIXELMART_server` | `613d91e` | `fix(sellers): enforce self-approval guard and atomic application decisions` | `src/controllers/sellers.controller.ts`, `src/config/indexes.ts`, `tests/phase4.integration.test.ts` (+348/−47) |
| `PIXELMART_client` | `6994d5f` | `test(e2e): cover rejected applicant re-application journey` | `tests/e2e/phase4-seller.spec.ts` (+38) |

Both pushed to the existing `feat/phase-4-seller-workspace` branches. No other commits, no artificial commits, no changes outside these branches.

## 3. Test results

### Server (`PIXELMART_server`) — run 2026-12-18

| Suite | Result |
|---|---|
| Phase 2 integration (`phase2.integration.test.ts`) | **9/9 pass** |
| Phase 3 integration (`phase3.integration.test.ts`) | **7/7 pass** |
| Phase 4 integration (`phase4.integration.test.ts`) | **23/23 pass** (16 existing + 7 new) |
| Combined `npm test` | **39/39 pass, 0 fail** (was 32/32 pre-audit) |
| `npm run lint` | 0 errors — 3 pre-existing warnings (unused `eslint-disable` directives in test `declare global` blocks; present before this audit, in all three suites) |
| `npm run type-check` (`tsc --noEmit`) | 0 errors |

### Client (`PIXELMART_client`) — run 2026-12-18

| Gate | Result |
|---|---|
| `npx playwright test` (full e2e, servers auto-started/stopped) | **28/28 pass** (was 27/27; +1 new rejected re-application journey), ~20s |
| `npm run lint` | 0 errors |
| `npm run type-check` | 0 errors |
| `npm run build` (Next.js) | Success — all routes built |

## 4. Final SHAs (verified local = remote after push)

| Repository | Branch | Local SHA | Remote SHA | Match |
|---|---|---|---|---|
| `PIXELMART_server` | `feat/phase-4-seller-workspace` | `613d91e09be7f95f5fe315d6b095dfd47bf24c5d` | `613d91e09be7f95f5fe315d6b095dfd47bf24c5d` | ✅ |
| `PIXELMART_client` | `feat/phase-4-seller-workspace` | `6994d5f3c95fa67cca720b843992c513d364c4b4` | `6994d5f3c95fa67cca720b843992c513d364c4b4` | ✅ |

*Note: this audit report commit follows `613d91e` on the server branch and is therefore the new tip after it is pushed — verify with `git log --oneline -3` (the delivery report `45c2723` and the fix `613d91e` both remain in its history).*

## 5. Remaining limitations

1. **No application-history endpoint** — applicants receive only their latest application (current status). Not required by the approved scope sources; past rejected applications are stored but not listed. Available to add on your approval.
2. **No seller-profile edit surface in Phase 4** — the workspace Store profile is read-only by design; storefront settings belong to the later seller-dashboard milestone (roadmap Phase 8 dashboard items).
3. **Decided applications are immutable** — audit integrity: rejected applicants re-apply (new application) instead of editing the decided record.
4. **`MONGO_TRANSACTIONS` defaults to `false`** — decision atomicity no longer depends on transactions: it is guaranteed by the guarded single-document status transition plus the unique partial pending index. Multi-document transactions remain an optional env setting.
5. **Unique partial index vs legacy data** — a pre-existing database containing duplicate *pending* applications would fail index creation at startup (fail-fast). E2e/test runs use fresh in-memory MongoDB instances; the local `mongod` was not running during this audit, so no legacy data was inspected.
6. **No `main` branch exists in either repository** — only `feat/phase-*` refs exist locally and on origin; "main untouched" holds trivially. No merge or deploy performed.
7. **Dark mode on Phase 4 screens not verified** — the app has no theme toggle; `.dark` is not user-reachable (carried over from delivery report §6, recorded as Not checked).
8. **3 pre-existing lint warnings** (unused `eslint-disable` directives in test files, phase 2/3/4) — 0 errors; left untouched as pre-existing.

## 6. Constraint compliance

- Both repositories kept separate; only the existing `feat/phase-4-seller-workspace` branch was touched in each.
- No `main` modification (none exists), no merge, no deploy, Phase 5 not started.
- No artificial commits: exactly two genuine commits (one fix, one test), both pushed and verified against origin.
