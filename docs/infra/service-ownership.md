# Service ownership, secret inventory and zero-cost ceilings

Snapshot: 2026-12-06 (Asia/Dhaka). Canonical reference for issue #17. It records service
responsibilities, secret **names** and hard free-tier ceilings only. Never add secret values,
OAuth tokens, account identifiers or production data to this file or to any issue/PR/log.

## 1. Production control plane (single source of truth)

| Concern | Primary owner | Explicit boundary |
|---|---|---|
| Source and change history | GitHub `aetherica/x` (`main`) | One canonical repository; no project branches without owner authorization |
| CI and release evidence | GitHub Actions | CI owns no production state; production deploy is manual and environment-gated |
| Production runtime and public origin | Cloudflare Worker `x` | Keep `https://x.aetherica.workers.dev`; front door only |
| MCP/OAuth/control plane | Cloudflare Worker `rigorx-mcp` | `deploy/cloudflare-ts`; do not fork production logic |
| Front door routing | `x` service binding `APP` → `rigorx-mcp` | Keep the service binding; `LAB` → `rigorx-lab` is the invitation-only `/ai` surface |
| Account identity registry | Shared Supabase Postgres `rigorx_private.accounts` / `identities` (Hyperdrive on Cloudflare, session pooler on Render) | Production authority for accounts and linked identities. D1 `ACCOUNTS_DB` remains declared for rollback only. |
| OAuth clients/grants/tokens | Shared Supabase Postgres `rigorx_private.kv` (Hyperdrive on Cloudflare, session pooler on Render) | Tokens stored as hashes; shared OAuth/session state, never copied between stores. Legacy KV `OAUTH_KV` is a one-time migration source and rollback path only. |
| Per-owner run state | Durable Object `OWNER_RUNS` class `OwnerRuns` | SQLite-backed, migration tag `v1`; preserve namespace and class identity. Render owner snapshots remain separate and are not shared. |
| Staging / portable runtime | Render Free Node service `x` | Staging, gated Browser MCP resource and compatibility only; never a second production authority |
| Shared auth/account database | Supabase Postgres `rigor.x`, private schema `rigorx_private` | Shared durable OAuth/account state for Cloudflare and Render. Owner snapshots stay separate. A database outage fails both hosts closed; this is not active-active HA. |
| Identity providers | Google OAuth and GitHub OAuth | Existing integrations; ChatGPT/OpenAI OAuth is optional and separate from API inference |
| External model inference | Host model (Claude/ChatGPT) calling MCP | No mandatory OpenAI API key or paid inference in the product path |
| Railway and Vercel | Parked / ingress only | No production dependency; no paid plan or resource without owner approval. Vercel's `browser/api/ingress.ts` is an allowlisted reverse proxy to the Cloudflare and Render issuers, not an independent MCP runtime or owner store; SSO stays enabled. `deploy/scripts/verify-vercel-ingress.mjs` is a read-only verifier. See [Deployment matrix](deployment-matrix.md) and the [Vercel ingress runbook](vercel-ingress-runbook.md). |

## 2. Secret-name inventory (names only)

Never print values. A secret is created or rotated only by the owner.

**GitHub Actions `production` environment:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`HYPERDRIVE_ID`. The `cloudflare-production-release.yml` workflow reads them after the verify job
and the `production` environment gate. `HYPERDRIVE_ID` is the caching-disabled Hyperdrive
configuration for the shared Supabase database; the deploy fails fast while the committed binding
is still the placeholder.

**Other GitHub Actions secrets:** `STAGING_DATABASE_URL`, `STAGING_DATABASE_CA_CERT`.
**GitHub Actions variable:** `AGE_BACKUP_RECIPIENT` (public age recipient, not a secret value).

**Cloudflare Worker `rigorx-mcp` runtime:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`; optional `OPENAI_CLIENT_ID`, `OPENAI_CLIENT_SECRET`.

**Render Node staging runtime:** `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`DATABASE_URL`, `DATABASE_CA_CERT`, `OWNER_KEY_SECRET`; `OWNER_KEY_SECRET_PREVIOUS` only during a
reviewed rotation. Optional Browser MCP provider values stay disabled by default:
`HYPERBROWSER_API_KEY`, `HYPERBROWSER_PROXY_SERVER`, `HYPERBROWSER_PROXY_USERNAME`,
`HYPERBROWSER_PROXY_PASSWORD`.

**Browser MCP configuration (not secrets):** `AETHERICA_BROWSER_MCP_ENABLED` (code default
`false`; the live Render service advertises `/browser-mcp`, so it is explicitly enabled there as a
gated resource), `AETHERICA_BROWSER_PROVIDER_ORDER`, `AETHERICA_BROWSER_EGRESS_MODE`,
`AETHERICA_BROWSER_PROVIDER_EGRESS`, `AETHERICA_BROWSER_REPLICAS` (must be `1`),
`WEB_CONCURRENCY` (must be `1` when Browser MCP is enabled). Vercel's
`AETHERICA_INGRESS_PROBE_RENDER` (default `false`) controls whether the ingress health report wakes
the free Render service; it never changes proxying.

**Vercel verification (optional, not a production secret):** `VERCEL_AUTOMATION_BYPASS_SECRET` is
a Vercel Deployment Protection bypass value used only by the read-only
`deploy/scripts/verify-vercel-ingress.mjs` check or an equivalent authenticated session. It is not
a runtime dependency, is never committed, and is never printed by the verifier. The Vercel project
holds no OAuth client, token, owner store or Browser activation secret.

## 3. Zero-cost ceilings (hard limits, not targets)

Verify current provider limits before changing a quota; providers can revise plans.

| Provider | Ceiling that matters | Operational rule |
|---|---|---|
| Cloudflare Workers Free | 100,000 requests/day; 10 ms CPU/request | Keep app quotas below this; no synthetic uptime traffic |
| Cloudflare D1 Free | Row read/write quotas | Bounded, indexed queries; no synthetic writes |
| Cloudflare Durable Objects | SQLite-backed storage limits | Preserve owner isolation and class identity |
| App quotas (`wrangler.jsonc`) | 2,000 calls/day, 100 runs/day, 500 stored runs, 120 burst/minute, 200 fetches/day | These must remain below the provider free ceilings; enforced by `tests/test_zero_cost_policy.py` |
| Render Free | Sleeps after 15 minutes idle; ephemeral disk | Staging, gated Browser MCP and compatibility only; no uptime pings; keep Postgres persistence |
| Supabase Free | 500 MB database; limited active projects; can pause | Shared OAuth/account state is a production auth dependency; monitor pause/size. A pause fails both hosts closed; no split-brain fallback. Owner snapshots remain staging-only. |
| Railway Free | Small allowance; current deployment failed | Parked; no failover without a tested zero-cost plan |
| Vercel Hobby | Not connected to the canonical production origin | Optional previews only; not a production target |
| Model inference | Usage-billed | No API billing enablement; host model runs MCP tools |

Official references to re-verify: Cloudflare Workers, D1 and Durable Objects limits/pricing;
Render free services; Supabase pricing; Railway pricing; Vercel limits. Links are recorded in
`docs/infra/free-tier-playground.md`.

## 4. Change control

- Do not run migrations, resets, seed, schema push, restore, delete, rename or secret rotation as a
  diagnostic.
- Preserve Worker names `x` and `rigorx-mcp`, the `APP` service binding, D1/KV/DO bindings and IDs,
  the Durable Object class and migration tag, OAuth state, account identities and production data.
- Production release only through `.github/workflows/cloudflare-production-release.yml`, on the
  exact `main` SHA, with the provenance guard in `deploy/cloudflare-ts/scripts/deploy.mjs`.
- No direct `wrangler deploy` to production outside that workflow. No ad-hoc uploads.
- Rollback is a redeploy of the prior tagged Worker version. Record SHA, Worker version and traffic
  in the release issue and `CHANGELOG.md`.

## 5. Deployment-drift reconciliation

Observed on 2026-12-06 before the release in this work cycle: the live `/version` response reported
`worker_version_tag` `8ef658efdf57` (Worker version id `63780bf9-bb24-43e4-858f-9725fd110131`,
timestamp `2026-11-29T16:30:00Z`), while GitHub `main` was then
`e90b633f26e808c3008effc77928ebdfc3105311` (later merged to `8aabd506f4223755b55c33f1960e9c2bb16cc190`
with the 0.4.1 version alignment before this release). The drift is explained by the last successful
manual production release (run `46284283192`, 2026-11-29, SHA
`8ef658efdf5787a3fb38eb87c01851e6a20e451a`) not being rerun after later `main` commits. It is not
evidence of an unreviewed Worker Builds upload: the `/version` tag matches that release commit. A
fresh release on the exact current `main` SHA is the remediation.
