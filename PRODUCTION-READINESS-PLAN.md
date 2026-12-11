# Production Readiness Rebaseline — Strong Think Mastermind

> **Roadmap note (2026-12-10):** This document's former phase-sequencing instructions are superseded by the owner's approved 16-phase roadmap in `WORKBOARD.md`. Retain the security, commerce and acceptance criteria below as release constraints; do not use the old instruction to block already completed Phases 3–5 or to bypass the current phase-by-phase approval gates.

Status: ACTIVE REBASELINE. This document supersedes any assumption that the current static demo or liveness bootstrap is a sellable product.

## Owner requirement

The first two delivery gates must produce a real, testable SaaS foundation and a usable first commerce release. The owner intends to sell the resulting service to customers. A static marketing page, sample-data storefront, mocked checkout, or liveness-only API does not satisfy this requirement.

Phase 3 must not begin until both gates below have passed their acceptance criteria and the owner has accepted the result.

## Re-baselined delivery gates

### Gate 1 — Production platform foundation

Required implementation:
- Select and pin a supported production backend framework, frontend framework/build system, validation library, MongoDB driver/ODM and test tooling. Record reasons and exact versions.
- Implement validated configuration, startup failure on missing production secrets, structured redacted logging, request IDs, safe error handling, security headers, CORS allowlist, request/body limits, timeouts and graceful shutdown.
- Connect to a real MongoDB database through an injectable repository boundary; implement connection lifecycle, indexes, schema validation and real readiness checks.
- Implement real identity: registration, email verification/OTP, login, logout, password reset, session rotation/revocation, secure cookies, CSRF protection where applicable, rate limits, abuse controls and account recovery.
- Implement server-authoritative users, tenants, memberships, roles and owner/platform permissions.
- Resolve store tenants only from a verified hostname/store registry; never trust client-supplied tenant IDs.
- Add audit events, durable job/outbox foundations, secret handling and operational health.
- Add automated unit, integration, security and migration tests. Include isolated test database setup and cleanup.

Acceptance evidence:
- A clean environment can install, configure and start the service using documented steps.
- Real database connection is confirmed by readiness; missing/invalid DB configuration fails safely.
- Authentication lifecycle works end-to-end, including expiry, replay, throttling, revocation and recovery.
- Cross-tenant negative tests prove reads/writes/exports/media/jobs cannot cross tenant boundaries.
- No secrets or personal data leak through logs, errors, URLs or committed files.
- CI runs lint/type/syntax, unit, integration, dependency/security and policy checks.
- Restore of a test backup is demonstrated.

### Gate 2 — Real customer-facing commerce release

Required implementation:
- Replace sample-only theme previews with production theme packages and a server-backed theme catalog/configuration model.
- Implement the first ten agreed theme families with real pages and responsive interactions. Keep theme configuration separate from tenant business data.
- Implement authenticated tenant onboarding, store provisioning, trusted hostname routing and publish/unpublish lifecycle.
- Implement real product/category/variant/media management and inventory with tenant-scoped authorization.
- Implement cart and server-side price/stock calculation; implement Cash on Delivery checkout and persistent order lifecycle.
- Prevent overselling and duplicate orders using atomic stock rules and idempotency.
- Implement customer/order views and tenant dashboard actions.
- Add safe media upload validation and object-storage adapter; do not store large media bytes in MongoDB.
- Implement subscription entitlement enforcement only after the pricing rules are finalized; do not invent an intro price.
- Provide owner/platform admin controls with explicit permissions and immutable audit trail.
- Add observability, backup/restore, retention/export/deletion policy, rate limiting, abuse controls and incident runbooks.

Acceptance evidence:
- A real tenant can register, verify, create a store, configure a theme, publish it and open it on its assigned hostname.
- A real customer can browse, add items to cart and submit a COD order; the order persists and is visible to the correct tenant only.
- Server recalculates all amounts and stock; concurrent checkout and retries do not oversell or duplicate orders.
- All ten themes pass page, accessibility, mobile and regression tests.
- Tenant A cannot access tenant B's users, settings, catalog, media, customers, orders, jobs or exports.
- Backup restore, dependency outage, worker restart, retry exhaustion and audit trails are tested.
- Browser-based E2E tests run against the deployed test environment.

## Later integrations and release work

Google Drive/Sheets copy and synchronization, WhatsApp as an optional separately priced add-on, payment gateway integration, production hosting/domain and launch operations are separate work items. They must use tenant-scoped authorization and explicit owner approval for paid providers. COD remains the initial checkout method unless the owner approves a change.

## Non-negotiable engineering rules

- Mastermind Core is the only authority for tenant identity, access, subscriptions, inventory, orders and business rules. AI is a subordinate assistant and cannot grant access or mutate protected state without validated core authorization.
- MongoDB is the source of truth. Google Sheets is a client-owned reporting copy, never the authoritative order store.
- Never claim an integration, security control, test, deployment or restore is complete without evidence from its target environment.
- No paid hosting, domain, email, database tier, storage or provider is purchased or activated without the owner's explicit approval.
- Do not use production customer data for tests. Use isolated synthetic fixtures and test tenants.
- A successful static check is not a browser test, integration test, penetration test or production certification.

## Current verified baseline (not production-ready)

- Existing web app: static marketing page and sample-data interactive previews.
- Existing API: Node HTTP liveness bootstrap only; no business routes or database integration.
- Existing tests: small Node test suite and static source checks; no browser E2E, real MongoDB integration, tenant isolation or auth tests.
- Existing CI: Node 26 install, syntax, unit tests, foundation policy and static web checks.
- No production host, domain, MongoDB deployment, object storage, email sender, Google OAuth or payment gateway has been provisioned.
- Real browser/device QA has not been evidenced in this repository.

## Current blocker

The repository's former phase sequence placed authentication, real themes, tenant engine and commerce in later phases, which conflicts with the owner's requirement that the first two gates already represent a real sellable platform. This rebaseline moves those production-critical capabilities into Gates 1 and 2. Do not start the former Phase 3 work until Gate 1 and Gate 2 are complete and accepted.
