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
