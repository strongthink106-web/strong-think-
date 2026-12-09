# Strong Think Mastermind

**Build Smart. Automate More. Grow Together.**

A planned multi-tenant commerce platform: each business operates its own branded online store while the Strong Think Mastermind Core centrally governs tenant boundaries, platform rules, automation and operational controls.

> Status: Phase 1 — Project Foundation. This repository contains architecture, engineering documentation, a minimal API liveness bootstrap and automated foundation checks. It is not yet a production store builder and does not yet accept customer accounts or orders.

## Product principles

- One shared platform, many independently branded stores.
- Server-enforced tenant isolation on every tenant-owned resource.
- MongoDB is the intended operational source of truth; Google Sheets is a client-owned reporting copy.
- AI assists people but never decides permissions, billing status or core business rules.
- No paid provider is activated until its cost and configuration are reviewed.
- A phase is complete only after its acceptance checks have run and evidence is recorded.

## Repository structure

    apps/api/                 Phase 1 API bootstrap and tests
    scripts/                  Repository/foundation verification
    .github/workflows/        Continuous integration
    ARCHITECTURE.md           Architecture baseline
    WORKBOARD.md              Phase status and next actions
    SECURITY.md               Security baseline
    DATABASE-SCHEMA.md        Proposed data model
    package.json              npm workspace and project scripts

## Requirements

- Node.js 26 LTS
- npm 10 or newer

## Run the marketing website

The Phase 2 marketing site is a static HTML/CSS/JavaScript application under apps/web.

    python3 -m http.server 8080 --directory apps/web

Then open http://localhost:8080 in your browser. The site includes ten concept cards, each linking to an interactive sample-data storefront preview. Open a demo from a theme card or use a URL such as http://localhost:8080/store-preview.html?theme=restaurant. The preview supports category filters, product search/sorting, product details, a local demo cart and a non-persistent demo checkout. It does not create real orders, collect payment or store checkout details. Client registration and live commerce are not enabled.

## Run the current API bootstrap

    npm run dev:api

The service binds to HOST and PORT (defaults to 0.0.0.0:3000).

- GET /healthz — process liveness; returns HTTP 200.
- GET /readyz — deliberately returns HTTP 503 until a real database connection check exists.

## Verify

    npm run check
    npm test
    npm run verify:foundation
    npm run verify:web

## Environment

Copy .env.example to .env for local work. Never commit .env, credentials, OAuth tokens, API keys or database connection strings. Production secrets belong in the hosting provider's secret manager.

## Project documents

- ARCHITECTURE.md
- WORKBOARD.md
- DATABASE-SCHEMA.md
- DESIGN-SYSTEM.md
- AUTOMATION.md
- SECURITY.md
- DEPLOYMENT.md
- TEST-PLAN.md
- API-DOCUMENTATION.md

## License

Private project. All rights reserved unless the repository owner publishes a separate license.
