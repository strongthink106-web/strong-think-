# Test Plan

Status: Phase 1 automated checks and Phase 2 static/automated checks have passed in GitHub Actions. Browser/device visual QA and owner acceptance remain pending. Later product-phase scenarios are planned, not executed.

## Test levels

- Unit: domain rules, validation, subscription dates, price calculations and permissions.
- Integration: API + database, stock transactions, OAuth adapters, storage and job persistence.
- End-to-end: registration through published store, customer COD checkout and owner controls.
- Security: authentication abuse, tenant isolation, privilege boundaries, upload validation and secret leakage.
- UX/device: narrow Android viewport, desktop sizes, keyboard navigation and reduced motion.
- Resilience: provider outage, worker restart, duplicate events, retry exhaustion and backup restoration.

## Phase 1 executed checks

| Test | Expected behavior | Result |
|---|---|---|
| GET /healthz | HTTP 200 and liveness payload | PASS — Node.js 26 GitHub Actions |
| Health response headers | no-sniff, frame denial, no-store | PASS — Node.js 26 GitHub Actions |
| GET /readyz without DB | HTTP 503, explicitly not ready | PASS — Node.js 26 GitHub Actions |
| Unknown API route | Structured HTTP 404 | PASS — Node.js 26 GitHub Actions |
| Invalid port configuration | Startup configuration rejected | PASS — Node.js 26 GitHub Actions |
| Foundation policy script | Private package, Node target and env ignore policy | PASS — Node.js 26 GitHub Actions |

GitHub Actions run #41: https://github.com/strongthink106-web/strong-think-/actions/runs/48240790194

The project targets Node.js 26 LTS. Earlier local checks also ran on Node.js 22.16.0; the target Node.js 26 runtime is verified in CI.

## Phase 2 marketing website checks

| Test | Expected behavior | Result |
|---|---|---|
| Ten theme concepts | All ten planned business categories appear | PASS — automated tests |
| Anchor navigation | In-page hash links point to unique existing IDs | PASS — automated tests |
| Theme filters and preview | Accessible filter state and ten preview controls exist | PASS — automated tests |
| Responsive styles | Mobile breakpoint and reduced-motion support exist | PASS — static checks |
| Honest release messaging | Registration is not presented as live | PASS — automated tests |
| Theme card demo links | Each category links to its matching interactive preview | PASS — website verification script |

## Phase 2 interactive storefront preview checks

| Test | Expected behavior | Result |
|---|---|---|
| Ten category configs | Each category has its own sample catalog and visual theme | PASS — automated tests |
| Demo-only checkout | No real order/payment is created; checkout details are not persisted | PASS — source and markup checks |
| Fail-safe form behavior | Native dialog form uses method=dialog; if its handler is unavailable it closes locally instead of sending form values to a URL | PASS — automated source/markup check |
| No browser persistence/network submission | Preview script has no fetch, XHR, sendBeacon, localStorage or sessionStorage calls | PASS — automated source check |
| Catalog interactions | Search, category filters, sorting and product details are wired | PASS — source checks |
| Cart interactions | Add, quantity update, remove and subtotal are wired | PASS — source checks |
| Responsive preview | Tablet/mobile breakpoints and reduced-motion rule exist | PASS — static checks |

The automated suite currently contains 15 tests. GitHub Actions run #51 passed syntax checks, all automated tests, foundation policy checks and the dedicated website verification step on the latest storefront safety changes. Run #45 also confirmed the complete CI workflow after the security documentation update.

## Phase 5 tenant-registry security checks executed

| Test | Expected behavior | Result |
|---|---|---|
| Canonical hostname lookup | Only exact registered hostname with active store and active tenant resolves | PASS — real MongoDB Atlas integration |
| Hostname spoofing/shape | Port-suffixed, unknown and foreign-suffix hostnames do not resolve | PASS — real MongoDB Atlas integration |
| Concurrent slug claims | Eight concurrent claims create exactly one tenant; seven receive safe conflict errors | PASS — real MongoDB Atlas integration |
| Settings-write failure | Tenant, membership, store, settings and audit writes all roll back | PASS — real MongoDB Atlas transaction failure injection |
| Audit-write failure | All earlier tenant provisioning writes roll back | PASS — real MongoDB Atlas transaction failure injection |
| Tenant POST Origin | Missing and untrusted Origin rejected before authentication/provisioning | PASS — HTTP route integration test |
| Owner identity | Browser-supplied owner ID ignored; session identity used | PASS — HTTP route integration test |

Latest CI Run #394 passed 76 tests, 0 failed and 0 skipped. The MongoDB Atlas integration test ran against the dedicated `strong_think_mastermind_test` database. These tests do not verify live DNS, TLS, edge proxy trust or public storefront routing.

## QA not yet completed

- Actual browser interaction testing on Chromium/Chrome.
- Physical Android/mobile viewport and desktop viewport review.
- Keyboard-only operation and screen-reader spot checks.
- Cross-browser visual review.
- Performance measurements on a low/mid-range Android device.
- Owner acceptance of the marketing website and all ten demos.

Static checks cannot substitute for these manual/browser checks.

## Product acceptance checklist (future phases)

1. Registration and OTP work with expiry and resend limits.
2. Login, logout, reset and session revocation work.
3. Category selection and all ten theme previews work.
4. Theme editor saves draft across refresh and can publish/restore safely.
5. Store is created with a unique server-controlled hostname.
6. Hostname resolves only to its intended store.
7. Tenant A cannot access Tenant B products, orders, customers, media, jobs or spreadsheet mapping.
8. Product, category, variant and stock operations work.
9. Cart and server-recalculated totals are correct.
10. COD checkout persists an order exactly once.
11. Concurrent checkout cannot oversell stock.
12. Sheets copy is created in the authorized client's Drive.
13. Sync is idempotent; failures retry without duplicate rows.
14. Trial is days 1–7 free, days 8–37 one-time ৳80, then Standard ৳499/month or Premium ৳800/month.
15. Expiry and grace-period policies behave as configured.
16. Owner can independently control admin access, checkout and public storefront.
17. Mobile and desktop journeys work accessibly.
18. Backup restore is demonstrated in a test environment.

Never mark a test passed until its command, environment and result are recorded.


## Phase 8 audit, outbox and background-job tests executed

| Test | Expected behavior | Result |
|---|---|---|
| Audit metadata validation | Reject sensitive field names, email/phone/URL/token-like values, free-form strings, nested objects and oversized metadata | PASS — unit and real Atlas integration |
| Audit persistence | Persist validated actor/action/tenant metadata in MongoDB | PASS — real MongoDB Atlas |
| Outbox deduplication | Same tenant + dedupe key returns the existing event; another tenant can use the same key independently | PASS — real MongoDB Atlas |
| Outbox delivery | Only registered handler runs; successful delivery is acknowledged | PASS — real MongoDB Atlas |
| Outbox retry | Retryable handler failure schedules bounded retry and emits audit event | PASS — real MongoDB Atlas |
| Outbox expired final lease | Expired processing event at its attempt ceiling moves to dead-letter and writes audit | PASS — real MongoDB Atlas |
| Job idempotency | Duplicate tenant/type/key does not create another job; different tenant remains isolated | PASS — real MongoDB Atlas |
| Concurrent job claim | Two workers cannot claim the same job simultaneously | PASS — real MongoDB Atlas |
| Lease ownership | Old/forged lease token cannot heartbeat or complete a reclaimed job | PASS — real MongoDB Atlas |
| Job retry/dead-letter | Retry uses bounded backoff; terminal failure is audited and emits outbox event | PASS — real MongoDB Atlas |
| Successful job completion | Success state, audit record and outbox event commit transactionally | PASS — real MongoDB Atlas |
| Expired final job lease | Worker crash on final attempt is reaped into dead-letter with audit and outbox in the same transaction | PASS — real MongoDB Atlas |
| Test cleanup | Phase 8 test jobs, outbox records and test-only audit markers are cleaned from the dedicated test DB | PASS — post-run Atlas inspection |
| Index verification | Job claim/lease/idempotency, outbox claim/lease/dedupe and audit query indexes exist | PASS — post-run Atlas index inspection |

Final Phase 8 GitHub Actions Run #663: https://github.com/strongthink106-web/strong-think-/actions/runs/48553435087

- **105 passed, 0 failed, 0 skipped.**
- Real MongoDB Atlas integration test configuration was required by CI; integration tests were not allowed to silently skip.
- Dependency audit gate reported **0 vulnerabilities**.
- Syntax checks, foundation policy checks and marketing/storefront verification passed.
- This verifies the backend code against the dedicated test database. It does not claim production worker deployment, external notification delivery, live hosting/browser verification, database-admin tamper-proof audit immutability or production readiness.


## Phase 9 — Backup, retention and deletion tests

| Test | Expected behavior | Status |
|---|---|---|
| Grace-period guard | Suspension case rejected before grace deadline | Implemented; Atlas CI pending |
| Suspension and deadlines | Tenant becomes suspended; 30-day retention and 60-day backup-retention deadlines recorded | Implemented; Atlas CI pending |
| Lifecycle idempotency | Same tenant/lifecycle key returns existing case | Implemented; Atlas CI pending |
| Legal hold | Purge blocked while legal hold is active | Implemented; Atlas CI pending |
| Renewal cancellation | Retaining case can be cancelled before deadline and tenant reactivated by internal authority | Implemented; Atlas CI pending |
| Bounded resumable purge | Each invocation deletes at most configured batch size from one allowlisted collection | Implemented; Atlas CI pending |
| Financial/audit exclusion | Orders, payment records and audit evidence remain | Implemented; Atlas CI pending |
| Backup manifest | Duplicate registration is idempotent; provider confirmation requires SHA-256 metadata | Implemented; Atlas CI pending |
| Restore verification | Requires provider-confirmed backup, isolated database name and passing integrity assertion | Implemented; Atlas CI pending |
| Backup expiry/legal hold | Expiry eligibility is blocked when an active legal hold exists | Implemented; Atlas CI pending |
| Real provider restore | Restore an Atlas backup into an isolated database and validate real data | NOT VERIFIED — manual production-readiness gate |
| Provider snapshot expiry | Confirm actual Atlas snapshot retention/deletion in provider control plane | NOT VERIFIED — manual operational gate |

A passing manifest-state test is not a real Atlas backup or restore drill. Never report those operational gates as passed based only on application tests.
