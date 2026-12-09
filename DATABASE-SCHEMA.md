# Database Schema — Phase 3 implementation baseline

Status: Phase 3 implementation in progress. These collections, validators and indexes are provisioned by the API's idempotent database initializer. This is a data-model foundation only; it does not implement authentication, tenant authorization, commerce workflows, jobs, media storage, or billing.

## Database selection and safety
- The API reads the connection string from `MONGODB_URI` and the explicit database name from `MONGODB_DB_NAME`.
- Non-production defaults to `strong_think_mastermind_dev`; production requires an explicit database name.
- Integration tests use `MONGODB_TEST_URI` and create a unique disposable database per run.
- Never point tests at the existing `fashion_house_mastermind` database.
- The initializer creates or updates validators and creates missing indexes. It never drops collections or indexes.
- MongoDB is the source of truth. Media binaries are out of scope for this phase.

## Collections
| Collection | Scope | Purpose |
|---|---|---|
| users | Platform | Account identity data model |
| sessions | Platform | Session-token metadata model |
| tenants | Platform | Tenant registry data model |
| memberships | Tenant | User-to-tenant relationship |
| stores | Tenant | Store identity and canonical hostname |
| store_settings | Tenant | Store configuration |
| themes | Shared | Shared theme catalog metadata |
| theme_configs | Tenant | Tenant theme configuration |
| products | Tenant | Product catalog |
| categories | Tenant | Product categories |
| inventory | Tenant | Current stock state |
| stock_movements | Tenant | Stock movement records |
| customers | Tenant | Store customer records |
| orders | Tenant | Order records and snapshots |
| subscriptions | Tenant | Subscription state data model |
| payment_records | Tenant | Payment references and status |
| integrations | Tenant | External integration metadata |
| sync_jobs | Tenant | Integration sync job records |
| media_assets | Tenant | Media metadata only; no binary storage |
| audit_logs | Platform/Tenant | Audit event records |
| outbox_events | Platform/Tenant | Durable event metadata |
| background_jobs | Platform/Tenant | Background job records only; no worker engine |

Tenant-owned documents carry an ObjectId `tenantId`. Tenant authorization and enforcement are deliberately implemented in Phase 6, not in this phase.

## Validation and indexing
- Collection validators enforce baseline BSON types and required structural fields.
- Unique indexes protect normalized user email, tenant slug, store hostname, tenant-scoped membership, product/category keys, order numbers, payment references, and idempotency keys.
- Query indexes cover common tenant-scoped lookup and time/status access paths.
- Session expiry metadata has a TTL index; actual session issuance/revocation behavior belongs to Phase 4.
- Index setup is idempotent and does not remove existing indexes.

## Data conventions
- Store money as integer minor units (BDT poisha) plus currency code; avoid floating-point arithmetic.
- Store timestamps in UTC.
- Keep historical order snapshots independent of later product/customer edits.
- Do not store media binaries in MongoDB.
- Keep document size below MongoDB's 16 MB document limit.
