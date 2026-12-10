# Security Baseline

Status: Production rebaseline in progress. MongoDB Atlas integration, email-OTP/session code and the initial tenant/RBAC foundation are implemented and CI-tested. The platform is NOT production-ready or certified: live email delivery, trusted-proxy controls, public hostname routing, complete resource isolation, browser E2E, operational recovery and independent security review remain outstanding.

## Current scope and important limits

- The API now has MongoDB readiness, email OTP registration, hashed server-side sessions and initial tenant registry/RBAC routes. It does not yet have the full customer dashboard, commerce, subscription, owner panel or production operations.
- The marketing site and ten storefront previews are static client-side demos. They do not call the API, persist customer data, submit orders or collect payments.
- Demo checkout fields are handled only by the browser form simulation and are not sent to a server. Do not enter real personal/customer data in the demo.
- There is no production domain, hosting environment, database, object storage, OAuth integration or payment gateway configured.
- Security controls listed as planned below must not be represented as already implemented.

## Secret handling

- Commit only .env.example with blank placeholders.
- Keep .env, access/refresh tokens, API keys, passwords, signing keys and database URIs out of Git.
- Store production secrets only in the hosting provider's secret manager.
- Rotate exposed credentials immediately; deleting a secret from the latest commit does not remove it from Git history.
- Never print secrets in logs, error responses or client-side bundles.
- Keep GitHub Actions permissions least-privileged; current CI requests contents: read only.

## Identity and sessions (Phase 4 implemented; live email operation pending)

- Customer authentication is email OTP only; no Gmail password or customer account password is collected. Signup and existing-account login use separate OTP purposes; unknown and existing addresses receive generic accepted responses to reduce account enumeration.
- OTPs and session tokens are HMAC-hashed at rest with separate secrets; OTP expires after 10 minutes, allows five verification attempts, has a 60-second resend cooldown and is single-use.
- MongoDB-backed atomic OTP quotas: 5 requests per email/hour, 10 per email/day, 40 platform-wide/hour and 250 platform-wide/day. Rate-limit bucket identifiers are HMAC-derived and expire by TTL. This is not an IP-based rate limiter; trusted-proxy-aware IP controls remain a hardening item.
- Session tokens contain 256 bits of random entropy, are HMAC-hashed at rest, expire after 30 days, and can be revoked on logout. Browser cookies are Secure, HttpOnly, SameSite=Lax, Path=/ and use the __Host- prefix.
- CORS rejects unapproved Origin headers; SameSite=Lax is the current CSRF mitigation. A complete deployment-specific CSRF review remains required before production.
- Session/device management, account recovery and abuse monitoring UI remain future work.

## Tenant authorization (Phases 5–6 foundation implemented; broader resource enforcement remains)

- Resolve public storefronts only through a server-controlled canonical-host registry. The tenant service now has an active-host lookup helper that requires both the store and tenant to be active; it rejects malformed or non-platform hostnames. This helper is not yet wired into public storefront HTTP routing.
- Do not trust `X-Forwarded-Host` or other forwarded headers unless the actual hosting proxy boundary is explicitly configured and verified.
- Verify user membership and role for every protected request.
- Never trust a tenant ID supplied in URL, body, query, header or local storage as authorization.
- Scope database queries, object paths, cache keys, job payloads and provider mappings to the authorized tenant.
- Platform owner actions require explicit platform permissions and immutable audit records.
- Add negative tests proving tenant A cannot read, change, delete, export or infer tenant B data.

## Input, output and files

- Validate request bodies and query parameters against explicit schemas.
- Recalculate prices, charges and inventory on the server.
- Use safe output encoding and a restrictive content security policy appropriate to each application surface.
- Validate uploads by size, allowed MIME type and file signature; generate object keys server-side.
- Never execute customer-provided HTML or JavaScript in the theme editor.
- Treat product names, descriptions, customer details, theme configuration and imported spreadsheet content as untrusted input.
- Do not interpolate untrusted values into innerHTML, CSS, URLs, script contexts or log formats.

## Static website and demo safeguards

- Keep the preview catalog as fixed sample data; query-string theme selection must resolve only to known theme keys.
- Do not connect the demo checkout to a live order, email, messaging or payment endpoint.
- If demo behavior changes, test that entered name, phone and address values are neither transmitted nor persisted.
- Review all external assets/providers and apply an appropriate Content Security Policy at the hosting edge when deployment is configured.
- Recheck accessibility and keyboard/focus behavior for dialogs, cart and checkout overlays in a real browser.

## Data protection and operations (future)

- Encrypt network traffic; restrict database network access and use least-privilege database users.
- Encrypt integration tokens at rest and request only necessary OAuth scopes.
- Maintain security audit logs without secrets or unnecessary personal data.
- Define backups, retention, deletion and export policies; test restores.
- Monitor dependencies and apply security updates through reviewed changes.
- Add abuse monitoring, alerting, incident response and credential rotation procedures.

## Controls implemented in the current rebaseline branch

- .env is ignored by Git while .env.example is allowed.
- Production configuration fails closed when MongoDB URI or a 32+ character session secret is missing; any enabled email provider also requires independent SESSION_SECRET and OTP_PEPPER secrets.
- Production CORS origins must be explicit HTTPS origins; unapproved origins are not reflected.
- Bootstrap responses include anti-sniffing, framing, referrer, permissions and cross-origin resource headers.
- Email OTP and 30-day server-side sessions use hashed credentials and secure cookie attributes.
- OTP quotas are enforced atomically in MongoDB with email and platform hourly/daily ceilings.
- Resend and Gmail-compatible SMTP adapters redact provider failures; SMTP fails closed unless the recipient appears in the provider's accepted list.
- Tenant provisioning, owner membership, primary store, default settings and creation audit event are transactionally created; automated failure-injection tests verify rollback when settings or audit writes fail.
- Tenant routes derive owner identity from the verified session, enforce active membership and owner RBAC, and reject missing/untrusted Origin on browser state-changing tenant requests.
- Active hostname lookup is constrained to the exact server-owned canonical host; provisioning/suspended stores and suspended tenants do not resolve.
- Readiness is dependency-driven and does not claim ready until all injected checks return `ok`; no production DB check is wired yet.
- Request/header timeouts and a bounded graceful shutdown are configured.
- Structured logs redact fields with sensitive names, including credentials, tokens, email, phone and address.
- GitHub Actions workflow uses read-only contents permission for its CI job.
- GitHub Actions Run #59 passed syntax, automated, foundation policy and static web checks on the rebaseline branch.

## Critical controls still missing

- Live external OTP delivery to an independent recipient inbox; provider credentials are not configured in a deployment.
- Trusted-proxy-aware IP rate limiting, session/device management, account recovery, abuse monitoring and a full deployment-specific CSRF review.
- Public storefront host routing through the trusted edge/proxy, wildcard DNS/TLS and end-to-end host-to-tenant request-context wiring remain unimplemented. The lookup helper alone is not public routing.
- Comprehensive isolation for every future catalog/order/media/job/cache/integration resource remains required as those APIs are built.
- Real commerce routes, transactional stock/order invariants, idempotency and payment/COD lifecycle.
- Upload scanning/validation, object storage, backup/restore drills, audit trail and browser E2E.

Latest automated branch verification: Run #394 (https://github.com/strongthink106-web/strong-think-/actions/runs/48514211956) passed 76 tests, including real MongoDB Atlas tenant transaction, concurrency and rollback tests; npm audit reported zero vulnerabilities. This validates only the code and checks in that branch. It is not a production security certification or proof that the missing controls exist.

## Phase 7 Owner Super Admin security foundation

- Platform-owner eligibility is derived only from the server-side `OWNER_EMAILS` bootstrap allowlist plus an existing active, email-verified user. Tenant membership, customer role, request body fields and URL values do not grant Owner access.
- Owner MFA uses RFC 6238 TOTP. Random 20-byte Base32 secrets are encrypted with AES-256-GCM under a separate 32-byte `OWNER_MFA_ENCRYPTION_KEY`; plaintext secret is returned only during enrollment and is not stored.
- Enrollment expires after 10 minutes and pending MFA records have a partial TTL cleanup index. Confirmation and login enforce TOTP replay protection through a MongoDB atomic step counter. Failed MFA attempts are limited to five per user per 15-minute window.
- Owner sessions are separate from customer sessions and use a different cookie and collection. The random 256-bit token is HMAC-hashed at rest; the cookie is Secure, HttpOnly, SameSite=Strict, Path=/, and the server enforces a fixed eight-hour expiry and revocation.
- MFA enablement, owner session issuance and revocation are transactionally coupled to audit events. Owner mutation routes require exact allowlisted Origin.
- Owner identity and MFA are rechecked on every owner session lookup. If the account is disabled, removed from the allowlist, or MFA is no longer enabled, the owner session is rejected.
- Owner routes fail closed when `OWNER_EMAILS` and the encryption key are not configured. No production owner allowlist or MFA key has been set.
- This is the backend security foundation only. Owner Panel UI, tenant/payment/subscription operations, emergency controls, MFA recovery, browser E2E and production deployment verification are not implemented in this phase.
- Phase 7 automated acceptance: GitHub Actions Run #540 (https://github.com/strongthink106-web/strong-think-/actions/runs/48536932442) completed successfully with **98 passed, 0 failed, 0 skipped**. Real MongoDB Atlas owner-MFA/session/audit integration tests ran (not skipped), RFC 6238 and standard Base32 interoperability tests passed, syntax/policy/storefront checks passed, and npm audit reported zero vulnerabilities.
- This does not verify live hosting configuration: `OWNER_EMAILS` and `OWNER_MFA_ENCRYPTION_KEY` have not been configured in production. Owner routes remain disabled until those secrets are added. Real authenticator setup, production browser cookies, MFA recovery and independent security review remain pending.


## Phase 6 tenant isolation hardening

- Tenant authorization contexts are minted by the access service and cannot be forged by constructing an object containing a tenantId.
- Tenant-owned collection access is restricted to an explicit collection allowlist and resource-specific permission mapping.
- The scoped adapter binds the authorized tenantId to every read/count/write/delete filter and stamps inserts with that server-owned tenantId.
- Nested tenantId query predicates, tenantId insert/update/rename, and replacement updates are rejected. Aggregation pipelines receive a leading tenant match and disallow cross-collection joins, unions, server-side code and write-out stages.
- Read-only permissions cannot perform mutations. Suspended tenant access is limited to tenant status and data export during the approved retention window.
- Tenant membership does not grant platform-owner permissions. Owner Super Admin authorization is a separate Phase 7 boundary.
- Product/order/customer/media HTTP resource endpoints are not implemented yet; each future endpoint must use the scoped adapter or an equivalently reviewed repository.


## Phase 8 audit, outbox and background execution foundation

- Audit events are written through a centralized insert-only service. Actor type, action names and metadata are validated; sensitive metadata key names, PII-like values, URLs, token-like strings, long digit-only strings, nested values and free-form text are rejected. Metadata is restricted to bounded machine-safe scalar values. The service intentionally exposes no update/delete method. This is an application-level append-only interface, not cryptographic tamper evidence or protection against privileged database operators.
- Tenant provisioning audit records and `tenant.created` outbox events are committed in the same MongoDB transaction as tenant, membership, store and settings creation.
- Owner MFA and Owner session lifecycle audit records and outbox events are committed in the same transaction as the corresponding security state change. Audit/outbox write failure aborts the state-changing transaction.
- Outbox events have unique event IDs, tenant-scoped deduplication keys, bounded machine-safe payloads, persistent state, attempt counters, availability times, leases and audited dead-letter handling. Retry and dead-letter state changes are transactionally coupled to audit records. Delivery is at-least-once; every registered handler must be idempotent because a worker can crash after performing an external side effect but before acknowledging the event.
- Background jobs require a bounded machine-safe idempotency key and an explicitly registered handler. MongoDB atomic claims use an expiring random lease token; only the current lease holder can heartbeat, complete or fail a job. Expired leases can be reclaimed. Retries use capped exponential backoff and terminal failures enter a retained dead-letter state.
- Workers never execute job code supplied by a browser, tenant or database payload. Job types map only to server-registered handlers. Unknown job types are rejected to dead-letter state.
- Outbox and job payload metadata is bounded and rejects sensitive field names. Do not place OTPs, credentials, access tokens, raw email/phone/address, or full customer records in audit/outbox/job payloads; store references and fetch authorized data at execution time.
- The queue and outbox worker modules are foundations for later registered handlers. No Owner notification recipient/category/severity controls or live incident-email delivery are claimed in Phase 8; those controls are scheduled for Phase 15. Do not enable a worker handler until its idempotency, retry, timeout, tenant scope and side-effect behavior are reviewed.
- Delivery is not exactly-once. External side effects require provider idempotency keys or a reconciliation strategy. A job handler must be safe to run more than once.
- Dead-letter records are retained for operator investigation; no automatic destructive cleanup is configured in this phase.


## Phase 9 backup, retention and deletion safeguards

- Tenant suspension is a server-side lifecycle operation and requires the grace deadline to have elapsed. Browser-provided tenant status or dates are not authoritative.
- Retention cases use a tenant-scoped unique lifecycle key. The policy records 30 days of tenant retention after suspension and a further 30 days for associated backup retention.
- Legal holds are checked before every destructive batch. Purge batches serialize on the retention case so concurrent hold changes conflict rather than silently racing a deletion batch.
- Purge is bounded (maximum 500 records per collection invocation), resumable, tenant-filtered and restricted to an explicit collection allowlist.
- The Phase 9 purge allowlist intentionally excludes orders, payment records, audit logs, outbox events, background jobs, media assets, shared themes and user accounts. Financial/legal retention schedules and object-storage deletion require separate implementation and approval.
- Renewal cancellation is allowed only before the retention deadline and while the case remains in the retaining state; subscription authority must invoke it.
- Backup manifests track opaque MongoDB Atlas references and separate provider confirmation from isolated restore-verification metadata. The application does not claim to schedule Atlas snapshots, call Atlas APIs, delete provider snapshots or complete a real restore drill.
- No production purge worker, public deletion endpoint or production backup operation is enabled. Production backup policy, isolated restore drill, legal schedule approval and end-to-end lifecycle integration remain mandatory operational gates.
