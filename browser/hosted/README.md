# Hosted Browser MCP — implementation foundation (NOT deployed)

The cross-AI browser implementation is in the public repository `aetherica/x`. The private repository `aetherica/xs` is untouched.

## What exists

- Provider adapters: Steel, Hyperbrowser and Browserbase.
- Provider router: deterministic order with fallback only for transient/capacity errors (408, 425, 429 and 5xx).
- Playwright CDP engine: navigate, read, click, type, confirmed submit, screenshot and bounded fetch/download.
- Owner-scoped runtime: opaque session handles, ownership checks before each action, per-session serialization and provider cleanup.
- Hosted MCP tool registry: create session, navigate, read, scrape, write/type, click, submit, screenshot, fetch and close.
- Artifact packaging: screenshots and fetched files are embedded as MCP content; temporary files are removed.
- SQLite session store: persistent owner-scoped session metadata (including expiry) and atomic per-owner capacity reservations for a single Node process.
- Durable daily browser-minute budget: per-owner SQLite reservations are written before a billable provider session starts, charged with actual elapsed minutes on close/expiry, and recovered conservatively after a crash. The counter resets on the UTC calendar day.
- Single-use submit approvals: `aetherica_browser_request_submit_approval` issues an expiring approval bound to the verified owner, session and exact form selector. Core validates and consumes it before the CDP engine can call `requestSubmit()`; missing, reused, expired, wrong-owner and wrong-action approvals are refused.
- Hosted service factory composes the provider router, SQLite store, runtime and MCP tool registry without starting provider sessions. It refuses to start without the provider egress attestation or with more than one replica, and performs restart recovery plus periodic expiry/orphan reconciliation.
- Lifecycle Gate 4: session TTL and expiry reaping, provider-state reconciliation, per-action time budgets with engine teardown on timeout, atomic per-owner create quotas, orphan cleanup, restart recovery, artifact retention sweep and clean shutdown.
- Scope isolation: `browser:access` admits the resource; `browser:read`, `browser:write` and `browser:submit` are required per tool and enforced before any browser work. Creating or closing a provider session requires `browser:write`; reading page content requires `browser:read`.
- Server-side tool argument validation enforces the published schema limits (including UUID session handles, selector/URL lengths and a 20,000-character typing limit); callers cannot bypass these limits by sending raw JSON-RPC. Download MIME types must match the permitted file extension, preventing HTML or other active content from being relabelled as PDF/CSV/etc.
- Timeouts on navigate/write/click/submit explicitly report that the external outcome may be unknown and instruct the caller to inspect the current session before retrying.
- Egress: the PR #19 DNS gate is retained; `createPinnedFetch` checks the resolved address at connection time and disables redirects. This covers browser-owned fetch. Client-side navigation inside the provider browser and the provider's own network remain outside our code's enforcement.
- Stateless Streamable HTTP MCP transport implements initialize, tools/list and tools/call behind an injected resource/audience-aware token-verifier contract.
- Browser Core CI tests the provider/runtime/registry/session/transport components.

## Existing Aetherica infrastructure and integration boundary

The repository already contains an OAuth-protected Streamable HTTP RIGOR-X MCP endpoint at `/mcp`, plus a portable Node runtime in `deploy/node` that runs the same platform-neutral application using `node:http`.

That does **not** mean Browser MCP should reuse the RIGOR-X access token. Browser MCP must have its own resource/audience-bound token and isolated browser-session authorization. Core tokens must not be replayable against Browser MCP. Do not modify or overload the production RIGOR-X OAuth route as a shortcut.

The current Playwright/CDP engine needs a Node execution boundary; it cannot run directly inside the Cloudflare Worker runtime. The hosted service factory now wires the provider router, SQLite session store, runtime and tool registry together. A stateless Streamable HTTP transport is implemented, with token verification deliberately injected so it cannot silently trust client-supplied owner IDs. It is not yet mounted behind a concrete Browser MCP OAuth issuer. The current SQLite store is single-process only; multi-replica deployment requires a shared transactional store.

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
- `AETHERICA_BROWSER_DAILY_MINUTES` (per-owner browser minutes per UTC day; default `10`, range 1–1440)
- `AETHERICA_BROWSER_SESSION_TTL_SECONDS` (default `900`, range 60–86400)
- `AETHERICA_BROWSER_ACTION_TIMEOUT_MS` (default `45000`, range 1000–120000)
- `AETHERICA_BROWSER_RECONCILE_INTERVAL_MS` (default `60000`, range 5000–3600000)
- `AETHERICA_BROWSER_ARTIFACT_RETENTION_MS` (default `900000`, range 60000–86400000)

GitHub Actions secrets are not automatically injected into Render, Railway, Cloudflare or another runtime. Configure runtime secrets separately in the chosen service's secret manager. Never put credential values in source, pull requests, chat or logs.

## Remaining gates before a usable hosted service

1. **Implemented in this feature branch:** reuse the existing Aetherica authorization server and account/consent flow as a multi-resource issuer. RIGOR-X remains `/mcp`; Browser MCP is `/browser-mcp`, with an exact distinct audience and mandatory `browser:access` scope. The existing `/mcp` audience remains the default and legacy-grant target for old clients.
2. **Implemented behind an explicit default-off flag:** Node mounts the service factory and transport only when `AETHERICA_BROWSER_MCP_ENABLED=true`. The Browser resource server validates its own audience and scope, then supplies the owner identity from verified token claims; request bodies cannot select an owner.
3. **Implemented, single-process only:** the service uses single-process SQLite and refuses more than one replica. Multi-replica hosting still needs a shared transactional store. Expiry reaping, provider-state reconciliation, per-action time budgets, atomic per-owner quotas, the durable UTC-daily browser-minute budget, orphan cleanup and restart recovery are implemented; sessions whose provider state cannot be established fail closed (503) rather than being used.
4. **Partially enforced:** connection-time pinning and redirect refusal cover browser-owned fetch. Hyperbrowser documents no session-level network policy (`allowInternetAccess`/`allowOut`/`denyOut` are Sandbox-only and IPv6 targets are unsupported there), so Browser MCP requires `HYPERBROWSER_PROXY_SERVER` and every session is created with `useProxy`. That operator-run proxy must resolve DNS itself, allow only globally routable IPv4, and deny all IPv6, private, loopback, link-local, metadata and reserved ranges. The repository's declared contract is the required proxy plus `AETHERICA_BROWSER_PROVIDER_EGRESS=restricted-public-only`; code cannot inspect the proxy's policy, so live egress conformance remains unverified until an authorized staging session proves public success plus private/metadata/IPv6 denial. `AETHERICA_BROWSER_PROVIDER_EGRESS` remains an acknowledgement, not proof, and the operator must configure and test the proxy.
5. Artifact retention/deletion is implemented (temporary artifact root sweep plus immediate removal after embedding). Artifact size limits remain provider/deployment configuration; local paths and CDP URLs are never returned to clients.
6. Run minimal live provider smoke tests only after explicit approval of possible free-credit use or charge exposure.
7. Test connection and behavior separately in ChatGPT, Claude, Gemini (where available), and other MCP hosts.
8. Staging deployment requires explicit owner approval; production requires separate approval.

## Safety and cost boundaries

- No provider API key values have been read or printed.
- No live provider session has been launched; no credits have been consumed.
- No billing settings, production Worker, OAuth configuration, database or migrations have been changed.
- No deployment has been performed.
- A configured environment variable is not proof of provider authentication, account entitlement, remaining quota or available credits.
- Browser-originated URL checks are defense-in-depth only; network egress controls remain mandatory.

**Status:** Browser engine, provider adapters, owner-scoped runtime, MCP tool definitions, resource-scoped OAuth integration with per-tool scopes, a default-off Node runtime mount and Gate 4 lifecycle/accounting are implemented on this feature branch. Residual blockers: provider-side and host network egress isolation is not technically verifiable from code (operator attestation only, fail-closed); no live provider session has been validated; no provider CDP URL sanitization can protect against a provider that ignores its own network policy. Host acceptance and any staging deployment remain unapproved.
