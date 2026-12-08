# Vercel ingress runbook

Status: implemented in source and deployed as a read-only ingress. The production alias
`https://x-eight-pi.vercel.app` was verified on 2026-12-08 against `main` commit `304884e`.
GitHub `aetherica/x` `main` remains the sole source of truth, Cloudflare remains the front door
and canonical RIGOR-X issuer, and Render remains the gated Browser MCP runtime.

## Role and boundaries

Vercel is a **complementary ingress proxy**, not a second runtime, issuer, token store, owner store
or failover. It gives clients a stable alternate entry point to the existing upstream resources.

| Public path | Upstream | Purpose |
|---|---|---|
| `/mcp` | `https://x.aetherica.workers.dev/mcp` | Canonical RIGOR-X MCP resource |
| `/.well-known/oauth-protected-resource/mcp` | `https://x.aetherica.workers.dev` | Canonical resource metadata |
| `/browser-mcp` | `https://x-8xah.onrender.com/browser-mcp` | Gated Browser MCP resource |
| `/.well-known/oauth-protected-resource/browser-mcp` | `https://x-8xah.onrender.com` | Browser resource metadata |
| `/health`, `/version` | Local aggregate probes | Ingress identity and read-only upstream status |

The handler is `browser/api/ingress.ts`; the route contract is `browser/vercel.json`. It forwards
only allowlisted request headers and the four fixed resource paths. It never proxies `/authorize`,
`/token`, `/register`, account routes or arbitrary targets, and a query string cannot change the
upstream origin. Cookies, `Host`, forwarding headers and hop-by-hop headers are stripped.

Vercel has no database, OAuth client, token store, owner store or browser session. It cannot run
Firefox, GeckoDriver, Tor or the single-process SQLite session store. It does not make Render and
Cloudflare owner snapshots synchronized. Exact audience validation still applies: a Cloudflare
`/mcp` token is not valid for Render `/browser-mcp`, and the reverse is also true.

## What this does and does not enable

Enabled:

- A second HTTPS entry point to the same canonical Cloudflare `/mcp` resource.
- A second HTTPS entry point to the same gated Render `/browser-mcp` resource.
- Read-only `/health` and `/version` identity reporting, including the Vercel commit from
  `VERCEL_GIT_COMMIT_SHA`.
- Read-only verification of the ingress contract with `deploy/scripts/verify-vercel-ingress.mjs`.

Not enabled by Vercel:

- Hosting the Browser runtime, browser sessions or session storage.
- A second OAuth issuer or token audience.
- Browser tool activation. Activation remains the `BROWSER_GATEWAY_SECRET` operation on Render
  and Cloudflare described in
  [the unified Browser gateway document](../../engineering/ai-system/27-BROWSER-GATEWAY-UNIFIED-MCP.md).
- Automatic failover. Vercel proxies; it does not route around an unhealthy upstream.

## Owner setup

1. In Vercel, keep the project root directory at `browser/` and keep framework preset disabled
   (`"framework": null` in `browser/vercel.json`).
2. Keep Deployment Protection / Vercel Authentication enabled for preview deployments. Do not
   make preview deployments public just to simplify verification. Vercel's standard protection
   applies to preview URLs, not to the production alias; see "Deployment domain and SSO" below
   before treating the production alias as an end-user entry point.
3. Set `AETHERICA_INGRESS_PROBE_RENDER=false` in the Vercel project environment unless you accept
   that `/health` and `/version` will wake the free Render service. The default is already off.
4. For automated verification of a protected deployment, create **Protection Bypass for
   Automation** in the Vercel project settings and use the generated value only as the local or CI
   environment variable `VERCEL_AUTOMATION_BYPASS_SECRET`. Do not commit it, paste it into an
   issue, or put it in `browser/.env.example`.
5. Optional: attach a custom domain. The ingress still forwards to the fixed upstream origins;
   changing the Vercel host does not change either OAuth issuer.
6. Optional: verify the Vercel Hobby terms and limits for this use before relying on the deployment
   for anything beyond preview/verification. No paid Vercel resource is required by this
   repository.

## Verification

Offline contract checks (no network, no secrets):

```bash
node deploy/scripts/verify-release-manifest.mjs --manifest deploy/release-manifest.json
node --test deploy/test/*.test.mjs
node --no-warnings --experimental-strip-types --test browser/api/*.test.ts
```

Read-only live ingress check (canonical Cloudflare path only, does not wake Render):

```bash
node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)"
```

Protected deployment:

```bash
VERCEL_AUTOMATION_BYPASS_SECRET="<value-from-vercel-settings>" \
  node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)"
```

Include the gated Browser path (this wakes the free Render service and makes one unauthenticated
`POST /browser-mcp` that must return `401` with a `resource_metadata` challenge):

```bash
VERCEL_AUTOMATION_BYPASS_SECRET="<value-from-vercel-settings>" \
  node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)" \
  --include-browser
```

The verifier never sends an access token, never deploys, never mutates provider state and never
prints the bypass value. A `PASS` proves the ingress contract and identity response, not that a
real OAuth client completed a sign-in or that a browser session opened a page.

The same check is available from the read-only `Deployment identity` workflow. Dispatch it with
`vercel_url` set to the deployment origin; set `include_browser` only when you accept waking Render.
If the deployment is protected, store the bypass value as the repository secret
`VERCEL_AUTOMATION_BYPASS_SECRET`. The workflow does not deploy anything and the secret is never
printed.

## Observed read-only status (2026-12-08)

These are observations, not deployment claims:

- Vercel `https://x-eight-pi.vercel.app` (production alias, project `x`, commit `304884e`):
  `/health` and `/version` returned HTTP 200 from an unauthenticated client. The body reported
  `role: vercel-ingress`, `commit_sha: 304884e...`, `synchronized_runtime: false` and
  `identity.synchronized: false`. No custom domain is attached.
- Cloudflare `https://x.aetherica.workers.dev`: `/health` and `/version` returned HTTP 200 with tag
  `ad13c01c41d9`. It is healthy but six commits behind `main` and predates the Browser gateway
  code, so the canonical `/mcp` connector does not advertise Browser tools yet.
- Render `https://x-8xah.onrender.com`: `/health` and `/version` returned HTTP 200 with tag
  `304884e052c7`, matching `main`. Browser metadata returned HTTP 200 with resource
  `https://x-8xah.onrender.com/browser-mcp`, and an unauthenticated `POST /browser-mcp` returned
  HTTP 401 with a `resource_metadata` challenge.
- A stale `content-encoding` header was observed on proxied metadata responses: the ingress fetch
  decoded the upstream body but copied the upstream encoding, so a Node/undici client failed with
  `zstd: Unknown frame descriptor`. The ingress now requests `accept-encoding: identity` and
  drops `content-encoding`/`content-length` from proxied responses. Re-run the verifier after the
  Vercel redeploy to confirm the live result.

## Deployment domain and SSO

Vercel's standard Deployment Protection covers preview deployments; the production alias
`x-eight-pi.vercel.app` is reachable without Vercel Authentication. That public alias is what makes
an unauthenticated end-user entry point possible, and it exposes no data by itself: `/mcp` and
`/browser-mcp` return the upstream OAuth 401 challenge, and `/health`/`/version` are read-only
identity reports. To require authentication on the production host, attach a custom domain and
enable Vercel Authentication or an access policy for it; that is an owner DNS and auth decision.
Do not disable preview protection to make a probe green. If the owner instead enables protection
for all deployments, automated verification must supply `VERCEL_AUTOMATION_BYPASS_SECRET`.

## Remaining limitations and owner actions

- **Preview SSO blocks automated checks.** Preview deployments require Vercel Authentication.
  Either provide `VERCEL_AUTOMATION_BYPASS_SECRET` to the verifier or verify through an
  authenticated Vercel session. Do not disable SSO merely to make a probe green. The production
  alias is public by Vercel's standard policy; see "Deployment domain and SSO".
- **OAuth discovery still targets the upstream issuers.** Protected-resource metadata served
  through Vercel names the Cloudflare or Render origin, not the Vercel host. Clients must follow
  that metadata and authorize directly with the upstream issuer. A Vercel host cannot become the
  token audience without changing upstream issuer configuration, which this repository does not
  do.
- **Function duration is bounded.** Vercel Node functions are configured with `maxDuration: 60`.
  Long-lived MCP streaming responses can be cut off at that boundary. Render remains the runtime
  for browser sessions and long-lived work.
- **No Browser runtime on Vercel.** Browser sessions require the Render container, its egress
  controls and its single-process session store. Vercel only proxies `/browser-mcp`.
- **Activation is separate.** Browser tools stay unadvertised until the same
  `BROWSER_GATEWAY_SECRET` is installed on Render and Cloudflare. Vercel neither holds nor checks
  that secret. The deployed Cloudflare Worker is also behind `main` and does not yet contain the
  Browser gateway code, so a Cloudflare production deploy is required before the canonical `/mcp`
  connector can advertise Browser tools at all.
- **Render is woken by browser probes.** The default verifier scope is canonical-only. Use
  `--include-browser` only when you accept waking the free service.
- **A READY Vercel build is not evidence of a working proxy.** Only the verifier result, or an
  equivalent authenticated check, is evidence.
- **The Vercel build type-checks the deployable surface.** `browser/package.json` runs
  `tsc -p tsconfig.vercel.json`; that config includes only `api/**/*.ts` (the functions Vercel
  deploys) and excludes `*.test.ts`. Vercel uploads only the `browser/` root, so the full app
  tsconfig cannot resolve the `../../deploy/...` imports used by the geckodriver provider.
  Browser Core type-checks the full app, tests included, outside the Vercel build.
- **Vercel installs build tooling explicitly.** `browser/vercel.json` sets
  `installCommand: npm ci --include=dev` because Vercel builds with `NODE_ENV=production`, which
  otherwise omits the pinned `typescript` and `@types/node` dependencies.
- **The build emits no static site.** `outputDirectory` is `public` and the tracked
  `browser/public/.gitkeep` keeps that directory present. The typecheck produces no assets, so
  the build would otherwise fail Vercel's output-directory check. The `routes` entry still sends
  every non-API request to the ingress; no source files are served statically.
