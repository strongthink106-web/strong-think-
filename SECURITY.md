# Security Baseline

Status: Phase 1 baseline. A production security review is required before launch.

## Secret handling

- Commit only .env.example with blank placeholders.
- Keep .env, access/refresh tokens, API keys, passwords, signing keys and database URIs out of Git.
- Store production secrets only in the hosting provider's secret manager.
- Rotate exposed credentials immediately; deleting a secret from the latest commit does not remove it from Git history.
- Never print secrets in logs, error responses or client-side bundles.

## Identity and sessions (planned)

- Hash passwords with a modern password-hashing algorithm, unique salts and suitable work factors.
- Hash OTPs and session tokens at rest; enforce expiry, attempt limits, resend cooldown and single-use verification.
- Use Secure, HttpOnly, SameSite cookies over HTTPS; implement CSRF protection where required.
- Rate-limit authentication and public write endpoints; monitor abuse and provide safe account recovery.

## Tenant authorization (critical)

- Resolve tenant from a verified hostname and server-side store registry.
- Verify user membership and role for every protected request.
- Never trust a tenant ID supplied in URL, body, query, header or local storage as authorization.
- Scope database queries, object paths, cache keys, job payloads and provider mappings to the authorized tenant.
- Platform owner actions require explicit platform permissions and immutable audit records.
- Add negative tests proving tenant A cannot read, change, delete, export or infer tenant B data.

## Input, output and files

- Validate request bodies and query parameters against explicit schemas.
- Recalculate prices, charges and inventory on the server.
- Use safe output encoding and a restrictive content security policy appropriate to each application surface.
- Validate uploads by size, allowed MIME type and file signature; generate object keys server-side.
- Never execute customer-provided HTML or JavaScript in the theme editor.

## Data protection and operations

- Encrypt network traffic; restrict database network access and use least-privilege database users.
- Encrypt integration tokens at rest and request only necessary OAuth scopes.
- Maintain security audit logs without secrets or unnecessary personal data.
- Define backups, retention, deletion and export policies; test restores.
- Monitor dependencies and apply security updates through reviewed changes.

## Phase 1 controls implemented

- .env is ignored by Git while .env.example is allowed.
- Configuration validates environment and port before binding.
- Bootstrap responses include anti-sniffing, framing, referrer and permissions headers.
- /readyz does not claim readiness before a real database check exists.

These controls do not make the application production-secure by themselves.
