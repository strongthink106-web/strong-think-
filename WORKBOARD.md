# Workboard — Strong Think Mastermind

Last updated: 2026-12-10

Status meanings: DONE = implemented and verified; IN PROGRESS = active work; PENDING = not started; BLOCKED = waiting on an external dependency or owner decision; NOT VERIFIED = not exercised in its target environment.

## Current execution — PHASE 9: BACKUP, DATA RETENTION & DELETION SYSTEM — IN PROGRESS

**Important:** the former Phase 1 foundation and Phase 2 marketing/demo work are not a sellable SaaS release. The owner explicitly requires the first two delivery gates to include real identity, database-backed tenants, production storefronts and real commerce before moving to the next phase. See [PRODUCTION-READINESS-PLAN.md](PRODUCTION-READINESS-PLAN.md). The existing foundation/demo work is retained as a starting point, not accepted as production completion.

| Task | Status | Evidence / notes |
|---|---|---|
| Inspect repository metadata and permissions | DONE | Private repository; default branch main; size 0; admin and push permissions confirmed |
| Confirm repository is empty | DONE | GitHub Contents API reported that the repository was empty |
| Establish architecture baseline | DONE | ARCHITECTURE.md |
| Establish phased workboard | DONE | This file |
| Add Node runtime target and npm workspace | DONE | Node 26 target in .nvmrc, .node-version and package.json |
| Add API liveness bootstrap | DONE | /healthz and deliberately-not-ready /readyz |
| Add automated tests and CI workflow | DONE | 4 tests pass locally; Node 26 GitHub Actions run #10 passed all steps |
| Add operational/security documents | DONE | Database, design, automation, security, deployment, test and API docs added |
| Local syntax and test verification | DONE | npm run check, npm test (4/4), npm run verify:foundation |
| Verify GitHub commit and Node 26 Actions result | DONE | Run #12 completed successfully on commit c52086448289d158becfca7cb3a633606b91da26 |

## Approved 16-phase execution roadmap

| # | Phase | Status |
|---:|---|---|
| 1 | Repository Audit & Baseline Verification | COMPLETED — audit evidence recorded |
| 2 | API Foundation & Request Security | COMPLETED — CI run #76/#77 passed |
| 3 | Database Engine & Data Model | COMPLETED — real Atlas integration acceptance passed (Run #116) |
| 4 | Email OTP Authentication & Sessions | COMPLETED — automated code acceptance passed; live email/production checks pending |
| 5 | Tenant Registry & Store Ownership | COMPLETED — automated hardening and Atlas integration acceptance passed (Run #394); operational hostname/DNS/TLS gates pending |
| 6 | Tenant Isolation & RBAC | EXISTING FOUNDATION IMPLEMENTED — no additional Phase 6 work started in this execution |
| 7 | Owner Super Admin Security & Control Foundation | COMPLETED — code-level CI acceptance passed; live operational gates remain |
| 8 | Audit Log, Background Jobs & Automation Foundation | COMPLETED — 105/105 tests passed; real Atlas integration and cleanup verification passed (Run #667) |

| 9 | Backup, Data Retention & Deletion | IN PROGRESS — retention cases, legal holds, resumable purge and backup-manifest foundation; Atlas acceptance pending |
| 10 | Media Storage & Quota Management | PENDING |
| 11 | Theme Engine & Storefront Foundation | PENDING |
| 12 | Complete Commerce Engine | PENDING |
| 13 | Subscription & Manual Payment Engine | PENDING |
| 14 | Google Integration & Customer Data Sync | PENDING |
| 15 | Customer Dashboard, Owner Panel & UX | PENDING |
| 16 | Complete System QA, Security Audit & Production Readiness | PENDING |

A later phase must not begin until the previous phase's acceptance gate passes and the owner explicitly approves the next phase.

## Newly approved operational email requirement (cross-phase)

The owner requires important platform incidents and system updates (MongoDB/database failures, API/site health failures, integration failures, background-job failures, security events, and recovery notices) to be delivered to the Owner by email. This is distinct from customer OTP/verification email. Phase 4 implements customer identity verification email only; the durable event/audit/job foundation belongs in Phase 8, and Owner Panel notification recipient/category/severity controls belong in Phase 15. Do not claim global alerting exists until event capture, durable delivery/retry, owner recipient configuration, redaction, deduplication, and end-to-end delivery are implemented and tested. The Owner Panel must allow authorized changes to notification recipients and alert categories without source-code edits. Never email secrets, OTPs, credentials, access tokens, or raw sensitive customer records. Classify and deduplicate alerts to prevent notification floods; provide critical alerts promptly and configurable warning/recovery summaries.

### Phase 4 scope and current findings

- Owner explicitly authorized Phase 4 on 2026-12-10. This phase is being tested independently before accepting Phases 5–6.
- Implemented: separate email OTP signup and existing-account login flows (/auth/register, /auth/verify, /auth/login, /auth/login/verify), bilingual email templates, Resend and Gmail-compatible SMTP adapters, HMAC OTP/session hashing, single-use verification, 10-minute OTP expiry, 60-second resend cooldown, five failed-attempt lockout, and 30-day browser sessions with secure HttpOnly cookies and logout revocation. Signup-purpose OTPs cannot authenticate a login, and login OTPs cannot create accounts.
- Implemented durable MongoDB OTP request quotas: 5 per email/hour, 10 per email/day, 40 platform-wide/hour and 250 platform-wide/day. Bucket keys are HMAC-derived; counters are atomic and TTL-cleaned.
- Provider startup configuration requires valid sender identity, independent 32+ character SESSION_SECRET and OTP_PEPPER, exactly one email provider, and TLS-only Gmail SMTP on port 465. SMTP reports success only when the recipient is accepted by the server.
- Automated tests include Atlas integration, provider mocks, concurrent OTP replay, stale-OTP/resend race, wrong-code lockout, expired OTP/session, delivery failure invalidation, concurrent signup quota burst, bilingual templates, route/cookie behavior and configuration fail-closed checks.
- Live SMTP/Gmail delivery remains NOT VERIFIED: no deployment App Password is configured and no independent recipient inbox receipt has been confirmed. Never enable public registration until this live test passes.
- Trusted-proxy-aware IP throttling, deployment-specific CSRF review, account recovery and device/session management remain future hardening items.
- Do not implement Owner Panel (Phase 15) or global incident alert delivery (Phase 8/15) as part of Phase 4.

## Existing static marketing/demo baseline (not production Gate 2 completion)

| Task | Status | Evidence / notes |
|---|---|---|
| Create responsive marketing page structure | DONE | apps/web/index.html |
| Implement premium responsive visual system | DONE | apps/web/styles.css |
| Add mobile navigation and theme preview interactions | DONE | apps/web/app.js |
| Add ten distinct theme concept previews | DONE | Ten category-specific preview compositions; full production themes remain Phase 11 |
| Build interactive sample-data storefront preview for all ten categories | DONE | apps/web/store-preview.html, store-preview.css, store-preview.js; demo cart and checkout only |
| Link each theme card to its interactive preview | DONE | apps/web/app.js adds category-specific preview links |
| Automated storefront preview checks | DONE | GitHub Actions run #51 passed: syntax, 15 automated tests, foundation policy and website verification |
| Checkout fail-safe privacy behavior | DONE | Native dialog + method=dialog prevents default URL submission; static checks reject network/persistent-storage APIs |
| Add platform, how-it-works, pricing and FAQ sections | DONE | Main page sections implemented |
| Add website structure and policy checks | DONE | Website structure tests and Node 26 GitHub Actions run #23 passed |
| Documentation consistency review | DONE | README, TEST-PLAN and SECURITY aligned to current Phase 2 implementation and actual limitations |
| CI website verification step | DONE | Workflow now runs npm run verify:web; GitHub Actions run #51 passed |
| Security scope review | DONE | Current static-demo/API-bootstrap boundary and production launch blockers documented in SECURITY.md |
| Browser/device visual QA | PENDING | Requires real browser review on mobile/desktop; not available in this automated GitHub runner |
| Owner acceptance of main website | PENDING | Await user review before Phase 4 |

## Approved business rules (source: owner's Final System Specification)

- Trial: days 1–7 free.
- Introductory period: days 8–37 for a one-time ৳80 fee.
- Standard: ৳499/month; Premium: ৳800/month.
- Initial payment verification is manual; no automatic recurring deduction.
- Initial checkout method is Cash on Delivery (COD).
- Standard media: 1 GB, 110 images, 10 videos; maximum 2 minutes per video.
- Premium media: 3 GB, 300 images, 40 videos; maximum 2 minutes per video.
- First release: 10 complete themes total.
- Expiry: 7-day grace period, then suspension and 30-day data retention; backup copies expire within the following 30 days.
- These rules supersede older draft values elsewhere in the repository.

## Phase 1 verification evidence

- GitHub Actions run #10: https://github.com/strongthink106-web/strong-think-/actions/runs/48228785853
- Result: success on Node.js 26; install, syntax checks, automated tests and foundation policy checks all passed.
- Verified head commit: 42e6d4e6c27ee6a877d99066e4bffea4584cec26

## Phase 2 verification evidence

- Interactive storefront preview CI run #40: https://github.com/strongthink106-web/strong-think-/actions/runs/48240702146 — Node.js 26; syntax checks, all 13 automated tests and foundation policy checks passed.
- Latest full CI run #51: https://github.com/strongthink106-web/strong-think-/actions/runs/48242045527 — storefront checkout privacy hardening; syntax, all 15 automated tests, foundation policy and website/storefront verification all passed.
- Interactive preview files: apps/web/store-preview.html, apps/web/store-preview.css, apps/web/store-preview.js. All ten category previews are sample-data-only; cart is in-memory and checkout is non-persistent.

- Website code and static checks are in GitHub under apps/web.
- GitHub Actions run #23: https://github.com/strongthink106-web/strong-think-/actions/runs/48229825361 — Node.js 26, install, syntax, automated tests and foundation policy checks passed.
- Browser-based visual QA on actual mobile/desktop viewports has not been performed in this environment. Owner review is still required.

## Rebaseline implementation log

- Added production fail-closed configuration checks for MongoDB URI and session secret.
- Added exact-origin CORS allowlist behavior and rejected unapproved origins.
- Added security headers, request size guard, request/header timeouts and bounded graceful shutdown.
- Added structured log redaction for sensitive-key fields.
- Made readiness dependency-driven; the production server intentionally remains not-ready because no real MongoDB adapter is wired yet.
- Expanded API tests for production configuration, CORS allowlist, readiness and security headers.
- GitHub Actions Run #59 passed syntax checks, automated tests, foundation policy checks and static web verification.
- This remains partial API hardening only. Gate 1 is NOT complete: MongoDB integration, real authentication/OTP/session lifecycle, tenant authorization, durable rate limiting, audit trail, backup/restore and negative security tests remain open.

## PHASE 2 — API Foundation & Request Security verification

- Hardened request-body handling: validates declared Content-Length, counts streamed bytes, and enforces the configured maximum for chunked bodies as well as ordinary requests.
- Oversized or malformed requests are rejected safely; rejected requests close their connection after the response.
- Applied body-size enforcement before OPTIONS preflight handling.
- Added explicit HTTP method allowlist, 405 response and Allow header.
- Preserved exact-origin CORS behavior, security headers, request IDs, bounded request/header timeouts, structured redacted logging, readiness behavior and graceful shutdown configuration.
- Readiness failures return a generic 503 response and log a warning without exposing dependency exception details.
- Added tests for declared oversized bodies, chunked oversized bodies, OPTIONS body limits, unsupported methods, CORS, readiness failure, logger redaction and depth/array bounds.
- GitHub Actions Run #76 (push) and Run #77 (pull_request) passed on commit b88a73d61aec34fb90f5fc1ad6fac3b28bc9e817.
- Node.js 26.13.1; syntax checks passed; all 29 automated tests passed; foundation policy checks passed; marketing/storefront verification passed.
- No real MongoDB connection, auth/session, tenant isolation or production database readiness was added in this phase; those remain later-phase work.


- Resend integration implementation: provider adapter uses the Resend HTTPS API with bearer authentication, a 10-second request timeout, bilingual template rendering, and generic provider errors that do not expose response bodies. Runtime wiring activates customer OTP auth only after MongoDB schema readiness and only when `RESEND_API_KEY`, `EMAIL_FROM`, `OTP_PEPPER`, and the existing `SESSION_SECRET` are configured.
- Required deployment secrets/configuration: `RESEND_API_KEY` (secret), `OTP_PEPPER` (secret, at least 32 characters), `SESSION_SECRET` (secret, at least 32 characters), and `EMAIL_FROM` (verified sender address). Missing provider configuration leaves OTP endpoints safely unavailable (503); it does not silently pretend to send.
- Automated Resend adapter tests use a mocked fetch; they verify request shape, Bangla template, malformed OTP rejection, and provider-error redaction. This is not a live Resend delivery test. Real delivery remains NOT VERIFIED until the owner adds Resend credentials and verifies a sending domain.

## PHASE 5 — Tenant Registry & Store Ownership — IMPLEMENTED AND CI-VERIFIED

- Added validated `PLATFORM_BASE_DOMAIN` configuration. Customer store hostnames are derived server-side as `{slug}.{PLATFORM_BASE_DOMAIN}`; customers do not submit their own host or owner ID.
- Added tenant provisioning service with strict store-name, slug, reserved-slug and category validation.
- Tenant creation writes the tenant, owner membership, primary store, default store settings and `tenant.created` audit record in one MongoDB transaction.
- Added authenticated API routes: `GET /tenants`, `POST /tenants`, and `GET /tenants/:tenantId`.
- Added `resolveActiveStoreByHostname`: exact canonical host lookup against the server-owned registry; only active stores under the configured platform base domain with active tenants resolve. Unknown, malformed, port-suffixed and foreign-suffix hostnames return no store. The helper does not trust or read `X-Forwarded-Host`.
- Owner identity is taken from the verified server-side session. A browser-supplied `ownerUserId` is ignored.
- Added transaction-backed Atlas integration coverage for tenant/store/membership/settings/audit creation, owner listing, duplicate/cross-owner visibility checks and membership revocation.
- Added automated concurrency coverage: eight simultaneous attempts to claim one slug must yield exactly one tenant and seven safe HTTP-409 domain failures.
- Added real-transaction failure injection at `store_settings` and `audit_logs`; tests assert tenant, membership, store, settings and audit writes all roll back.
- Added HTTP negative tests proving tenant creation rejects missing/untrusted browser Origin before session lookup or provisioning.
- Tenant provisioning remains disabled with HTTP 503 until the platform's shared base hostname is configured. Wildcard DNS/TLS and public store host routing are not yet deployed.

## PHASE 6 — Tenant Isolation & RBAC — IMPLEMENTED AND CI-VERIFIED

- Existing RBAC foundation retained and hardened rather than rewritten.
- Access contexts are minted by the tenant access service and tracked privately; a plain object with a tenantId cannot forge authorization.
- Explicit tenant permissions remain separate from platform-owner permissions. Unknown roles and permissions fail closed.
- Suspended tenants retain tenant-status read and customer data export during the approved retention window; commerce/configuration operations are denied.
- Added a scoped collection adapter for tenant-owned reads, counts, inserts, updates and deletes. It binds the server-authorized tenant ObjectId to every filter and insert.
- The adapter rejects nested client tenantId predicates, tenantId inserts/updates/renames, replacement writes, forged contexts and access to platform/security collections. Aggregations receive a server-injected leading tenant match; cross-collection escape and write stages are blocked.
- RBAC permissions are bound to resource-specific collection allowlists; read-only permissions cannot mutate, and order permission cannot be used to access product collections.
- Denied cross-tenant membership, role/permission and suspended-tenant access attempts create a `tenant.access.denied` audit event with actor, tenant, permission, reason and timestamp. Audit-store failure does not turn a denied request into an allowed request; centralized audit durability/alerting is Phase 8.
- Added unit tests for CRUD scoping, read-only enforcement, collection-level RBAC and platform-owner boundary. Added real Atlas cross-tenant CRUD test with same-SKU records in separate tenants.
- Product/order/customer/media HTTP resource endpoints do not exist yet. Every future resource API must authorize the relevant permission and use this adapter or an equivalently reviewed scoped repository.
- Platform Owner Super Admin authentication and operations remain Phase 7, outside tenant RBAC.

### Phase 6 acceptance evidence

- GitHub Actions Run #462: https://github.com/strongthink106-web/strong-think-/actions/runs/48521187755
- Final result: **86 tests passed, 0 failed, 0 skipped** on Node.js 26.13.1.
- The real MongoDB Atlas integration tests executed (not skipped) against the dedicated `strong_think_mastermind_test` database.
- Verified cross-tenant product, order and customer isolation; tenant-scoped aggregation; scoped update/delete; role/permission denial; prototype-key hardening; and a persisted `tenant.access.denied` audit event.
- Syntax checks, foundation policy checks and marketing/storefront verification passed. `npm audit` reported **0 vulnerabilities**.
- Manual browser/production checks remain deferred. Resource HTTP APIs, public storefront routing, Owner Super Admin and production deployment remain later phases. No production deployment or merge was performed.

### Phase 4–6 verification evidence

- Earlier baseline: GitHub Actions Run #268: https://github.com/strongthink106-web/strong-think-/actions/runs/48487788454 — 65 tests passed at that point.
- Latest Phase 5 hardening verification: GitHub Actions Run #394: https://github.com/strongthink106-web/strong-think-/actions/runs/48514211956 — **76 tests passed, 0 failed, 0 skipped** on Node.js 26; syntax checks, foundation policy and storefront verification passed; `npm audit` reported **0 vulnerabilities**.
- The latest run executed the real MongoDB Atlas integration test against the dedicated `strong_think_mastermind_test` database (not skipped). It verified active hostname lookup, eight-way concurrent slug contention, and real transaction rollback after store-settings and audit-write failures.
- Phase 4 automated code acceptance and Phase 5 automated registry acceptance passed. Phase 6 remains the previously implemented RBAC foundation; this Phase 5 execution did not start new Phase 6 work.
- Operational blockers remain: Gmail SMTP has not been configured in deployment, no independent recipient inbox has received OTP, and public wildcard DNS/TLS/host routing is not deployed. Public registration and public storefront routing must remain disabled until their respective gates pass.
- No production deployment or merge was performed. Main remains untouched; PR #1 remains open, draft and unmerged.

## Next action

Phase 5 automated code work is complete for the current authorized scope. Manual operational checks (live Gmail OTP, deployment secrets, production HTTPS/session behavior, trusted proxy, platform base hostname, wildcard DNS/TLS and public host routing) are deferred to the owner. Tenant provisioning remains fail-closed until `PLATFORM_BASE_DOMAIN` is configured. Phase 6 is now authorized and under active implementation in the current work cycle. Phase 7 code implementation and CI acceptance are complete; production MFA setup/recovery/browser checks remain pending. Phase 8 was explicitly authorized on 2026-12-10 and is now in progress.


## PHASE 3 — Database Engine & Data Model — COMPLETED

| Task | Status | Evidence / notes |
|---|---|---|
| Add official MongoDB Node.js driver | DONE | MongoDB Node.js driver 7.10.x; CI install succeeds; npm audit reports 0 vulnerabilities |
| Build reusable MongoDB client lifecycle | DONE | Reusable client, bounded pool/timeouts, connect/ping, readiness ping, close lifecycle; verified against real Atlas |
| Require explicit production database name | DONE | `MONGODB_DB_NAME` required in production; development default is `strong_think_mastermind_dev` |
| Define database collections and BSON validators | DONE | 22 collections defined and created/verified in isolated test database `strong_think_mastermind_test`; validator rejects invalid documents |
| Define tenant-scoped and unique indexes | DONE | Every declared index verified; duplicate unique keys rejected; same product key permitted across different tenant IDs |
| Idempotent schema initialization | DONE | Second schema initialization created 0 collections and 0 indexes |
| Connect API readiness to MongoDB | DONE | API injects MongoDB readiness; readiness requires successful ping and schema initialization; unavailable DB state returns not-ready |
| Verify DB-unavailable readiness behavior | DONE | Real integration test confirms readiness is unavailable without URI and after closing a successfully connected MongoDB client; API readiness tests verify 503 on unavailable/failed dependency checks |
| Real MongoDB Atlas integration test | DONE | GitHub Actions Run #123 executed real test using repository Actions secret `MONGODB_TEST_URI`; 31 passed, 0 failed, 0 skipped |
| Static/unit, policy and storefront verification | DONE | Run #123: syntax checks, foundation policy checks and marketing/storefront verification all passed; npm audit 0 vulnerabilities |

### Phase 3 acceptance evidence

- GitHub Actions Run #123: https://github.com/strongthink106-web/strong-think-/actions/runs/48456198933
- Verified branch: `production-foundation-audit`
- Verified commit: `9b5a051b36ef8cdd81b6f47fe600a5c1628d0e3b`
- Real MongoDB integration test ran against the dedicated database `strong_think_mastermind_test`; it was not skipped.
- Verified 22 declared collections, all declared indexes, schema validation rejection, unique constraint rejection, tenant-scoped uniqueness, idempotent initialization, successful ping readiness and unavailable readiness after client shutdown.
- Test cleanup drops only collections in `strong_think_mastermind_test`. Existing databases including `fashion_house_mastermind` were not used or modified.
- Production runtime environment variables `MONGODB_URI` and `MONGODB_DB_NAME` remain deployment configuration; no production deployment or live customer database was changed.
- Main branch remains untouched; PR #1 remains unmerged.

Phase 3 acceptance gate is passed. The owner authorized Phase 4 on 2026-12-10; Phase 4 implementation and testing are recorded below.


## Phase 4 implementation and full-test record — 2026-12-10

- Signup: a new email address receives a 6-digit OTP; successful verification creates an active user and browser session. Existing accounts receive a generic response on the signup route but no duplicate signup email.
- Login: an existing active account can request a separate login-purpose OTP. Unknown/inactive account addresses receive the same generic response without an email, reducing account enumeration. Login OTP verification never creates a user.
- OTP protections: HMAC-bound to normalized email and purpose, 10-minute expiry, 60-second resend cooldown, five-attempt lockout, single-use atomic consumption, stale-code/resend race protection and generic failure responses.
- Durable request quotas: 5 requests per email/hour, 10 per email/day, 40 platform-wide/hour and 250 platform-wide/day. MongoDB counters use HMAC-derived bucket IDs, atomic increments and TTL cleanup. Concurrent signup burst test verifies the platform hourly ceiling.
- Session protections: 256-bit random bearer token, HMAC hash at rest, fixed 30-day server-side expiry, Secure + HttpOnly + SameSite=Lax + Path=/ __Host- cookie, /auth/me persistence, logout revocation and idempotent revocation. No indefinite or rolling session.
- Provider configuration: exactly one provider (Resend OR SMTP); sender identity validated; independent 32+ character SESSION_SECRET and OTP_PEPPER; Gmail uses TLS port 465 and normalized App Password spacing. SMTP fails closed unless the recipient is confirmed in the accepted list; provider errors and secrets are redacted.
- Test coverage: real Atlas schema/index integration; OTP generation/hash/purpose binding; wrong, expired, replayed and concurrent OTP verification; stale OTP vs resend race; signup vs login purpose isolation; existing/unknown account behavior; email and platform hourly/daily quotas including a 20-request concurrency burst; failed mail invalidation; 30-day session expiry; logout/revocation; secure cookie routes; malformed cookie; bilingual templates; Resend/SMTP adapter mocks; sender/secrets/provider configuration.
- CI test workflow is serialized because the Atlas integration test uses the dedicated destructive test database strong_think_mastermind_test. No other database is used by this integration test.
- Live Gmail delivery remains NOT VERIFIED: no App Password is configured in a deployment environment and no independent recipient inbox has received an OTP. Do not enable public registration until this live inbox test passes.
- Trusted-proxy-aware IP rate limiting is intentionally not enabled until the actual hosting proxy chain is known; trusting arbitrary forwarded headers would let clients spoof their IP. Configure the trusted proxy boundary and verify real client-IP extraction during deployment hardening.
- Cookie-authenticated mutation routes enforce exact Origin checks; SameSite=Lax is also set. Re-check the final deployed HTTPS origin and browser behavior before public launch.
- Account recovery and device/session management UI are not part of this backend OTP gate; they belong in the later customer dashboard UX scope.
- Signup and login now have separate per-email and platform-wide hourly/daily quotas so anonymous signup traffic cannot consume the login allowance for existing customers.
- No merge or production deployment performed. Main remains untouched; PR #1 remains unmerged.

## Phase 4 acceptance status

**Automated code acceptance: PASSED** on GitHub Actions Run #390 (2026-12-10), commit `7a64dc4d89bca60f5ec7ee589bce65c35cc20d61`: Node.js 26 syntax checks passed; all **75 tests passed, 0 failed, 0 skipped**; real MongoDB Atlas integration test ran (not skipped); foundation policy checks and marketing/storefront verification passed; npm audit reported **0 vulnerabilities**.

The run caught a test-fixture clock collision after signup/login quota isolation was added; the fixture was moved to an isolated UTC day and the full suite passed afterward. The new integration assertion confirms exhausting signup's global quota does not block an existing account's login OTP.

This is a code-level automated acceptance result, not a production security certification. Manual/operational gates still required: configure deployment secrets and real Gmail SMTP, verify an OTP arrives in an independent inbox, validate production HTTPS cookie behavior and trusted-proxy/IP handling, and perform the final deployment-specific CSRF review. Keep public registration disabled until the live inbox test passes.


## Phase 7 implementation record — Owner Super Admin security foundation

**Status: IMPLEMENTED — automated code acceptance passed.** This phase builds only the security and authorization foundation. It does not create Owner Panel business operations or customer-facing UI.

### Implemented in code

- Explicit server-side `OWNER_EMAILS` bootstrap allowlist restricted to one verified platform-owner account; customer tenant roles and browser-supplied identity/role fields never grant platform-owner status.
- Owner MFA encryption key is a separate, canonical Base64-encoded 32-byte `OWNER_MFA_ENCRYPTION_KEY`; it is required with an owner allowlist and must be independent from `SESSION_SECRET` and `OTP_PEPPER`.
- RFC 6238 TOTP using 20-byte random Base32 secrets, SHA-1/6-digit/30-second codes, ±1 time-step tolerance, AES-256-GCM encryption at rest, and a 10-minute pending-enrollment expiry with a MongoDB partial TTL index that removes stale pending MFA records.
- TOTP replay protection through an atomic `lastUsedStep` update; an already-used code cannot enroll or issue another owner session.
- Owner session is separate from customer session: random 256-bit token, HMAC hash at rest, separate `owner_sessions` collection, separate `__Host-stm_owner_session` cookie, Secure/HttpOnly/SameSite=Strict/Path=/, fixed 8-hour expiry, server-side revocation.
- Owner authentication requires both a verified active customer identity session and a successful TOTP factor; owner allowlist and active user are rechecked for every owner session lookup.
- Owner MFA and session state changes are transactionally coupled to audit records; owner MFA attempts are bounded to five per 15-minute user window using MongoDB atomic counters.
- Owner API mutations require exact allowlisted Origin; owner logout revokes the independent owner session without depending on the customer session.
- Owner routes fail closed with 503 when owner security is not configured; no fallback to tenant membership or customer role exists.

### New owner API foundation

- `GET /owner/mfa/status` — allowlisted owner account status, using normal verified account session.
- `POST /owner/mfa/enroll` — create a one-time pending TOTP enrollment; secret/otpauth URI returned once.
- `POST /owner/mfa/confirm` — confirm enrollment with TOTP.
- `POST /owner/session` — exchange a verified account session plus TOTP for the separate owner session.
- `GET /owner/me` — validate the owner session.
- `POST /owner/logout` — revoke the owner session.

### New database records

- `owner_mfa`: unique user binding, encrypted secret, pending/enabled state, TOTP replay counter and timestamps.
- `owner_sessions`: unique hashed token, user binding, expiry and revocation timestamp; TTL index.
- Existing `auth_rate_limits` stores bounded owner MFA attempt counters without storing email addresses in the bucket identifier.

### Deployment configuration still required

- Set `OWNER_EMAILS` to the exact verified owner account email(s) in the hosting secret/configuration environment.
- Generate and set an independent 32-byte Base64 `OWNER_MFA_ENCRYPTION_KEY`; never send it in chat or commit it.
- Keep the existing independent `SESSION_SECRET` configured.
- No owner allowlist or MFA secret has been configured in production. Owner routes are therefore not active in a live deployment.
- Owner panel UI, owner business operations, 2FA recovery procedure, independent browser verification and deployment-level security review remain pending. Do not describe this foundation as a complete Owner Panel or production-ready Owner authentication.

### Phase 7 acceptance evidence

- GitHub Actions Run #540: https://github.com/strongthink106-web/strong-think-/actions/runs/48536932442
- Result: **98 tests passed, 0 failed, 0 skipped**; workflow conclusion: success.
- Real MongoDB Atlas tests executed (not skipped), including owner MFA enrollment, encrypted secret persistence, TOTP replay prevention, separate owner session issuance/expiry/revocation, MFA attempt throttling, and transactional audit records.
- RFC 6238 TOTP vector passed; generated Base32 secrets were checked against an independent standard decoder/authenticator implementation.
- Owner HTTP tests passed for exact Origin enforcement, separate Secure/HttpOnly/SameSite=Strict owner cookie, independent logout, fail-closed configuration and rejection of customer-session substitution.
- Syntax checks, foundation policy checks and marketing/storefront verification passed. `npm audit` reported **0 vulnerabilities**.
- This is backend code-level acceptance, not production readiness or a security certification.

### Remaining manual / operational gates

- No production `OWNER_EMAILS` or `OWNER_MFA_ENCRYPTION_KEY` has been configured. Owner routes remain disabled in live hosting until the single verified platform-owner email and independent 32-byte Base64 encryption key are added to hosting secrets.
- Live email delivery, real authenticator enrollment on the owner device, production HTTPS cookie behavior, trusted proxy, browser E2E, independent security review and an MFA recovery procedure remain unverified or pending.
- Owner Panel UI and business operations (tenant/payment/subscription/emergency controls) remain later scope; Phase 7 implemented only the security boundary and API foundation.
- Main branch remains untouched, PR #1 remains draft/unmerged, and no production deployment occurred.

Phase 8 is explicitly authorized by the owner on 2026-12-10. Work remains confined to `production-foundation-audit`; no merge or production deployment is authorized.


## PHASE 8 — Audit Log, Background Jobs & Automation Foundation — IMPLEMENTATION RECORD

**Status: COMPLETED — code-level acceptance passed in CI Run #663.**

- CI Run #650 initially caught an incorrectly escaped sensitive-value regular expression before tests ran; it was corrected in commit `0bf09162a699bbf878b43dd7a45e01f119f4f8a9`. The final acceptance run below uses the corrected code and the test-fixture cleanup correction.

### Central audit and outbox
- Central audit service validates actor type, action names, ObjectId references, request identifiers, reason codes and metadata field counts.
- Audit metadata and outbox payloads accept bounded scalar machine-safe values only; PII-like keys, email/phone/URL/token-like values, long digit-only strings, nested objects and unbounded values are rejected.
- Audit service exposes insert-only writes and no update/delete method. This is application-level append-only behavior; MongoDB administrators can still alter records unless separate database-level controls are configured.
- Outbox records have unique event IDs, tenant-scoped deduplication keys, bounded retry ceilings, scheduling timestamps, persistent state, and atomic lease claim/acknowledgement.
- Outbox handler delivery is **at-least-once**, not exactly-once. External handlers must be idempotent.
- Retry scheduling and dead-letter transitions are transactionally coupled with audit records. Expired final-attempt leases are reaped in bounded batches and audited.

### Transactional business/security events
- Tenant provisioning writes its audit record and `tenant.created` outbox event in the same transaction as tenant/store/membership/settings creation.
- Owner MFA enrollment, MFA enablement, Owner session issue and revocation write central audit and outbox records in the same transaction as the relevant security state change.
- Background-job retry, dead-letter, expired-final-lease and successful-completion transitions write audit records; retry/dead-letter/success transitions also write corresponding outbox events in the same transaction as the job state change.

### Durable background jobs
- MongoDB queue requires tenant-aware idempotency keys and bounded machine-safe payloads; it supports scheduled execution, atomic claims, worker-specific lease tokens, lease renewal, stale-lease recovery, bounded exponential retry and terminal dead-letter state.
- Every successful completion and retry/dead-letter transition is transactionally audited; retry/dead-letter/success transitions emit outbox events.
- Worker registry is explicit and allowlisted. Unknown job types are terminally rejected; arbitrary browser-supplied code is never executed.
- Multiple worker processes coordinate using MongoDB atomic claims and per-claim lease tokens.
- Lease-exhausted jobs are moved to dead-letter state with audit and outbox records in one transaction. Cleanup is bounded per poll to avoid starving runnable work.

### Database and operational boundaries
- Outbox and job claim/deduplication/lease indexes are installed by the existing idempotent schema initializer. Only the two explicitly recognized legacy global idempotency indexes are migrated; unexpected schema/index drift fails closed.
- No production worker process is enabled by this phase. Notification handlers, owner alert preferences, dashboards and operator controls remain later-phase scope.
- No external email, WhatsApp, SMS, payment, or other side-effect handler is registered or claimed as operational.
- Delivery remains at-least-once; handlers must implement idempotency and honor abort signals. Worker process supervision, metrics/alerting, retention policy and operator dead-letter replay controls remain production operations work.

### Phase 8 tests and acceptance

- **Final acceptance: GitHub Actions Run #663** — https://github.com/strongthink106-web/strong-think-/actions/runs/48553435087
- Result: **105 passed, 0 failed, 0 skipped**; workflow conclusion: success.
- Real MongoDB Atlas Phase 8 integration test passed in **45.4 seconds**. It covered audit persistence, safe metadata rejection, tenant-scoped outbox deduplication, event delivery/retry, expired outbox lease dead-lettering, concurrent job claims, tenant-scoped idempotency, stale lease rejection/reclaim, retry/dead-letter, successful job completion audit/outbox events and expired final-attempt job lease recovery.
- Earlier Phase 7 and tenant-isolation Atlas integration tests also passed in the same complete suite.
- CI dependency audit gate: **0 vulnerabilities**. Syntax checks, required Atlas test configuration, foundation policy checks and marketing/storefront verification all passed.
- Post-run read-only Atlas verification confirmed the expected background-job, outbox and audit indexes exist. Test-only Phase 8 job/outbox/audit fixture markers were absent after cleanup.
- The workflow targets only the dedicated `strong_think_mastermind_test` database. The protected `fashion_house_mastermind` database was not used by the integration test configuration.
- This is code-level and dedicated-test-database acceptance, not production readiness, a live side-effect delivery test, or a security certification.

### Remaining operational gates (not Phase 8 code acceptance)
- Production worker deployment, monitoring/alerting, external notification handlers and delivery verification.
- Live email and authenticator/HTTPS checks from prior phases.
- Database-level audit immutability/retention policy and independent operational security review.
- Main branch remains untouched; PR #1 remains draft/unmerged; no production deployment occurred.

Phase 8 is explicitly authorized by the owner on 2026-12-10. Work remains confined to `production-foundation-audit`; no merge or production deployment is authorized.


## Phase 9 — Backup, Data Retention & Deletion — IN PROGRESS

- Owner explicitly authorized Phase 9 on 2026-12-10. Work remains confined to `production-foundation-audit`; no merge or production deployment is authorized.
- Added `PHASE9-DESIGN.md` with the approved lifecycle invariants: expiry, 7-day grace, 30-day tenant retention, then an additional 30-day backup retention period; active tenants and legal holds are protected.
- Added `retention_cases` and `backup_manifests` collections with validators and unique/query indexes.
- Added a server-only retention service for grace-gated suspension, idempotent lifecycle cases, legal holds, renewal cancellation and bounded/resumable tenant-data purge.
- The explicit purge allowlist includes tenant-scoped `orders`, `products`, `categories`, `inventory`, `customers`, `subscriptions`, integrations, sync jobs, store/theme configuration, memberships, media metadata, outbox events, non-retention background jobs and non-retention audit records. It preserves user accounts, shared themes, the tenant tombstone, retention evidence and only explicitly flagged/sanitized legal-accounting payment records. Media metadata is removed only after every original/derived object key is confirmed deleted by the injected adapter; without that adapter, purge fails closed.
- Added Atlas backup-manifest tracking for provider confirmation, SHA-256 metadata, isolated restore-verification records and expiry eligibility. This does not configure Atlas backups, invoke provider APIs, delete provider snapshots or prove an actual restore.
- Added `apps/api/test/phase9-atlas-acceptance.test.mjs`, which uses a fresh uniquely named Atlas database and exercises real transactional lifecycle creation, grace/retention boundaries, legal holds, renewal cancellation, bounded purge, media deletion acknowledgement, payment-record sanitization, cross-tenant preservation, restore-tombstone reconciliation and backup-manifest lifecycle. CI execution is pending; this test is not yet counted as passed.
- Additional Phase 9 hardening after the first full CI failure: duplicate purge now detects a tenant restored to an active state and refuses to treat it as already deleted; released external Legal Hold markers are reconciled against the authoritative MongoDB release timestamp; R2 Legal Hold writes/releases use atomic `If-None-Match` / `If-Match` ETag conditions and validate the persisted marker identity/state before transition.
- Added deterministic concurrency coverage for Legal Hold placement racing with release, stale marker replay rejection, signed conditional-header verification and HTTP 412 conflict handling. Scheduler helpers remain callable for orchestration/tests but are non-enumerable so they cannot be mistaken for registered worker job types.
- Audit metadata no longer stores opaque lifecycle identifiers that can resemble sensitive numeric values; lifecycle identity remains in the tenant-scoped retention case and idempotency key. CI concurrency is normalized by source branch so duplicate push/PR runs do not compete for the Atlas integration environment.
- Latest code-level acceptance run is pending. Do not mark any of these tests passed until the final workflow run completes with all steps successful.
- Fixed a missing `ObjectId` import in `apps/api/src/backup/service.js`; added the Atlas acceptance test to the syntax gate. Hardened `mongodump`/`mongorestore` to read the MongoDB URI from a temporary mode-0600 config file rather than process arguments, with cleanup on failure and tests for argv redaction/file permissions. Added `RETENTION_PURGE_ENABLED=false` as the default. Corrected the backup-copy retention deadline to the full 30 days after the 30-day tenant retention period (60 days after suspension), and aligned the Atlas fixtures and retention-sweep expectations. The latest completed CI run #1216 on the prior head had 130/133 tests passing and 3 failures; all three reported issues have been corrected on this branch, but a post-fix CI run is still required. The production server no longer wires the custom logical-archive CI/test provider as a production backup authority; production backup readiness remains fail-closed until the approved Atlas-managed backup policy and isolated restore target are configured and verified. R2 is limited to tombstone storage here and cannot authorize tenant deletion by itself. Production Atlas backup configuration, real provider restore drill, tenant-partitioned backup/legal-hold isolation, RPO/RTO approval, subscription-engine integration (Phase 13), and production purge enablement remain blocked/manual gates. Phase 10 has not started.
