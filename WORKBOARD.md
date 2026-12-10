# Workboard — Strong Think Mastermind

Last updated: 2026-12-10

Status meanings: DONE = implemented and verified; IN PROGRESS = active work; PENDING = not started; BLOCKED = waiting on an external dependency or owner decision; NOT VERIFIED = not exercised in its target environment.

## Current execution — PHASE 4: EMAIL OTP AUTHENTICATION & SESSION SYSTEM — IN PROGRESS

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
| 4 | Email OTP Authentication & Sessions | IN PROGRESS — owner authorized 2026-12-10 |
| 5 | Tenant Registry & Store Ownership | IMPLEMENTED — acceptance held until Phase 4 gate |
| 6 | Tenant Isolation & RBAC | IMPLEMENTED — acceptance held until Phase 4 gate |
| 7 | Owner Super Admin Security & Control Foundation | PENDING |
| 8 | Audit Log, Background Jobs & Automation Foundation | PENDING |
| 9 | Backup, Data Retention & Deletion | PENDING |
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
- Implemented: MongoDB-backed 6-digit OTP registration, bilingual email templates, Resend and Gmail-compatible SMTP adapters, HMAC OTP/session hashing, single-use verification, 10-minute OTP expiry, 60-second resend cooldown, five failed-attempt lockout, and 30-day browser sessions with secure HttpOnly cookies and logout revocation.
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
- Owner identity is taken from the verified server-side session. A browser-supplied `ownerUserId` is ignored.
- Added transaction-backed Atlas integration coverage for tenant/store/membership/settings/audit creation, owner listing, duplicate/cross-owner visibility checks and membership revocation.
- Tenant provisioning remains disabled with HTTP 503 until the platform's shared base hostname is configured. Wildcard DNS/TLS and public store host routing are not yet deployed.

## PHASE 6 — Tenant Isolation & RBAC — FOUNDATION IMPLEMENTED AND CI-VERIFIED

- Added server-side tenant access service. Access requires a valid session user, an active membership, a non-deleted tenant and an explicit role permission.
- The only enabled first-release tenant role is `owner`; unknown roles and unknown permissions are denied. No staff accounts or extra roles were added.
- Suspended tenants are readable for status display but tenant write permissions are denied.
- Added `tenantScopedFilter` helper that binds a server-resolved ObjectId and rejects client attempts to override `tenantId`.
- Tenant detail API uses the RBAC service; foreign users and revoked memberships receive a non-disclosing 404.
- Tests cover foreign user, revoked membership, unknown role/permission, suspended tenant and tenant-scope override denial.
- Resource-specific catalog/order/media/job isolation must be applied as those APIs are implemented in later phases; this foundation does not claim those future routes already exist.

### Phase 4–6 verification evidence

- GitHub Actions Run #268: https://github.com/strongthink106-web/strong-think-/actions/runs/48487788454
- Verified implementation commit: `fb1fc7c5bfc916c321fcb4782c9a14abbd65695b`.
- Node.js 26 syntax checks passed; **65 tests passed, 0 failed, 0 skipped**; foundation policy checks and marketing/storefront verification passed; npm audit reported **0 vulnerabilities**.
- The real MongoDB Atlas integration test ran using the dedicated `strong_think_mastermind_test` database and verified the tenant provisioning transaction and membership boundaries.
- Phase 4 automated code acceptance, Phase 5 tenant registry acceptance, and Phase 6 current-scope RBAC acceptance are passed.
- Operational blocker: Gmail SMTP has not been configured in a deployment environment and no independent recipient inbox has yet received an OTP. Public registration must remain disabled until this live delivery check passes.
- No production deployment or merge was performed. Main remains untouched; PR #1 remains unmerged.

## Next action

Phase 4–6 code work is complete for the current approved scope. Before enabling registration or tenant provisioning, configure runtime MongoDB/secrets, complete a real Gmail OTP inbox test, and set the platform's shared base hostname plus wildcard DNS/TLS. Do not start Phase 7 until separately authorized.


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

Phase 3 acceptance gate is passed. Do not begin Phase 4 until the owner explicitly authorizes it.


## Phase 4 implementation update — 2026-12-10

- Set the default server-side authentication session lifetime to 30 days to support persistent browser login after OTP verification. The cookie Max-Age is derived from the same server-side expiry; logout still revokes the hashed session token. This is a fixed 30-day session, not an indefinite login or rolling refresh.
- Corrected the production SESSION_SECRET test expectation to match the current minimum-length validation error.
- Added a real MongoDB integration assertion that a newly verified session expires exactly 30 days after issuance.
- CI run #167 exposed the stale test expectation: 46 passed, 1 failed; the failure was an assertion-message mismatch, not a MongoDB/authentication failure. Re-run required on the updated branch head.
- Added a Gmail-compatible SMTP provider using Nodemailer over mandatory TLS (default Gmail endpoint: smtp.gmail.com:465). Credentials are injected only from server environment; SMTP errors are redacted; the transport is lazily initialized and reused.
- Runtime selects exactly one provider (Resend OR SMTP). SMTP requires SMTP_HOST, SMTP_PORT, SMTP_SECURE=true, SMTP_USER, SMTP_APP_PASSWORD, EMAIL_FROM and OTP_PEPPER. No domain/DNS purchase is required for a Gmail sender; the sender address must match the authenticated Gmail account. Use a Google App Password, never the Gmail account password.
- Added mock-transport tests for TLS configuration, bilingual OTP email payload, transport reuse, recipient validation and error redaction; added configuration tests and .env.example documentation.
- Real SMTP delivery is NOT VERIFIED: no Gmail App Password is configured in deployment and no independent customer inbox receipt has been confirmed. Do not call OTP delivery live until that external inbox test passes.
- - Fixed escaped-regex defects found by CI in SMTP email validation and six-digit OTP validation; corrected the persistent-cookie Max-Age assertion.
- Final verified code commit: 7cf4559b5695361296ffe248d974412c5e986422.
- GitHub Actions Run #210 passed: 53 tests passed, 0 failed, 0 skipped; syntax checks, foundation policy checks, and marketing/storefront verification passed. npm audit: 0 vulnerabilities.
- Automated Phase 4 code acceptance is PASSED. Live Gmail delivery remains an operational verification task: no Gmail App Password has been configured and no independent recipient inbox has been checked. This must be completed before customer registration is enabled in production.
