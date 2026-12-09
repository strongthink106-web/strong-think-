# Deployment Guide

Status: Phase 1 local bootstrap only. Production deployment has not been configured.

## Runtime

- Target Node.js 26 LTS; .nvmrc and .node-version are both set to 26.
- Use npm 10 or newer.
- Use npm ci with the committed lockfile when dependencies are introduced.

## Local development

1. Install Node.js 26 LTS and npm 10+.
2. Copy .env.example to .env.
3. Run npm run dev:api.
4. Visit http://localhost:3000/healthz.
5. Expect /readyz to return 503 until database integration and a real connection check exist.

## CI

GitHub Actions runs on pushes and pull requests targeting main. It installs with npm ci, performs syntax checks, runs automated tests and checks repository security/configuration invariants using Node.js 26.

## Production infrastructure (future; owner approval required)

The target design may use:
- A persistent Node.js host for API and worker.
- MongoDB Atlas for authoritative data.
- Cloudflare DNS/TLS for the main domain and wildcard subdomains.
- Cloudflare R2 or another reviewed object store for media.
- A transactional email provider for OTP and notifications.
- Google OAuth, Drive API and Sheets API for client-owned spreadsheet copies.

These are proposed components, not active services. Compare pricing, limits, data region, backups and free-tier restrictions before selecting providers. Do not enable a paid service or buy a domain without explicit owner approval.

## Production environment (future)

Expected categories include runtime settings, MongoDB credentials, session signing/encryption secrets, email credentials, object-storage credentials, Google OAuth credentials and trusted domain/origin configuration. Add only variables required by implemented features. Never commit actual values.

## Launch gates

- Deploy from a reviewed commit.
- Confirm health/readiness against real dependencies.
- Configure least-privilege DB access and backups.
- Configure main/wildcard DNS and valid TLS certificates.
- Verify tenant host routing and cross-tenant authorization.
- Run checkout, provider failure/retry and backup restore tests.
- Configure logs, metrics, alerts and incident contact.
