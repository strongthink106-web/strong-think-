# Architecture — Strong Think Mastermind

Status: Phase 1 architecture baseline. Implementation is incremental.

## Product boundary

Strong Think is the platform operator. Strong Think Mastermind is the SaaS product. Mastermind Core is the authoritative control plane for stores, tenant access, plan entitlements, platform settings and background work. A client store is a tenant-configured storefront, not a separately deployed application.

## Architectural style

Start with a modular monolith: one repository, one deployable business API and clear domain boundaries. Initial modules are identity, tenants, storefront, catalog, inventory, orders, customers, billing, integrations, media, automation and admin. Do not introduce microservices until measured load or independent scaling needs justify them.

The Phase 1 HTTP process is a dependency-free liveness bootstrap only. It is not the final business API framework and does not claim that a database is connected. Before business endpoints are introduced, select and pin the production HTTP framework and its supported version in a reviewed change.

## Target runtime topology

    Browser / storefront
           |
    Cloudflare DNS + TLS + edge protections
           |
    Verified hostname -> tenant/store resolver
           |
    Mastermind Core API (modular monolith)
       |          |          |          |
    MongoDB    Object      Durable    Provider
    Atlas      storage     jobs       adapters
    (authority) (media)    /worker    (Google/email)

This is a target topology, not a statement that the external services are provisioned. No paid service is activated in Phase 1.

## Tenant resolution and isolation

- Normalize and validate the request hostname at the trusted edge/API boundary.
- Resolve the hostname against a server-controlled store registry; never accept a tenant ID from browser input as proof of access.
- Authenticate the user, then verify active membership and role for the resolved tenant.
- Add tenantId to request context only after server-side resolution.
- Scope every tenant-owned database query, aggregation, cache key, job payload, media lookup and Google resource mapping to that tenantId.
- Owner access uses explicit platform permissions and is audited; it is not an ordinary client role. Customer Admin and Owner Super Admin remain separate security boundaries.
- Mastermind Core is the sole authority for tenant identity and permissions. Customers own their business content and records; Strong Think owns platform code and infrastructure. Customers never receive raw MongoDB access or platform-owner permissions.
- Resolve an active public store only from its exact canonical hostname in the server-owned registry; provisioning, suspended or deleted stores/tenants must not be publicly resolved.
- Test cross-tenant reads and writes as negative authorization cases.

## Data and integration boundaries

- MongoDB is the source of truth for stores, catalog, stock, orders, customers, users, subscriptions and job state.
- Google Sheets is a client-owned reporting/export copy. Persist an order in MongoDB before attempting Sheets synchronization.
- Object storage holds image/video bytes. MongoDB holds metadata and object keys, never large media bodies.
- Provider integrations are adapters with timeouts, retries, idempotency and observable failure states.
- AI may draft or recommend content. Core code independently validates and authorizes every action.

## Planned repository layout

    apps/api/       Mastermind Core API
    apps/web/       Marketing site and authenticated client UI
    apps/worker/    Durable background jobs, when required
    packages/domain/       Domain rules and shared types
    packages/contracts/    Shared request/response schemas
    packages/config/       Validated configuration
    packages/integrations/ Provider adapters

apps/api contains the Phase 1 liveness bootstrap. apps/web now contains the Phase 2 static marketing website. Add other application areas when their phase begins; avoid empty scaffolding that implies unimplemented features exist.

## Core domain modules

1. Identity and access: users, sessions, verification, memberships and roles.
2. Tenant/store: tenant registry, hostname mapping, lifecycle and settings.
3. Theme engine: versioned safe JSON configuration and published snapshots.
4. Catalog and inventory: products, variants, media references and stock movements.
5. Commerce: carts, checkout, COD orders and customer records.
6. Subscription: trial, introductory period, monthly plan, entitlements and grace period.
7. Integrations: Google OAuth, per-client Drive spreadsheet copies and synchronization.
8. Automation: durable jobs, retry/backoff, notification delivery and schedules.
9. Platform administration: owner controls, usage, audits and operational health.

## Decisions already fixed

- First themes: Fashion, Cosmetics, Electronics, Restaurant, Grocery, Jewellery, Footwear, Home & Decor, Perfume and General Store.
- Initial checkout: Cash on Delivery.
- Subscription: days 1–7 free; days 8–37 one-time ৳80 fee; from day 38 onward Standard ৳499/month or Premium ৳800/month. Billing is monthly, not three months upfront.
- Google Sheets: copy a master template into each client's own Google Drive after OAuth authorization.
- AI does not override platform rules, permissions, payment status or tenant boundaries.

## Decision gates

Before relevant implementation phases, record and review:
- Production HTTP framework and exact dependency versions.
- Frontend delivery approach and whether marketing pages and dashboard share one frontend app.
- Email OTP provider and sender/domain requirements.
- MongoDB deployment tier, backup policy and region.
- Hosting, object storage and domain/DNS cost estimates.

No decision above silently authorizes a paid subscription or production credential.
