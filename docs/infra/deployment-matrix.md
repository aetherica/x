# Deployment matrix and release contract

Snapshot: 2026-12-07 (Asia/Dhaka). GitHub `aetherica/x` `main` is the sole source of truth.
The machine-readable contract is [`deploy/release-manifest.json`](../../deploy/release-manifest.json);
`deploy/scripts/verify-release-manifest.mjs` validates it and can report live version evidence.

## Canonical OAuth identity

There is exactly **one canonical OAuth issuer and core resource**:

| Field | Value |
|---|---|
| Canonical issuer | `https://x.aetherica.workers.dev` |
| Canonical core resource | `https://x.aetherica.workers.dev/mcp` |
| Canonical runtime | Cloudflare Worker `rigorx-mcp`, reached through front door `x` |
| Browser MCP | **Gated secondary resource**, not canonical |

The canonical issuer declares and serves only `/mcp`. Render Browser MCP is declared explicitly in
the manifest as a gated secondary resource with its own issuer
(`https://x-8xah.onrender.com`) and audience (`https://x-8xah.onrender.com/browser-mcp`).
Its tokens, owner snapshots and browser sessions are not interchangeable with Cloudflare. Cross-issuer
token validation is deliberately not implemented: the narrowest safe architecture is to keep the
Browser MCP audience separate and gated until an owner-approved resource-only design exists.

Vercel is an **ingress proxy only**. It has no OAuth issuer, no database, no token store and no
owner store. `/mcp` is proxied to the canonical Cloudflare resource; `/browser-mcp` is proxied to the
gated Render resource. A Vercel deployment is never a second issuer or failover.

## Roles

| Provider | Canonical role | Runtime | Source | Deploy path | HTTP MCP | Browser MCP |
|---|---|---|---|---|---|---|
| Cloudflare Worker `x` | Front door | Cloudflare Worker | `main` | Manual, environment-gated | `/mcp` only | No |
| Cloudflare Worker `rigorx-mcp` | **Canonical issuer and core resource** | Cloudflare Worker | `main` | Manual, environment-gated | `/mcp` only | No |
| Render service `x` (`srv-dc4lshbl550s739r9580`) | Gated Browser MCP resource + compatibility runtime | Docker `deploy/node/Dockerfile` | `main` | Auto on `main` | `/mcp` compatibility only | Yes, explicitly gated; separate issuer; one process and single-process SQLite |
| Render `x-staging-runtime` | Divergent staging | Docker | `staging` | Auto on `staging` | Not canonical | Not canonical |
| Render `aetherica-browser-mcp-rc` (`srv-dc5ippsipgvc73chdelg`) | Legacy duplicate | Docker | `main` | Auto on `main` | Not canonical | Legacy; retirement needs owner decision |
| Vercel project `x` (`prj_4tg8cUUUSPcwa519iiZUoK6FCNdZ`) | **Ingress only** | Vercel Node ingress, root `browser/` | `main` | Auto on `main` | Proxies `/mcp` to canonical Cloudflare | Proxies `/browser-mcp` to gated Render |

Cloudflare remains the production control plane. Render is compatibility/staging only and is not a
second production authority. The Browser MCP token audience (`/browser-mcp`, `browser:access` plus
per-operation scopes) is not interchangeable with the RIGOR-X `/mcp` audience. Do not copy OAuth
clients, grants or tokens between hosts.

## OAuth and owner-storage boundaries

- Cloudflare owns the canonical RIGOR-X `/mcp` issuer at `https://x.aetherica.workers.dev` and its
  Durable Object owner snapshots.
- The core Worker still has its `workers.dev` hostname enabled, so
  `https://rigorx-mcp.aetherica.workers.dev` also serves the Worker and advertises itself as a
  second issuer/resource. It is legacy, not canonical. Disabling it breaks connectors that still
  use that host, so it needs an owner decision rather than a silent removal.
- Render owns a separate gated `/browser-mcp` issuer plus a compatibility `/mcp` issuer. Its owner
  snapshots use `PgOwnerStore` (PostgreSQL) or the local SQLite store; they are not the Cloudflare
  Durable Object snapshots.
- The shared PostgreSQL OAuth KV and account tables let Cloudflare and Render share OAuth
  clients/grants/tokens and the account registry. **They do not share owner snapshots**: Cloudflare
  remains Durable Object based and Render remains `PgOwnerStore` based. Sharing KV is not a claim of
  runtime, session, owner-snapshot or deployment parity.
- Sharing KV also does **not** make tokens cross-host compatible. OAuth token validation enforces
  the exact protected-resource audience. A Cloudflare `/mcp` token is not valid for Render
  `/browser-mcp`, and a Render `/browser-mcp` token is not valid for Cloudflare `/mcp`.
- Render Browser MCP is explicitly declared as a **gated secondary resource** with its own issuer.
  It is not the canonical issuer, not a failover and not synchronized with Cloudflare. Do not
  describe it as synchronized merely because PostgreSQL KV is shared or its health endpoint is
  green.

## Vercel ingress proxy

Vercel is an **ingress proxy only**, not a runtime, issuer, independent MCP server or failover.
`browser/api/ingress.ts` is a tightly allowlisted Node reverse proxy configured by
`browser/vercel.json`; the Vercel project root stays `browser/` and its SSO protection stays
enabled. The proxy has no database, no OAuth client, no token store and no owner store.

| Public path | Upstream | Methods |
|---|---|---|
| `/mcp` | `https://x.aetherica.workers.dev/mcp` (canonical) | POST, GET, DELETE, OPTIONS |
| `/.well-known/oauth-protected-resource/mcp` | `https://x.aetherica.workers.dev/.well-known/oauth-protected-resource/mcp` | GET, HEAD, OPTIONS |
| `/browser-mcp` | `https://x-8xah.onrender.com/browser-mcp` (gated) | POST, GET, DELETE, OPTIONS |
| `/.well-known/oauth-protected-resource/browser-mcp` | `https://x-8xah.onrender.com/.well-known/oauth-protected-resource/browser-mcp` | GET, HEAD, OPTIONS |
| `/health`, `/version` | Release identity of the ingress plus read-only upstream probes | GET, HEAD |

The handler forwards only `Authorization`, `Content-Type`, `Accept`, MCP protocol/session headers
and request bodies. It strips cookies, `Host`, forwarding headers and hop-by-hop headers. It streams
request and response bodies, preserves upstream `401 WWW-Authenticate` challenges and OAuth
protected-resource metadata exactly, and never proxies `/authorize`, `/token`, `/register`, account
routes or arbitrary paths. Query strings cannot change the upstream origin, and absolute-form or
network-path request targets are rejected.

`/health` and `/version` return the Vercel commit (`VERCEL_GIT_COMMIT_SHA`), the canonical
Cloudflare issuer/resource, the gated Browser MCP issuer/resource, and `identity.synchronized`.
That field is `true` only when every probed host is healthy **and** reports the same 12-character
commit tag as the Vercel deployment. Green health alone is never reported as synchronization.
Render is not probed by default so a canonical `/mcp` request does not wake the free service; set
`AETHERICA_INGRESS_PROBE_RENDER=true` (or run the identity workflow with `include_staging`) to
include it. Canonical health stays `200` while Cloudflare is healthy even if the gated Render
resource is offline; that case is reported as `degraded: true`.

The ingress does not weaken or replace upstream OAuth. Clients still authorize directly with the
canonical Cloudflare issuer for `/mcp` and the separate Render issuer for `/browser-mcp`. Vercel's
SSO remains in front of the deployment until the ingress is tested and an owner approves any change.
A READY Vercel build is not evidence that the proxy is live or that either upstream accepted a real
OAuth client.

### Read-only ingress verification

`deploy/scripts/verify-vercel-ingress.mjs` checks an existing deployment without deploying or
mutating anything. It reads `/health`, `/version` and the canonical protected-resource metadata,
and optionally the gated Browser metadata plus one unauthenticated `POST /browser-mcp` that must
return `401`. It never sends an access token and never prints the optional Vercel automation-bypass
value. `browser/.env.example` records the only non-secret Vercel setting
(`AETHERICA_INGRESS_PROBE_RENDER`); the bypass value belongs only in a local shell or CI secret
store as `VERCEL_AUTOMATION_BYPASS_SECRET`.

```bash
node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)"
```

`--include-browser` is opt-in because it wakes the free Render service. A `PASS` proves the ingress
contract and identity response, not a completed OAuth client sign-in or a real browser session.
Full setup, activation boundaries and current owner actions are in the
[Vercel ingress runbook](vercel-ingress-runbook.md).

## Live evidence

Audit base was `7af2bccf14caa5c11e15781dd3e25a69fcd55447`; reconciliation commits are `fb279f9`
(canonical contract, ingress identity, release guards), `8072c06` (release verification
PostgreSQL), and `b038b77` (smoke tag assertion). Read-only checks on 2026-12-07 (UTC):

- Render `https://x-8xah.onrender.com`: `/health` 200; `/version` reported server `0.4.1`,
  engine protocol `2.0.0`, gate `2.1.0`, tag `b038b77d4fa2` (on `main`). OAuth metadata issuer is
  the Render origin; protected resources are `/mcp` and `/browser-mcp`. `/browser-mcp` returns `401`
  with `resource_metadata` pointing at the Render browser resource.
- Cloudflare `https://x.aetherica.workers.dev`: `/health` 200; `/version` reported tag
  `3e2d74087bdc` (behind `main`), version id `f07a3b96-25c4-4785-bf01-cf13b781c0c2`. OAuth metadata
  issuer is the Cloudflare origin and the only protected resource is `/mcp`. Browser MCP metadata is
  absent, as required. The Worker cannot be released on current `main` until the shared PostgreSQL
  Hyperdrive binding is configured: the committed `HYPERDRIVE` id is still the placeholder and the
  `rigorx_cf_worker` role is not activated.
- Legacy core host `https://rigorx-mcp.aetherica.workers.dev` is still reachable and advertises
  issuer `https://rigorx-mcp.aetherica.workers.dev`. It is a second live issuer, not the canonical
  identity. Disabling it is a breaking change for existing connectors and needs an owner decision.
- Vercel project `x`: GitHub deployment `8343465660` reports success for `b038b77d4fa2`. Its public
  URL (`https://x-bwuw38u1o-adrenalinaaurelia-7691.vercel.app`) returns `302 Protected by Vercel
  Authentication`, so automated probes cannot assert a live ingress identity without an owner
  bypass or a custom domain. The Vercel commit is reported by the code from
  `VERCEL_GIT_COMMIT_SHA`; a READY build is not evidence of a working proxy.

The verifier reports `Release identity synchronized: no` at this snapshot because the observed
Cloudflare tag `3e2d74087bdc` differs from main `b038b77d4fa2`. Cloudflare and Render health
endpoints are green; that is precisely why health alone is not used as a synchronization claim.

### 2026-12-08 read-only recheck

- Render `https://x-8xah.onrender.com`: `/health` and `/version` returned HTTP 200, tag
  `3cd608756b64`, matching `main` commit `3cd6087`.
- Cloudflare `https://x.aetherica.workers.dev`: `/health` and `/version` returned HTTP 200, tag
  `ad13c01c41d9`. Healthy, but behind current `main`.
- Vercel `https://x-lk6yxij5r-adrenalinaaurelia-7691.vercel.app` (GitHub deployment
  `8386472397`, commit `3cd608756b64`): the deployment reports success, but `/health` and
  `/version` return HTTP 401 `Protected by Vercel Authentication`. The older
  `https://x-bwuw38u1o-adrenalinaaurelia-7691.vercel.app` returns HTTP 302 to the same protection.
  The ingress is not verified from an unauthenticated client. Use
  `deploy/scripts/verify-vercel-ingress.mjs` with an owner-approved bypass value, or verify through
  an authenticated Vercel session.

## Release and evidence commands

Validate the contract offline (no network, no secrets):

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json
```

Report live commit/version evidence without deploying. `--strict` fails on real drift, not just on
health errors:

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json --live \
  --strict --expected-sha "$(git rev-parse HEAD)" --summary /tmp/deployment-evidence.md
```

To avoid waking the free Render service, skip it explicitly (the scheduled identity workflow does
this by default):

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json --live \
  --strict --expected-sha "$(git rev-parse HEAD)" --skip-provider render-runtime
```

The read-only `.github/workflows/deployment-identity.yml` workflow runs the strict check on a daily
schedule (canonical Cloudflare only) and on manual dispatch with optional `include_staging`. It
opens or updates one issue on drift. It does not deploy anything.

Verify an existing Vercel ingress deployment without deploying. The default scope is canonical
Cloudflare only; `--include-browser` also checks the gated Render resource and wakes the free
service:

```bash
node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)"
```

The read-only `.github/workflows/deployment-contract.yml` workflow runs the manifest validator,
the release-manifest tests and the Vercel ingress tests on changes to the deployment contract. It
has no deploy step and no secret input.

## Sign-in failure of 2026-12-07 (fixed in source, not deployed)

The Plugin's `rigorx` server declares `https://x.aetherica.workers.dev/mcp`, so ChatGPT's OAuth
discovery uses the canonical Cloudflare issuer; the separate `browser` server uses the Render
issuer. Every Google and GitHub sign-in on the Cloudflare issuer failed at the provider token
exchange: `providers.ts` fetched the token endpoint with `redirect: "error"`, which workerd rejects
("Invalid redirect value, must be one of \"follow\" or \"manual\"") unless the
`fetch_redirect_error` compatibility flag is set. The request never left the Worker, so the same
failure applied to both providers and no account was ever created (the shared
`rigorx_private.accounts`/`identities` tables are empty). The Node runtime accepts `"error"`, which
is why Render reached Google (`400 invalid_grant` for a forged code).

Fixed by fetching fixed provider endpoints with `redirect: "manual"` and rejecting a 3xx/opaque
redirect in code. Verified under `wrangler dev` with the production compatibility flags: before,
the callback logged `Invalid redirect value`; after, the same forged code produced
`Google token exchange failed (401 invalid_client ...)`. The fix is not live on Cloudflare until a
production release is possible; Render redeploys `main` automatically.

Provider-console state checked read-only: Google accepts both
`https://x.aetherica.workers.dev/oauth/google/callback` and
`https://x-8xah.onrender.com/oauth/google/callback` for the configured client (a deliberately wrong
`redirect_uri` is refused immediately, so acceptance proves registration). The GitHub OAuth app
(`client_id` `Ov23li…`) has one authorization callback URL; it cannot serve both hosts, and GitHub
validates it only after sign-in, so the registered value is not observable from outside. The Render
service has no `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`, so it offers Google sign-in only.

## Remaining blockers

- **Cloudflare release is blocked on shared storage configuration.** The committed `HYPERDRIVE`
  binding is the placeholder; `rigorx_cf_worker` is `NOLOGIN`; no Hyperdrive configuration exists.
  The approved release workflow now fails fast with an explicit message until an operator activates
  the role, creates a caching-disabled Hyperdrive configuration and sets the `HYPERDRIVE_ID`
  secret. Do not deploy the placeholder or fall back to split auth storage.
- Cloudflare `x` and `rigorx-mcp` are behind `main`; after the storage prerequisite, a manual
  production release on the exact `main` SHA is required.
- Vercel's public URL and SSO behavior are not available to automated checks. An owner bypass
  secret or a custom domain is required before the ingress can be reported as a verified live
  endpoint.
- Render `x-staging-runtime` is on a divergent `staging` branch; do not merge or promote it.
- The legacy Render `aetherica-browser-mcp-rc` service needs an owner retirement decision.
- Browser MCP provider egress (public IPv4 success plus private, loopback, link-local, metadata,
  reserved and IPv6 denial) still requires operator proxy evidence.
- Live OAuth client acceptance and a real browser navigation/screenshot/interaction smoke test
  remain pending.
- Render Browser MCP remains explicitly gated and is not synchronized with Cloudflare. Cross-issuer
  token validation is not implemented.
