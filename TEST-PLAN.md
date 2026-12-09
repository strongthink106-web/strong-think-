# Test Plan

Status: Phase 1 tests executed locally. Later phase scenarios are planned, not yet executed.

## Test levels

- Unit: domain rules, validation, subscription dates, price calculations and permissions.
- Integration: API + database, stock transactions, OAuth adapters, storage and job persistence.
- End-to-end: registration through published store, customer COD checkout and owner controls.
- Security: authentication abuse, tenant isolation, privilege boundaries, upload validation and secret leakage.
- UX/device: narrow Android viewport, desktop sizes, keyboard navigation and reduced motion.
- Resilience: provider outage, worker restart, duplicate events, retry exhaustion and backup restoration.

## Phase 1 executed tests

| Test | Expected behavior | Local result |
|---|---|---|
| GET /healthz | HTTP 200 and liveness payload | PASS — Node 22.16.0 |
| Health response headers | no-sniff, frame denial, no-store | PASS — Node 22.16.0 |
| GET /readyz without DB | HTTP 503, explicitly not ready | PASS — Node 22.16.0 |
| Unknown API route | Structured HTTP 404 | PASS — Node 22.16.0 |
| Invalid port configuration | Startup configuration rejected | PASS — Node 22.16.0 |
| Foundation policy script | Private package, Node target and env ignore policy | PASS |

The project targets Node.js 26 LTS. Local checks were also run on Node.js 22.16.0. Exact Node 26 runtime verification passed in GitHub Actions run #12: https://github.com/strongthink106-web/strong-think-/actions/runs/48228860461.

## Phase 2 website checks executed

| Test | Expected behavior | Result |
|---|---|---|
| Ten theme concepts | All ten planned business categories appear | PASS — Node.js 26 CI run #23 |
| Anchor navigation | Every in-page hash link points to a unique existing ID | PASS — Node.js 26 CI run #23 |
| Theme filters and preview | Accessible filter state and ten preview controls exist | PASS — Node.js 26 CI run #23 |
| Responsive styles | Mobile breakpoint and reduced-motion support exist | PASS — Node.js 26 CI run #23 |
| Honest release messaging | Registration is not presented as already live | PASS — Node.js 26 CI run #23 |

Browser visual inspection on physical mobile/desktop devices remains pending owner review.

## Product acceptance checklist (future)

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
14. Trial, introductory fee and monthly ৳500 periods calculate correctly.
15. Expiry and grace-period policies behave as configured.
16. Owner can independently control admin access, checkout and public storefront.
17. Mobile and desktop journeys work accessibly.
18. Backup restore is demonstrated in a test environment.

Never mark a test passed until its command, environment and result are recorded.


Phase 2 website CI evidence: https://github.com/strongthink106-web/strong-think-/actions/runs/48229825361

## Phase 2 interactive storefront preview checks

| Test | Expected behavior | Result |
|---|---|---|
| Ten category configs | Each category has its own sample catalog and visual theme | Added; CI pending |
| Demo-only checkout | No real order/payment is created and checkout details are not persisted | Added; CI pending |
| Catalog interactions | Search, category filters, sorting and product details operate on sample data | Added; CI pending |
| Cart interactions | Add, quantity update, remove and subtotal work in browser memory | Added; CI pending |
| Responsive preview | Tablet/mobile breakpoints and reduced-motion rule exist | Added; CI pending |
