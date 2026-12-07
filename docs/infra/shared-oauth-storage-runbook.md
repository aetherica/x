# Shared OAuth and account storage runbook (Cloudflare Worker + Render Node)

## What this is

The Cloudflare Worker and the Render Node runtime now use the **same Supabase Postgres database**
for OAuth clients, grants, tokens, sign-in/session state and the account registry:

- Supabase project: `jlobzwneufhzgpdszsau`
- Schema: `rigorx_private`
- Tables: `kv` (OAuth clients, grants, tokens and page/session state), `accounts`, `identities`
- Render already connects to this database through
  `aws-1-ap-southeast-1.pooler.supabase.com:5432` (session pooler). Use that same project and role.
  Do not create a second database for the Worker.

Owner-run data does **not** move:

- Cloudflare keeps each owner's runs and memory in the existing Durable Object (`OWNER_RUNS`).
- Render keeps owner snapshots in the existing `rigorx_private.owners` / `owner_tombstones` tables.
- No owner data is copied, deleted or rewritten by this change.

The Worker has no independent KV or D1 fallback for OAuth or account identity. If the shared
database is unavailable, the Worker fails closed (`503`) instead of creating a split brain.

## Prerequisites

1. The database already has schema `rigorx_private` and migrations 1 and 2. Render created them.
   Verify without printing data:
   ```sh
   # From the repository root, with DATABASE_URL set to the session-pooler URL.
   node --import ./deploy/node/register.mjs --experimental-strip-types deploy/node/migrate.ts
   ```
   The command is idempotent. It refuses a missing, changed or newer schema.
2. The account registry tables are currently empty (`accounts` and `identities` have 0 rows).
   No account data migration is needed. The OAuth KV migration below only copies the legacy
   Cloudflare KV namespace into `rigorx_private.kv`.
3. The database password and connection string are secrets. Never put them in this file, in
   `wrangler.jsonc`, in logs or in a shell history that is shared.

## Database role and grants

Use the **same role Render uses** (the schema owner). That role owns the tables and therefore
bypasses the row-level security policies that the migration enables.

If you must create a separate Worker role, grant only what the adapter needs:

```sql
GRANT USAGE ON SCHEMA rigorx_private TO rigorx_worker;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON rigorx_private.kv, rigorx_private.accounts, rigorx_private.identities
  TO rigorx_worker;
-- The migration enables RLS with no policies. A non-owner role must be able to bypass RLS,
-- or it must own the tables. Prefer making the role the table owner.
ALTER TABLE rigorx_private.kv OWNER TO rigorx_worker;
ALTER TABLE rigorx_private.accounts OWNER TO rigorx_worker;
ALTER TABLE rigorx_private.identities OWNER TO rigorx_worker;
```

Do **not** grant access to Supabase's `anon`, `authenticated` or `service_role` roles. The
migrations revoke them, the schema is private, and RLS has no policies.

Use the session pooler on port `5432`. The transaction pooler on port `6543` is not supported:
the adapter needs session state for multi-statement transactions and advisory locks.

## Hyperdrive binding (cache disabled)

Create a Hyperdrive configuration for the same database with query caching **disabled**. OAuth
grants and tokens are read-after-write data; Hyperdrive does not invalidate cached reads on write,
so caching them is unsafe.

```sh
cd deploy/cloudflare-ts
npx wrangler hyperdrive create rigorx-shared-oauth \
  --connection-string="postgres://postgres.jlobzwneufhzgpdszsau:<password>@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres" \
  --caching-disabled
```

Copy the returned configuration id into `wrangler.jsonc`, replacing the placeholder
`00000000-0000-0000-0000-000000000000` in the `HYPERDRIVE` binding. Then confirm caching is off:

```sh
npx wrangler hyperdrive get <configuration-id>
# or, if it was created with caching on:
npx wrangler hyperdrive update <configuration-id> --caching-disabled
```

The binding is already declared:

```jsonc
"hyperdrive": [
  { "binding": "HYPERDRIVE", "id": "<replace-with-real-id>" }
]
```

`nodejs_compat` and `global_fetch_strictly_public` remain enabled. Do not remove
`global_fetch_strictly_public`: it is required for the OAuth provider's Client ID Metadata
Documents and for the existing SSRF protections.

## Legacy KV migration

The existing Cloudflare KV namespace `2c84dcf183d041bbb7dd8f98a4f4b1ad` (bound as
`LEGACY_OAUTH_KV`) is copied into `rigorx_private.kv` on the first Worker request after deploy.

- The migration is idempotent and transactional. It takes a Postgres advisory transaction lock,
  copies every key with its exact text value, metadata and absolute expiration (including TTLs
  below 60 seconds), then commits the marker
  `__rigorx_internal__:oauth_kv_legacy_migrated:v1` in the same transaction.
- A second run, another isolate or a later deploy sees the marker and does nothing.
- If the migration fails, the transaction rolls back and the Worker returns `503`. It does not
  fall back to the legacy KV.
- The migration never logs or emits key names or values. It logs only counts.
- `OAUTH_KV` and `ACCOUNTS_DB` remain declared for rollback, but the Worker does not use them for
  auth after the shared adapter is enabled.

Verify the migration without reading values:

```sql
SELECT count(*) FROM rigorx_private.kv;
SELECT key, expiration
  FROM rigorx_private.kv
 WHERE key = '__rigorx_internal__:oauth_kv_legacy_migrated:v1';
```

Do not `SELECT value` in shared terminals or logs.

After the marker is committed, remove the `LEGACY_OAUTH_KV` binding from `wrangler.jsonc`. If the
binding is removed before the marker exists, the Worker fails closed with `503` and a clear
migration-marker error.

## Deploy and verify

```sh
cd deploy/cloudflare-ts
npm ci --no-audit --no-fund
npm run typecheck
PG_TEST_URL=postgres://... npm test        # PostgreSQL tests; use a disposable database
npx wrangler deploy --dry-run              # bundle check; no deployment
```

After the real deployment (owner action, not part of this runbook's local checks):

1. `GET /health` returns `200`.
2. `POST /mcp` without a token still returns `401` with the existing `resource_metadata` pointer.
3. `GET /.well-known/oauth-authorization-server` still advertises the existing issuer origin and
   endpoints (`/authorize`, `/token`, `/register`). The issuer origin is unchanged.
4. A signed-in client can call `rigorx_profile`; existing ChatGPT/Claude grants continue to work
   because their KV rows were copied with the same keys and values.
5. Render starts normally and continues to use the same Supabase database.

## Rollback

The old `OAUTH_KV` and D1 `ACCOUNTS_DB` bindings are still declared. To roll back the Worker,
deploy the previous Worker version. This restores the old storage path.

Rollback is **not zero-loss**: OAuth clients, grants and tokens created after the switch exist
only in Postgres. They will not appear in the legacy KV namespace. Do not delete Postgres rows
during rollback. Re-running the migration later is safe; it is idempotent and will not overwrite
the marker.

## Failover limits (do not claim DB-outage HA)

- Supabase Postgres is a **shared dependency**. If the project is paused, unreachable or out of
  quota, the Cloudflare Worker cannot authenticate OAuth or read the account registry, and the
  Render runtime cannot authenticate either. Both fail closed.
- Owner-run data remains in Cloudflare Durable Objects and Render's Postgres owner snapshots, but
  it is not reachable through `/mcp` without authentication. This is not an active-active database
  outage solution.
- Hyperdrive caching is disabled, so there is no stale-read fallback and no cached auth path.
- There is deliberately no independent Cloudflare KV/D1 auth path. Independent stores would split
  grants, tokens and accounts across runtimes, which is unsafe.

## Security properties preserved

- OAuth issuer origin and endpoints are unchanged.
- `global_fetch_strictly_public` and the existing SSRF/DNS guards are unchanged.
- The private schema keeps RLS enabled with no policies; API roles have no access.
- OAuth values and the database connection string are never logged by the migration or adapter.
- Account deletion on Render continues to remove that account's `grant:<user>:*` and
  `token:<user>:*` rows from the same shared `kv` table.

## Tests that cover this change

- `deploy/cloudflare-ts/test/pg-worker.test.ts`: KV expiry/list/cursor conformance, account SQL
  translation and CRUD, both adapters targeting `rigorx_private`, no cache option for auth reads,
  fail-closed missing `HYPERDRIVE`, legacy KV migration exact-value/metadata/TTL and idempotency,
  and no `node:fs`/`node:sqlite` imports in the Worker adapter source.
- `deploy/node/test/*.test.ts`: the existing Node KV/account/owner tests, now running against the
  shared implementation.
