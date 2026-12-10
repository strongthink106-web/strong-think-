# Strong Think Mastermind — Final Specification Hardening Addendum

Status: Owner-requested devil's-advocate review supplement.
Applies to: Final System Specification Parts 1–3 and the 16-phase roadmap.
Scope: Clarifications and protective engineering requirements only. This document does not authorize new business policies, paid services, production deployment, or changes to approved prices and quotas.

## 1. Authority, precedence and change control

1. The three-part Final System Specification is the business authority. The 16-phase roadmap controls implementation order and acceptance gates. This addendum clarifies omissions and identifies conflicts; it does not silently override either.
2. Where documents conflict, stop the affected implementation, record the conflict in a decision log, and obtain owner approval before changing customer-visible behavior or stored data.
3. Maintain requirements-to-code-to-test traceability: requirement ID, phase, implementation location, test command/environment, evidence link, status and unresolved limitation.
4. Use status vocabulary consistently: Not Implemented, Implemented, Tested and Passed, Partially Implemented, Blocked and Not Verified. CI proves only what ran against the environment it used.
5. No paid provider, domain, hosting tier, email service, storage tier or external API may be purchased or activated without explicit owner approval.

## 2. Business-policy clarifications

### 2.1 Subscription timeline arithmetic

The approved sequence is Day 1–7 free, Day 8–37 for one one-time ৳80 payment, then Standard ৳499/month or Premium ৳800/month. The specification also says 7 days of grace followed by 30 days of retention. Those periods total **37 days after subscription expiry**, not 44 days. The stated 44-day figure is an arithmetic contradiction and must not be encoded as a separate policy. Unless the owner explicitly approves another duration, calculate: expiry + 7-day grace = suspension; suspension + 30-day retention = deletion eligibility. Backup copies of deleted data must expire no later than 30 days after source deletion.

### 2.2 Introductory-to-paid transition

The ৳80 introductory fee is not recurring. The system must not silently enroll a customer in Standard/Premium or charge automatically after Day 37. The customer must explicitly select a plan and submit a manual payment reference. Until then, apply the already-approved expiry, grace and suspension lifecycle. Do not invent proration, refunds, coupons, taxes or additional plans.

### 2.3 Exact time boundaries

Define lifecycle boundaries as exact UTC instants, store timestamps in UTC, and display them in the account/store timezone (default Asia/Dhaka). Document whether an expiry instant is inclusive or exclusive. Jobs must remain correct across daylight-saving changes, clock drift, retries, delayed execution and duplicate scheduling.

### 2.4 Category versus theme mismatch

The approved initial business-category list contains five categories: Fashion/Clothing, Mobile Shop, Cosmetics, Restaurant/Cafe and Other Businesses. Theme IDs and theme designs are a separate catalog. Do not turn ten theme concepts into ten business categories. Current tenant-service code accepts ten category keys; reconcile this before enabling public store creation. Suggested mapping: electronics → Mobile Shop; general → Other Businesses. Other extra category keys remain unavailable unless separately approved.

## 3. Money, payment and subscription integrity

1. Store money as integer minor units (BDT poisha) plus currency code; never use floating-point arithmetic for prices, totals or payment reconciliation.
2. Payment-reference uniqueness must be database-enforced in the appropriate payment-method/reference namespace. Application-only duplicate checks are unsafe under concurrency.
3. Keep payment records append-oriented: submitted amount/reference, tenant, requested plan, timestamps, reviewer identity, decision and rejection reason. Corrections create auditable follow-up events; do not erase history.
4. Approval must be atomic and idempotent. Concurrent approvals, retries and duplicate job deliveries must never grant multiple subscription periods or apply a payment twice.
5. Validate amount, currency, tenant, plan, reference and status on the server. The browser never determines payment success or entitlements.
6. Define allowed subscription state transitions and reject impossible transitions. Owner overrides require a reason and audit event.
7. Preserve disputed/rejected payment evidence. Do not add automatic collection or online payment gateways without approval.

## 4. Commerce and inventory correctness

1. Recalculate prices, variant selections, stock and any approved delivery charges on the server. Never trust cart totals or product prices supplied by the browser.
2. Use atomic/transactional stock reservation or decrement rules so concurrent checkouts cannot oversell. Define stock restoration for cancelled/rejected/unfulfillable orders; restoration must be idempotent and auditable.
3. Give each checkout attempt an idempotency key. Double taps and network retries must not create duplicate orders or stock movements.
4. Store immutable order-line snapshots (product name/SKU, variant, unit price and quantity) so later catalog edits do not rewrite history.
5. Validate order-status transitions server-side and record actor, timestamp and prior/new status. Customers cannot set privileged statuses.
6. Add proportionate COD abuse controls such as request throttling and duplicate-order detection. Do not invent automatic customer penalties or bans.
7. Keep order, stock movement and audit/outbox writes transactionally consistent where possible. For multi-system actions, use idempotent reconciliation.

## 5. Tenant isolation across every data path

Tenant scope must cover HTTP/database queries and also cache keys, search indexes, analytics, object-storage keys, signed URLs, background jobs, retries, dead-letter records, exports, temporary files, Google credentials/Sheets mappings, notifications, support tools and operational dashboards.

Never accept a tenant ID from a job payload, object path, cache key or provider callback as proof of authority. Resolve and verify ownership server-side at execution time. Issue short-lived signed media URLs only after authorization; avoid public bucket access. Test IDOR, hostname spoofing, cache poisoning and cross-tenant inference, not just direct API reads/writes.

## 6. Hostname, routing and browser security

1. Treat Host and forwarded headers as untrusted until the actual hosting proxy/edge trust boundary is configured and tested. Never select a tenant from arbitrary X-Forwarded-Host values.
2. Reserve platform paths and subdomain labels; enforce canonical lowercase hostnames, DNS length limits, uniqueness and safe slug rules. Provisioning, suspended or deleted stores must not resolve publicly.
3. Before publication, verify wildcard DNS, TLS coverage, edge routing, unknown-host rejection and host-to-tenant resolution end-to-end. A lookup helper alone is not public storefront routing.
4. Keep public storefront, customer platform dashboard, store admin and owner admin security boundaries separate. Use safe output encoding and a restrictive Content Security Policy. Customer HTML/JavaScript must never execute as theme code.
5. State-changing browser requests require a deployment-appropriate Origin/CSRF strategy. CORS is not authorization and is not a substitute for CSRF protection.

## 7. Authentication, owner recovery and abuse resistance

1. Add trusted-proxy-aware IP/device throttling in addition to email-based OTP quotas. Trust forwarded client IP only from explicitly configured proxies.
2. Prevent OTP enumeration, replay and race conditions. Keep signup/login purposes separate; safely invalidate pending codes after delivery failure, account state changes or successful use.
3. Define account recovery and lost-device procedures before launch. Recovery must not bypass email ownership verification or Owner MFA.
4. Owner MFA recovery needs a separately protected process (such as offline recovery codes or documented manual identity verification), rate limits and high-severity audit/alert events. No hidden universal bypass.
5. Support session revocation on logout, account/security changes and suspected compromise. Never expose raw session tokens in a device/session list.
6. Require re-authentication for especially sensitive owner actions (payment approval, ownership changes, destructive deletion, credential changes and emergency controls), with confirmation and reason capture.
7. Keep secrets independent, high-entropy, rotatable and out of logs, errors, telemetry and client bundles.

## 8. Media and untrusted-content safety

1. Enforce allowlisted formats, file-signature checks, size limits, image pixel/dimension limits, video duration limits and server-generated object keys. Do not trust extensions or client MIME headers.
2. Reject executable formats and unsafe SVG/HTML uploads unless a safe sanitization pipeline is explicitly designed and tested. Strip image metadata where appropriate.
3. Protect against decompression bombs, malformed media, parser vulnerabilities and resource exhaustion. Bound upload rates and processing concurrency.
4. Upload to a quarantine/staging state; publish only after validation and processing succeed. Failed uploads must not delete existing valid media.
5. Count storage and file quotas atomically, including concurrent uploads and derived thumbnails. Thumbnails count toward storage under the approved policy.
6. Delete all variants, thumbnails and object versions, and verify completion. Never delete customer media automatically just to satisfy quota.

## 9. Privacy, customer rights and operational support

1. Collect only data needed to operate the store. Define purpose, visibility, access roles and retention for customer names, phone numbers, addresses and order history.
2. Publish understandable Terms, Privacy Policy, session/cookie notice, export/deletion explanation and support contact before public registration. Record required acknowledgements; do not treat acceptance as blanket marketing consent.
3. Keep platform account data distinct from tenant business data. Define what happens to a user's login/account when their final store is deleted; do not silently delete or retain unrelated personal data.
4. Make exports tenant-scoped, authenticated, auditable, time-limited and protected against oversized requests. Exports must not expose other tenants or platform secrets.
5. Establish least-privilege, time-limited support access with explicit reason and audit trail. Routine staff browsing of customer business data is prohibited.
6. Define incident response for suspected data exposure, credential compromise, provider outage and accidental deletion, including containment, evidence preservation and customer communication.
7. Legal holds and mandatory accounting retention must be narrow, documented and access-restricted.

## 10. Google integration safeguards

1. Request minimum OAuth scopes and explain the access before consent.
2. Encrypt refresh/access tokens at rest using a key independent from session/OTP secrets. Never put tokens in logs, browser storage, Sheets or job metadata.
3. Associate every Google connection and copied Sheet with the authenticated user and tenant. Verify Drive ownership/permissions and returned file ID before saving the mapping.
4. Make template copy and sync idempotent with stable row/event identifiers, bounded retries and reconciliation. Sheets never overwrites MongoDB as source of truth.
5. On disconnect, revoke/delete stored credentials where supported and stop future sync jobs. Do not delete the customer's Sheet without explicit authorization.
6. Handle revoked consent, changed Google account, deleted Sheet, API quota and provider outage without disabling core store/order operations.

## 11. Audit, jobs, notifications and operations

1. Restrict audit read/write access, use append-only application APIs, monitor unexpected mutation/deletion and protect backups. Stronger tamper evidence (such as hash chaining) may be added after operational/cost review.
2. Keep PII, secrets, OTPs, tokens and full customer records out of audit metadata, job payloads and ordinary logs. Use opaque references and bounded enums.
3. Workers must re-check current tenant, subscription, permissions and resource state at execution time; enqueue-time authorization alone is insufficient.
4. Use leases/heartbeats, bounded retries with backoff/jitter, dead-letter inspection/replay controls, idempotency keys and graceful shutdown. Replay must be authorized and audited.
5. Distinguish liveness, readiness and dependency health. Monitor queue age, dead-letter jobs, email delivery, database/storage failures, quota anomalies and security denials.
6. The Owner must receive important operational incident/recovery emails (database/API/site health, integration, background-job and security events). Delivery must be durable, retried, deduplicated, redacted and configurable by authorized Owner users by recipient, category and severity. Do not claim alerting is live until independent inbox delivery passes.
7. Prevent alert floods through grouping/suppression and recovery notices. Never include secrets or raw sensitive customer records.

## 12. Backup, restore, retention and deletion

1. Before launch, define and approve Recovery Point Objective (RPO), Recovery Time Objective (RTO), backup frequency, encryption, access roles, retention, restore ownership and failure alerts. Do not invent targets in code.
2. Back up database and object metadata/binaries consistently. A database-only restore pointing to missing media is not a complete recovery.
3. Run restore drills in an isolated environment and verify record counts, indexes, object availability, tenant boundaries and application startup.
4. Maintain deletion tombstones/reconciliation so an older backup cannot resurrect a tenant whose retention period expired.
5. Make purge jobs resumable, idempotent and tenant-scoped; record per-resource progress and failures. Partial purge must never report completion.
6. Expire object versions, replicas, CDN caches, exports and derived media consistently with approved retention/legal policy.
7. Separate legal/accounting records from operational tenant data using a documented minimal-field allowlist and restricted access.

## 13. Release engineering and acceptance evidence

1. Use reviewed, pinned dependencies and reproducible lockfile installs (npm ci or a documented equivalent). Run dependency, secret, license and vulnerability checks in CI.
2. Use additive, versioned database migrations. Test migration from the prior schema and rollback/forward recovery. Never drop or rewrite an existing customer collection for convenience.
3. Use isolated synthetic tenants and a dedicated test database. Never run destructive tests against the protected fashion_house_mastermind database or production customer data.
4. CI must require real integration configuration for integration tests; no silent skip. Record the database target without exposing its URI.
5. Add browser E2E, accessibility/keyboard, mobile/desktop viewport, performance-budget and resilience tests before launch.
6. Every acceptance report states commit SHA, branch, environment, exact commands/workflow run, test totals, skipped tests, limitations and whether evidence is code-level, integration-level or production-level.
7. Keep production deployment, PR merge and destructive database actions behind explicit owner approval. Main remains protected from unreviewed changes.

## 14. Current repository discrepancies to resolve

- apps/api/src/tenants/service.js currently allows ten business-category keys, while the approved initial specification lists five top-level categories. Resolve before public store creation.
- The specification says deletion may occur no later than 44 days after expiry, but the stated 7-day grace plus 30-day post-suspension retention equals 37 days. Correct the arithmetic or obtain explicit policy approval.
- The repository has ten sample theme/category preview concepts; these are not evidence of ten complete production themes. Keep theme count distinct from the five initial business categories.
- Phase 8 CI success proves the tested audit/outbox/job foundation only. It does not prove production worker deployment, external email delivery, live owner alerts, public hostname routing, browser E2E, production backup/restore or production readiness.
- Current OTP/session documentation records 30-day customer sessions and notes trusted-proxy IP throttling, account recovery, device/session management and deployment-specific CSRF review as remaining hardening. These remain pre-launch gates.
- The Phase 9 workboard records backup/retention implementation in progress with Atlas acceptance pending. Do not mark Phase 9 complete until its full acceptance gate, including restore and backup expiry, is evidenced.

## 15. Explicit non-goals unless separately approved

This addendum does not authorize automatic recurring payments, online checkout gateways, extra subscription plans, extra initial business categories, themes beyond the ten-theme first release, staff accounts, promotional campaigns, custom-domain sales, arbitrary theme code, AI-controlled permissions, new paid infrastructure or mandatory WhatsApp/Messenger dependencies.
