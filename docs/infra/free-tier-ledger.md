# Free-Tier Ledger — Aetherica

Snapshot: 2026-12-06. Treat provider limits as provisional until re-verified in the provider
dashboard; plans change. The canonical ownership map and secret-name inventory are in
`docs/infra/service-ownership.md`. This ledger records roles, ceilings and guardrails only.

| Provider | Role | Current status | Guardrail / caveat |
|---|---|---|---|
| GitHub `aetherica/x` | Canonical source, CI, release evidence | Active; `main` is the only long-lived branch policy | No paid runners; no project branches without owner authorization |
| Cloudflare Workers `x` / `rigorx-mcp` | Production runtime, MCP/OAuth origin, front door | Active production; release is manual and environment-gated | Workers Free ceiling 100,000 requests/day and 10 ms CPU/request; no paid add-ons |
| Cloudflare D1 `ACCOUNTS_DB` | Production account/identity registry | Active; `aetherica-accounts` | D1 Free row read/write quotas; bounded, indexed queries only |
| Cloudflare KV `OAUTH_KV` | OAuth clients/grants/tokens | Active; `rigorx-mcp-oauth` | Tokens stored as hashes; not copied to another host |
| Cloudflare Durable Objects `OWNER_RUNS` | Per-owner run/memory state | Active; class `OwnerRuns`, SQLite migration `v1` | Preserve namespace/class identity; SQLite-backed storage limits |
| App quotas (`wrangler.jsonc`) | Per-owner product limits | 2,000 calls/day, 100 runs/day, 500 stored runs, 120 burst/min, 200 fetches/day | Must stay below provider free ceilings; enforced by `tests/test_zero_cost_policy.py` |
| Render Free `x` | Staging / compatibility runtime | Staging only | Sleeps after 15 minutes idle; ephemeral disk; no uptime pings; keep `STORAGE=postgres` |
| Supabase `rigor.x` | Persistent staging Postgres | Staging only; private schema `rigorx_private` | 500 MB free database; limited active projects; can pause; never sole production store |
| Vercel | Optional previews only | Parked for production; not the canonical origin | Hobby only; no paid integrations; no production deploy |
| Railway | Optional experiment | Parked; current deployment failed | No failover or production dependency without a tested zero-cost plan |
| Google / GitHub OAuth | Identity providers | Existing integrations | OAuth only; do not enable unrelated paid APIs |
| OpenAI ChatGPT OAuth | Optional identity provider | Optional; not required | Separate from OpenAI API inference |
| External model inference | Host model (Claude/ChatGPT) | No API budget | No `OPENAI_API_KEY` requirement; no inference billing enablement |

Before provisioning any resource, verify the free plan, card requirement, quotas, idle/pause
behavior and billing. Owner approval is required for anything chargeable.
