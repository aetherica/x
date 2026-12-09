# Hosted Browser MCP — implementation and deployment status

The cross-AI browser implementation is in the public repository `aetherica/x`. The private repository `aetherica/xs` is untouched.

## What exists

- Provider adapters: Steel, Hyperbrowser and Browserbase.
- Provider router: deterministic order with fallback only for transient/capacity errors (408, 425, 429 and 5xx).
- Playwright CDP engine: navigate, read, click, type, confirmed submit, screenshot and bounded fetch/download.
- Owner-scoped runtime: opaque session handles, ownership checks before each action, per-session serialization and provider cleanup.
- Hosted MCP tool registry: create session, navigate, read, scrape, write/type, click, submit, screenshot, fetch and close.
- Artifact packaging: screenshots and fetched files are embedded as MCP content; temporary files are removed.
- SQLite session store: persistent owner-scoped session metadata (including expiry) and atomic per-owner capacity reservations for a single Node process.
- Hosted service factory composes the provider router, SQLite store, runtime and MCP tool registry without starting provider sessions. It refuses to start without the provider egress attestation or with more than one replica, and performs restart recovery plus periodic expiry/orphan reconciliation.
- Lifecycle Gate 4: session TTL and expiry reaping, provider-state reconciliation, per-action time budgets with engine teardown on timeout, atomic per-owner create quotas, orphan cleanup, restart recovery, artifact retention sweep and clean shutdown.
- Scope isolation: `browser:access` admits the resource; `browser:read`, `browser:write` and `browser:submit` are required per tool and enforced before any browser work.
- Egress: the PR #19 DNS gate is retained; `createPinnedFetch` checks the resolved address at connection time and disables redirects. This covers browser-owned fetch.
- Local Firefox clearnet mode (`AETHERICA_BROWSER_EGRESS_MODE=managed-proxy`) starts an in-process loopback forward proxy and points Firefox at it. The proxy resolves once, ignores IPv6 answers, rejects non-public IPv4 answers, and connects only to a verified public IPv4 address; IPv6-only hosts remain blocked. Redirects and subresources re-enter the same proxy. Firefox preferences disable direct fallback, bypass lists, localhost bypass, HTTP/3/QUIC, WebRTC, DNS prefetch and speculative connections. This is the enforceable boundary for the local provider.
- Tor mode (`AETHERICA_BROWSER_EGRESS_MODE=tor`) is SOCKS5h-only with remote DNS and no direct fallback.
- Client-side navigation inside a provider-hosted browser and the provider's own network remain outside this repository's enforcement. Hyperbrowser requires an operator proxy plus host firewall; that external boundary must be proven in staging.
- Stateless Streamable HTTP MCP transport implements initialize, tools/list and tools/call behind an injected resource/audience-aware token-verifier contract.
- Browser Core CI tests the provider/runtime/registry/session/transport components.

## Existing Aetherica infrastructure and integration boundary

The repository already contains an OAuth-protected Streamable HTTP RIGOR-X MCP endpoint at `/mcp`, plus a portable Node runtime in `deploy/node` that runs the same platform-neutral application using `node:http`.

That does **not** mean Browser MCP should reuse the RIGOR-X access token. Browser MCP must have its own resource/audience-bound token and isolated browser-session authorization. Core tokens must not be replayable against Browser MCP. Do not modify or overload the production RIGOR-X OAuth route as a shortcut.

The current Playwright/CDP engine needs a Node execution boundary; it cannot run directly inside the Cloudflare Worker runtime. The Node runtime mounts the service factory and stateless Streamable HTTP transport at `/browser-mcp` behind its multi-resource OAuth issuer when the default-off `AETHERICA_BROWSER_MCP_ENABLED` flag is enabled. Token verification supplies the owner identity; the transport never trusts client-supplied owner IDs. The current SQLite store is single-process only; multi-replica deployment requires a shared transactional store.

The ChatGPT Browser panel is an MCP Apps UI resource on this endpoint. Creating a browser session renders the provider live view in a ChatGPT panel with inline, fullscreen and picture-in-picture modes. The provider live-view URL is passed only as tool-result `_meta` for the widget; it is excluded from model-visible text and structured content. Other MCP hosts can continue using the tools without rendering the UI. ChatGPT custom MCP apps currently require ChatGPT web; mobile custom MCP connections are not supported.

## Runtime configuration

Provider adapters in the hosted service read these environment variables (actual existing names); only Hyperbrowser is accepted, with a mandatory egress proxy:

- `HYPERBROWSER_API_KEY`
- `HYPERBROWSER_PROXY_SERVER`, `HYPERBROWSER_PROXY_USERNAME`, `HYPERBROWSER_PROXY_PASSWORD`

Steel and Browserbase adapters still exist for the local/stdio runtime, but are refused by the
hosted service because neither has an egress control this repository can verify.

Runtime gates and lifecycle; the attestation and proxy are required when enabled:

- `AETHERICA_BROWSER_MCP_ENABLED` (default `false`)
- `AETHERICA_BROWSER_REPLICAS` (must be `1` when enabled; `WEB_CONCURRENCY` must also be `1`)
- `AETHERICA_BROWSER_PROVIDER_EGRESS` (must be `restricted-public-only` when enabled)
- `AETHERICA_BROWSER_PROVIDER_ORDER` (default and only accepted value: `hyperbrowser`)
- `AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER` (default `3`, range 1–10)
- `AETHERICA_BROWSER_SESSION_TTL_SECONDS` (default `900`, range 60–86400)
- `AETHERICA_BROWSER_ACTION_TIMEOUT_MS` (default `45000`, range 1000–120000)
- `AETHERICA_BROWSER_RECONCILE_INTERVAL_MS` (default `60000`, range 5000–3600000)
- `AETHERICA_BROWSER_ARTIFACT_RETENTION_MS` (default `900000`, range 60000–86400000)

GitHub Actions secrets are not automatically injected into Render, Railway, Cloudflare or another runtime. Configure runtime secrets separately in the chosen service's secret manager. Never put credential values in source, pull requests, chat or logs.

## Remaining gates before a verified hosted service

1. **Enforced for local Firefox; external for Hyperbrowser.** Connection-time pinning and redirect refusal cover browser-owned fetch. The local provider's managed proxy is the connection-level boundary and is covered by network-boundary tests. Hyperbrowser requires `HYPERBROWSER_PROXY_SERVER` and every session is created with `useProxy`. That operator-run proxy must resolve DNS itself, allow only globally routable IPv4, and deny all IPv6, private, loopback, link-local, metadata and reserved ranges. Code cannot inspect the proxy's policy, so live egress conformance remains unverified until a staging session proves public success plus private/metadata/IPv6 denial. `AETHERICA_BROWSER_PROVIDER_EGRESS` remains an acknowledgement, not proof.
2. Artifact retention/deletion is implemented (temporary artifact root sweep plus immediate removal after embedding). Artifact size limits remain provider/deployment configuration; local paths and CDP URLs are never returned to clients.
3. Run minimal live provider smoke tests only after explicit approval of possible provider-credit use or charge exposure.
4. Test the ChatGPT MCP App panel and OAuth separately from the server-side browser tests; the package's fresh-install ChatGPT acceptance is not implied by source tests.
5. Staging deployment requires explicit owner approval; production requires separate approval.

## Safety and cost boundaries

- No provider API key values have been read or printed.
- No live provider session has been launched; no credits have been consumed.
- No billing settings, production Worker, OAuth configuration, database or migrations have been changed.
- No deployment has been performed.
- A configured environment variable is not proof of provider authentication, account entitlement, remaining quota or available credits.
- Browser-originated URL checks are defense-in-depth only; network egress controls remain mandatory.

**Status:** Browser engine, provider adapters, owner-scoped runtime, resource-scoped OAuth, per-tool scopes, default-off Node mount, lifecycle accounting and the ChatGPT MCP Apps live-view panel are implemented in source. Residual blockers: provider-side and host network egress isolation is not technically verifiable from code (operator attestation only, fail-closed); no live provider session or ChatGPT panel acceptance is recorded; and a provider-supplied live-view URL is a session capability that must remain in widget-only metadata. Staging/production deployment still follows the owner approval boundary.
