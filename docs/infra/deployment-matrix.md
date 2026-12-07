# Deployment matrix and release contract

Snapshot: 2026-12-07 (Asia/Dhaka). GitHub `aetherica/x` `main` is the sole source of truth.
The machine-readable contract is [`deploy/release-manifest.json`](../../deploy/release-manifest.json);
`deploy/scripts/verify-release-manifest.mjs` validates it and can report live version evidence.

## Roles

| Provider | Role | Runtime | Source | Deploy path | HTTP MCP | Browser MCP |
|---|---|---|---|---|---|---|
| Cloudflare Worker `x` | Production front door | Cloudflare Worker | `main` | Manual, environment-gated | `/mcp` only | No |
| Cloudflare Worker `rigorx-mcp` | Production RIGOR-X control plane and OAuth authority | Cloudflare Worker | `main` | Manual, environment-gated | `/mcp` only | No |
| Render service `x` (`srv-dc4lshbl550s739r9580`) | Compatibility/staging Node runtime | Docker `deploy/node/Dockerfile` | `main` | Auto on `main` | `/mcp` and `/browser-mcp` when enabled | Yes, default-off; one process and single-process SQLite |
| Render `x-staging-runtime` | Divergent staging service | Docker | `staging` | Auto on `staging` | Not canonical | Not canonical |
| Render `aetherica-browser-mcp-rc` (`srv-dc5ippsipgvc73chdelg`) | Legacy release-candidate duplicate | Docker | `main` | Auto on `main` | Not canonical | Legacy; retirement needs owner decision |
| Vercel project `x` (`prj_4tg8cUUUSPcwa519iiZUoK6FCNdZ`) | Synchronized ingress proxy; **not** an independent runtime or failover | Vercel Node ingress, root `browser/` | `main` | Auto on `main` | Proxies `/mcp` to Cloudflare | Proxies `/browser-mcp` to Render |

Cloudflare remains the production control plane. Render is compatibility/staging only and is not a
second production authority. The Browser MCP token audience (`/browser-mcp`, `browser:access` plus
per-operation scopes) is not interchangeable with the RIGOR-X `/mcp` audience. Do not copy OAuth
clients, grants or tokens between hosts.

## OAuth and owner-storage boundaries

- Cloudflare owns the production RIGOR-X `/mcp` issuer and its Durable Object owner snapshots.
- Render owns its own `/mcp` and `/browser-mcp` issuer. Its owner snapshots use `PgOwnerStore`
  (PostgreSQL) or the local SQLite store; they are not the Cloudflare Durable Object snapshots.
- The shared PostgreSQL OAuth KV and account tables (landed in `ae233c07`) let Cloudflare and
  Render share token/account records. **They do not share owner snapshots**: Cloudflare remains
  Durable Object based and Render/Vercel remain `PgOwnerStore` based. Sharing KV is not a claim of
  runtime, session, owner-snapshot or deployment parity.
- Sharing KV also does **not** make tokens cross-host compatible. OAuth token validation enforces
  the exact protected-resource audience. A Cloudflare `/mcp` token is not valid for Render
  `/browser-mcp`, and a Render `/browser-mcp` token is not valid for Cloudflare `/mcp`.
- Render Browser MCP remains a separate resource until the Cloudflare auth server declares the
  canonical Cloudflare `/browser-mcp` resource and Render can run resource-only with that audience.
  Do not describe Render Browser MCP as synchronized with Cloudflare merely because PostgreSQL KV
  is shared.

## Vercel ingress proxy

Vercel is a **synchronized ingress**, not a synchronized runtime, independent MCP server or
failover. `browser/api/ingress.ts` is a tightly allowlisted Node reverse proxy configured by
`browser/vercel.json`; the Vercel project root stays `browser/` and its SSO protection stays
enabled. The proxy has no database, no OAuth client, no token store and no owner store.

| Public path | Upstream | Methods |
|---|---|---|
| `/mcp` | `https://x.aetherica.workers.dev/mcp` | POST, GET, DELETE, OPTIONS |
| `/.well-known/oauth-protected-resource/mcp` | `https://x.aetherica.workers.dev/.well-known/oauth-protected-resource/mcp` | GET, HEAD, OPTIONS |
| `/browser-mcp` | `https://x-8xah.onrender.com/browser-mcp` | POST, GET, DELETE, OPTIONS |
| `/.well-known/oauth-protected-resource/browser-mcp` | `https://x-8xah.onrender.com/.well-known/oauth-protected-resource/browser-mcp` | GET, HEAD, OPTIONS |
| `/health`, `/version` | Aggregated read-only probes of both upstreams | GET, HEAD |

The handler forwards only `Authorization`, `Content-Type`, `Accept`, MCP protocol/session headers
and request bodies. It strips cookies, `Host`, forwarding headers and hop-by-hop headers. It streams
request and response bodies, preserves upstream `401 WWW-Authenticate` challenges and OAuth
protected-resource metadata exactly, and never proxies `/authorize`, `/token`, `/register`, account
routes or arbitrary paths. Query strings cannot change the upstream origin, and absolute-form or
network-path request targets are rejected.

The ingress does not weaken or replace upstream OAuth. Clients still authorize directly with the
Cloudflare issuer for `/mcp` and the Render issuer for `/browser-mcp`. Vercel's SSO remains in
front of the deployment until the ingress is tested and an owner approves any change. A READY
Vercel build is not evidence that the proxy is live or that either upstream accepted a real OAuth
client.

## Live evidence at this audit

Read-only checks on 2026-12-07:

- GitHub `main` audit base: `3bb7de5a70aae78f72913b2c5fda805081bb8658`. Subsequent commits
  `ae233c07` and `8a3ebd96` added shared storage and PostgreSQL-backed parity coverage.
- Render `https://x-8xah.onrender.com`: `/health` 200; `/version` reported server `0.4.1`,
  engine protocol `2.0.0`, gate `2.1.0`, tag `3bb7de5a70aa`. OAuth metadata issuer is the Render
  origin and protected resources are `/mcp` and `/browser-mcp`.
- Cloudflare `https://x.aetherica.workers.dev`: `/health` 200; `/version` reported tag
  `3e2d74087bdc` (behind `main`). OAuth metadata issuer is the Cloudflare origin and the only
  protected resource is `/mcp`. Browser MCP metadata is absent, as required.
- Vercel project `x`: latest audited production deployment is READY on `3bb7de5`, but `/`, `/health`,
  `/browser-mcp` and OAuth metadata returned HTTP 500. Build logs selected `browser/server.ts` as the
  root entrypoint and skipped TypeScript typechecking because TypeScript was not installed. The
  ingress code in this repository is newer than that deployment and has not been verified on Vercel.
  SSO protection covers every non-custom domain and must remain unchanged.

The current Render/Cloudflare origins are distinct OAuth issuers. The live Cloudflare deployment is
stale relative to `main`; remediation requires the manual production release, not a new branch or
an ad-hoc deploy.

## Release and evidence commands

Validate the contract offline (no network, no secrets):

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json
```

Report live commit/version evidence without deploying:

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json --live \
  --expected-sha "$(git rev-parse HEAD)" --summary /tmp/deployment-evidence.md
```

CI workflow changes are intentionally not part of this change; the existing workflows continue to
run as before. Do not modify `.github/workflows` while the separate workflow task is in progress.

## Remaining blockers

- Cloudflare `x` and `rigorx-mcp` are behind `main`; a manual production release is required.
- Render `x-staging-runtime` is on a divergent `staging` branch; do not merge or promote it.
- The legacy Render `aetherica-browser-mcp-rc` service needs an owner retirement decision.
- Browser MCP provider egress (public IPv4 success plus private, loopback, link-local, metadata,
  reserved and IPv6 denial) still requires operator proxy evidence.
- Live OAuth client acceptance and a real browser navigation/screenshot/interaction smoke test
  remain pending.
- Vercel ingress routing, SSO behavior, streaming duration and upstream OAuth acceptance must be
  tested on a preview deployment before it is described as a live endpoint. The ingress is not a
  runtime or failover and does not synchronize owner snapshots or browser sessions.
- Render Browser MCP synchronization is blocked on a canonical Cloudflare `/browser-mcp` resource
  and a resource-only Render deployment bound to that audience.
