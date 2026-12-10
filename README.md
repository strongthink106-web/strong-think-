# Strong Think Mastermind

**Build Smart. Automate More. Grow Together.**

A planned multi-tenant commerce platform: each business operates its own branded online store while the Strong Think Mastermind Core centrally governs tenant boundaries, platform rules, automation and operational controls.

> Current status: production rebaseline is active. The repository now contains a static marketing website, sample-data storefront previews, MongoDB readiness, separate signup/login OTP flows, 30-day sessions, initial tenant/store provisioning and owner-membership RBAC. It is not yet a sellable production store builder: live email delivery, hostname routing, customer dashboard, storefront publishing, commerce, subscriptions and owner operations still require completion and verification. See PRODUCTION-READINESS-PLAN.md. Do not accept real customers or orders until the remaining gates pass.

## Product principles

- One shared platform, many independently branded stores.
- Server-enforced tenant isolation on every tenant-owned resource.
- MongoDB is the intended operational source of truth; Google Sheets is a client-owned reporting copy.
- AI assists people but never decides permissions, billing status or core business rules.
- No paid provider is activated until its cost and configuration are reviewed.
- A phase is complete only after its acceptance checks have run and evidence is recorded.

## Repository structure

    apps/api/                 Node API, MongoDB foundation, OTP auth, tenant registry and tests
    apps/web/                 Phase 2 marketing site and sample storefront previews
    scripts/                  Repository, foundation and website verification
    .github/workflows/        Continuous integration
    ARCHITECTURE.md           Architecture baseline
    WORKBOARD.md              Phase status and next actions
    SECURITY.md               Security baseline and launch requirements
    DATABASE-SCHEMA.md        Proposed data model
    package.json              npm workspace and project scripts

## Delivery gates

The owner requires the first two gates to produce a real, sellable SaaS platform—not a static demo. Gate 1 covers the secure production foundation, real database, identity, sessions and tenant authorization. Gate 2 covers real storefronts, catalog, inventory, COD orders and owner operations. Gate 3 covers integrations and growth. Gate 4 covers production operations and launch. See PRODUCTION-READINESS-PLAN.md and WORKBOARD.md for acceptance criteria and evidence.

## Requirements

- Node.js 26 LTS
- npm 10 or newer

## Run the marketing website and interactive demos

The Phase 2 marketing site is a static HTML/CSS/JavaScript application under apps/web.

    python3 -m http.server 8080 --directory apps/web

Then open http://localhost:8080 in your browser. The site includes ten category concepts, each linked to an interactive sample-data storefront. Open a demo from a theme card or use a URL such as:

    http://localhost:8080/store-preview.html?theme=restaurant

Supported theme keys: fashion, cosmetics, electronics, restaurant, grocery, jewellery, footwear, home, perfume and general.

The preview supports category filters, product search/sorting, product details, an in-memory demo cart and a non-persistent checkout simulation. It does not call the API, persist customer data, accept payments or create real orders. Do not enter real customer information into the demo. Client registration and live commerce are not enabled. Live OTP delivery still requires deployment email secrets and an independent recipient-inbox test.

## Run the current API bootstrap

    npm run dev:api

The service binds to HOST and PORT (defaults to 0.0.0.0:3000).

- GET /healthz — process liveness; returns HTTP 200.
- GET /readyz — returns ready only after MongoDB ping and schema initialization.\n- POST /auth/register and POST /auth/verify — email OTP signup.\n- POST /auth/login and POST /auth/login/verify — email OTP login for existing active accounts.\n- GET /auth/me and POST /auth/logout — persistent 30-day browser session.

## Verify

    npm ci
    npm run verify

The verification command runs syntax checks, automated tests, foundation policy checks and website/storefront static checks. GitHub Actions runs the same checks on pushes and pull requests to main.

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
