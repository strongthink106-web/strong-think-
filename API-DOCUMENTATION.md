# API Documentation — Phase 1 Bootstrap

Local base URL: http://localhost:3000

The current API process is a minimal liveness bootstrap. It is not the completed Mastermind Core API.

## GET /healthz

Returns HTTP 200 if the Node process can accept and answer an HTTP request.

Example response:

    {
      "status": "ok",
      "service": "strong-think-mastermind-api",
      "requestId": "generated-per-request"
    }

This endpoint does not prove database, queue, email or object-storage availability.

## GET /readyz

Returns HTTP 503 in Phase 1. The application deliberately does not claim readiness until a real database connection and required dependency checks are implemented.

Example response before database configuration:

    {
      "status": "not_ready",
      "service": "strong-think-mastermind-api",
      "checks": { "database": "not_configured" },
      "requestId": "generated-per-request"
    }

## Common response headers

- x-request-id: request correlation identifier.
- x-content-type-options: nosniff.
- x-frame-options: DENY.
- cache-control: no-store.
- Restrictive content-security-policy and permissions-policy headers.

## Error response

Unknown paths return HTTP 404 with a stable machine-readable error field and a request ID. Internal errors must not expose stack traces or secrets to clients.

## Planned API areas (not implemented)

- /auth/* — registration, OTP, login and sessions.
- /stores/* — store provisioning, hostname and settings.
- /themes/* — theme catalog and versioned editor configurations.
- /products/*, /inventory/*, /cart/*, /checkout/*, /orders/* — commerce.
- /integrations/google/* — OAuth, spreadsheet copy and sync status.
- /subscriptions/* — plan state and entitlements.
- /admin/* — platform owner controls with explicit platform authorization.

Every tenant-facing endpoint will derive tenant scope from trusted server-side context and enforce membership/role checks. The planned route list is not evidence those routes exist today.
