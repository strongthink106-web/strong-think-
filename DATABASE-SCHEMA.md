# Database Schema — Target Model

Status: Design baseline only. MongoDB is not connected in Phase 1; no collections are claimed to exist.

## Data rules

- Every tenant-owned document contains tenantId, and common query indexes begin with tenantId.
- Tenant identity is resolved server-side from hostname and membership, never accepted from client input as authorization.
- Store global IDs are separate from tenant-local display IDs.
- Store money as integer minor units (BDT poisha) plus currency code; do not calculate with floating point.
- Store timestamps in UTC; format for Bangladesh time in the UI.
- Use schema validation and explicit compound indexes for tenant-scoped identifiers.
- Prefer defined retention/soft-delete policies. Deleting a product or customer must not cascade-delete historical orders.

## Proposed collections

| Collection | Scope | Key fields / notes |
|---|---|---|
| users | Platform identity | normalized unique email, passwordHash, status, verification metadata |
| sessions | User session | userId, tokenHash, expiresAt, revokedAt |
| stores | Platform registry | storeId, ownerUserId, slug, canonicalHost, status, plan state |
| memberships | Tenant | tenantId, userId, role, status; unique tenant/user |
| store_settings | Tenant | brand profile, contact, locale, storefront flags |
| themes | Shared catalog | themeKey, version, category, schemaVersion, assets |
| theme_configs | Tenant | tenantId, themeKey, draft, published config, version history |
| products | Tenant | tenantId, productId, title, categoryId, priceMinor, media keys |
| categories | Tenant | tenantId, categoryId, name, slug, sortOrder |
| inventory | Tenant | tenantId, product/variant key, available, reserved |
| stock_movements | Tenant | tenantId, reference, delta, reason, actorId, createdAt |
| customers | Tenant | tenantId, customerId, name, normalized phone, addresses |
| orders | Tenant | tenantId, orderId, status, customer/item snapshots, totalsMinor, COD state |
| subscriptions | Tenant/platform billing | tenantId, trial dates, intro status, monthly amount, due date, grace state |
| integrations | Tenant | tenantId, provider, encrypted tokens, scopes, external resource IDs |
| sync_jobs | Tenant | tenantId, provider, idempotencyKey, state, attempts, nextRunAt |
| media_assets | Tenant | tenantId, objectKey, mimeType, bytes, dimensions, checksum |
| audit_logs | Platform/tenant | actor, action, target, tenantId, metadata, timestamp |
| outbox_events | Tenant/platform | eventId, tenantId, eventType, payload, state, createdAt |

## Initial index candidates

- users: unique normalized email.
- stores: unique storeId, slug and canonicalHost.
- memberships: unique tenantId + userId.
- products: unique tenantId + productId; tenantId + categoryId + visibility.
- orders: unique tenantId + orderId; tenantId + createdAt; tenantId + status + createdAt.
- sync_jobs: scoped unique idempotency key; state + nextRunAt.
- sessions: TTL index on expiresAt plus explicit revocation checks.

Validate indexes against actual query patterns and the chosen MongoDB deployment before production.

## Order consistency rules

1. Resolve tenant and validate product ownership on the server.
2. Recalculate prices, discounts, delivery charges and totals on the server.
3. Apply an atomic stock policy to prevent overselling under concurrent checkout.
4. Persist the order and an outbox/sync event atomically where supported, or use a carefully designed idempotent compensating flow.
5. Return confirmation only after authoritative persistence succeeds.
6. Send notifications and sync Sheets asynchronously; their outages must not invalidate a saved order.

## Google Sheets ownership

Store OAuth token references/encrypted credentials and the client's own spreadsheet ID under that tenant. The master template ID is platform configuration, never a shared live customer sheet. Never copy one tenant's spreadsheet ID into another tenant's records.
