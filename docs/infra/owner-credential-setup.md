# Owner credential setup: WP1–WP4

**Never paste credentials into ChatGPT, Claude, GitHub issues, commits, or logs.**

## GitHub secrets and variables
Secrets: https://github.com/aetherica/x/settings/secrets/actions
Add:
- `CLOUDFLARE_API_TOKEN` (account-scoped custom token, least privilege)
- `CLOUDFLARE_ACCOUNT_ID`
- `NEON_STAGING_DATABASE_URL` (staging Neon direct endpoint; used by the Neon migration workflow)
- `NEON_STAGING_DATABASE_CA_CERT` (only if the Neon project uses a private CA)
- `STAGING_DATABASE_URL` / `STAGING_DATABASE_CA_CERT` (only if the main-branch staging gate is used; point them at the same Neon direct endpoint)

Variable: https://github.com/aetherica/x/settings/variables/actions
- `AGE_BACKUP_RECIPIENT` = public age recipient (starts `age1...`)

## Cloudflare token
Create at https://dash.cloudflare.com/profile/api-tokens
Custom, scoped to Aetherica account:
- Workers Scripts: Edit
- D1: Edit (remote SQL export permission)
- Analytics: Read (WP3 quota integration remains pending verification)
No DNS permissions, no Global API Key. Save token in GitHub secret `CLOUDFLARE_API_TOKEN`.
Account ID: https://dash.cloudflare.com/ → select account → overview sidebar → Account ID.

## GitHub environments / approvals
https://github.com/aetherica/x/settings/environments
Create `production` with required reviewer = owner account.
Create `staging-migrations` with required reviewer = owner; allow the `staging` branch (the Neon workflow) and `main` (the optional main-branch gate).

## Staging database (Neon)
Render service environment: https://dashboard.render.com/web/srv-dc4lshbl550s739r9580/env
Neon console: https://console.neon.tech/ (staging project)
Use the **direct** endpoint for migrations: `migrate.ts` takes a session-level advisory lock, which a
transaction pooler does not preserve. Use the **pooled** (`-pooler`) endpoint for the server. Both
use port 5432 and `sslmode=require`.
Neon uses a publicly trusted CA, so `NEON_STAGING_DATABASE_CA_CERT` is normally unnecessary; set it
only if the project uses a private CA. Keep certificate and hostname verification on. Use a
staging-only connection; do not edit existing service secrets. Put the verified direct string into
`NEON_STAGING_DATABASE_URL` (the `staging-migrations` Environment secret used by
`neon-staging-migrate.yml`).

## Google OAuth staging redirect
https://console.cloud.google.com/apis/credentials
Add redirect URI to staging OAuth client only:
`https://x-8xah.onrender.com/oauth/google/callback`
Do not touch production OAuth configuration.

## age key on Termux
```sh
pkg install age
age-keygen -o aetherica-backup-key.txt
```
Keep private key file offline. Copy only the printed public recipient line (`age1...`) to GitHub variable `AGE_BACKUP_RECIPIENT`. Do not upload private key.
Encrypted artifacts retained 7 days only; download and store ciphertext offline. Backup is not DR-ready until a restore test/checksum passes.

## Workflows
WP1 (manual production release, owner-gated): https://github.com/aetherica/x/actions/workflows/cloudflare-production-release.yml
WP2 (migration CI / optional owner-approved staging apply): https://github.com/aetherica/x/actions/workflows/staging-migration.yml
Neon staging migration (push to `staging`): https://github.com/aetherica/x/actions/workflows/neon-staging-migrate.yml
WP3 (six-hourly smoke): https://github.com/aetherica/x/actions/workflows/playground-smoke-quota.yml
WP4 (nightly encrypted backup): https://github.com/aetherica/x/actions/workflows/encrypted-backup.yml

## Gate status caveats
- WP1 is prepared, but token and Environment reviewer configuration are owner actions; do not launch production release without explicit approval.
- WP2 disposable migration CI is included. Live staging migration is manual and gated; Render auto-deploy currently is not held by this workflow.
- WP3 smoke probes are implemented. Cloudflare GraphQL quota analytics is not yet wired; it is explicitly not claiming usage figures.
- WP4 encrypts before artifact upload, but needs credentials and public age recipient. Restore validation is still required.
- No paid service/resource was activated.
