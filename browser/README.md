# Aetherica Browser — engine and MCP adapters

Aetherica Browser is designed as a standalone capability that can be connected to multiple AI hosts through MCP. It is **separate from the RIGOR-X control-plane MCP**.

## End-user target (hosted service deployed; client connection pending)

The authenticated hosted Browser MCP is deployed at `https://x-8xah.onrender.com/browser-mcp`. Its OAuth resource is `https://x-8xah.onrender.com/.well-known/oauth-protected-resource/browser-mcp`; the authorization server metadata is `https://x-8xah.onrender.com/.well-known/oauth-authorization-server`. Connect it as a separate MCP resource because it has a dedicated OAuth audience and browser operation scopes. The existing RIGOR-X `/mcp` endpoint remains separate and unchanged. ChatGPT client/connector acceptance and real-browser tool smoke tests remain release gates. General users should not need Termux, Node, Firefox, GeckoDriver, or a local server.

The Vercel project rooted at `browser/` exposes the same gated `/browser-mcp` path as an alternate ingress to Render. It is not a second issuer or audience: clients must follow the Render protected-resource metadata and authorize with the Render issuer. Use the Vercel URL when direct access to Render is blocked; it does not make Browser MCP independent of Render and it does not activate Browser tools.

Architecture and feasibility: [Cross-AI Browser MCP](../engineering/ai-system/25-CROSS-AI-BROWSER-MCP.md).

## Current implementation

- Platform-neutral Browser Core safety policy, robots policy and contracts.
- Local GeckoDriver adapter and standalone stdio MCP server.
- Seven local tools: `browser_open`, `browser_read`, `browser_screenshot`, `browser_scrape`, `browser_click`, `browser_type`, `browser_submit`.
- Hosted provider session adapters for Steel, Hyperbrowser and Browserbase.
- Provider-independent session contract and transient/capacity fallback router.
- Playwright CDP engine plus owner-scoped runtime for hosted browser actions.
- Hosted MCP tool registry with create, navigate, read, scrape, write/type, click, confirmed submit, screenshot, fetch and close.
- Stateless Streamable HTTP MCP transport with initialize, tools/list and tools/call, protected by an injected resource/audience-aware token-verifier contract.
- Durable SQLite browser-session metadata store for a single Node process, including atomic per-owner session-slot reservations.
- Hosted service factory composes providers, storage, runtime and registry without launching a provider session.
- Provider/runtime/session/registry tests run in Browser Core CI.

## Vercel ingress (proxy only)

The Vercel project rooted at `browser/` can expose one allowlisted ingress for the existing upstream
resources. `browser/api/ingress.ts` forwards `/mcp` and its protected-resource metadata to
`https://x.aetherica.workers.dev`, and `/browser-mcp` and its protected-resource metadata to
`https://x-8xah.onrender.com`. `/health` and `/version` aggregate both upstreams' status and version
tags.

This is **not** an independent runtime, failover or shared owner store. It has no database, OAuth
client or token store; clients authorize directly with each upstream issuer. It never proxies
`/authorize`, `/token`, `/register`, account routes or arbitrary targets. Upstream `401`
challenges, metadata, request bodies and streaming responses pass through unchanged; cookies,
`Host`, forwarding headers and hop-by-hop headers are stripped. Vercel SSO must remain enabled until
the ingress has been tested on a preview deployment. See
[the deployment matrix](../docs/infra/deployment-matrix.md) and the
[Vercel ingress runbook](../docs/infra/vercel-ingress-runbook.md).

Verify an existing deployment without deploying or exposing the optional bypass value:

```bash
node deploy/scripts/verify-vercel-ingress.mjs \
  --url "https://<vercel-deployment-or-domain>" \
  --expected-sha "$(git rev-parse HEAD)"
```

The default scope checks the canonical Cloudflare path only. `--include-browser` also checks the
gated Render metadata and one unauthenticated `POST /browser-mcp` that must return `401`; it wakes
the free Render service. Vercel cannot host the browser runtime, activate Browser tools or become a
second OAuth audience. Browser clients must follow the protected-resource metadata to the Render
issuer; the `BROWSER_GATEWAY_SECRET` activation remains a Render-and-Cloudflare operation.

Render Browser MCP remains a separate OAuth resource. Cloudflare and Render can share PostgreSQL
OAuth KV/account records, but owner snapshots remain Cloudflare Durable Object vs `PgOwnerStore`,
and exact audience validation means a Cloudflare `/mcp` token is not valid for Render
`/browser-mcp`. Do not claim Render Browser MCP is synchronized until Cloudflare declares the
canonical `/browser-mcp` resource and Render runs resource-only with that audience.

## Unified @Aetherica MCP gateway

The hosted Browser runtime can also be surfaced through the existing canonical RIGOR-X `/mcp` connector, preserving one `@Aetherica` App identity. The Cloudflare Worker publishes the same Browser schemas only after its `BROWSER_GATEWAY_SECRET` is configured. Calls are delegated to Render through a 20-second, body-bound HMAC assertion with a distinct gateway audience, one exact tool and operation scope, and one-time replay protection. The user's RIGOR-X OAuth bearer is never forwarded to Render or accepted by the Browser runtime.

The gateway uses the same hosted Browser registry and owner-scoped sessions as the standalone `/browser-mcp` resource. The standalone resource retains its dedicated OAuth audience. Browser write, click and submit safeguards remain enforced by the registry and browser engine. Activation requires installing the same newly generated secret in the Render `x` service and Cloudflare `rigorx-mcp`; see [the gateway architecture and activation runbook](../engineering/ai-system/27-BROWSER-GATEWAY-UNIFIED-MCP.md). Until both hosts are configured, the canonical RIGOR-X tool list does not advertise Browser tools.

## Hosted runtime status

The production Node runtime currently mounts the authenticated Browser MCP transport at `/browser-mcp`. Production activation uses Firefox ESR + GeckoDriver, the built-in managed egress proxy, one runtime replica, and one concurrent session per owner. The production health endpoint and Browser OAuth protected-resource metadata both return HTTP 200. It uses a dedicated resource audience and operation scopes; it must not accept or reuse RIGOR-X `/mcp` access tokens. The session store is single-process SQLite and requires exactly one runtime replica. On an ephemeral host, a restart invalidates active local Firefox sessions; browser sessions are transient and are not intended to survive a process restart.

The remote transport and provider composition are deployed, but end-to-end OAuth client acceptance and a real Firefox page-navigation, screenshot, and interaction smoke test remain release gates. The Firefox/GeckoDriver provider is selected explicitly with `AETHERICA_BROWSER_PROVIDER_ORDER=geckodriver`. It runs in one of two modes:

- `AETHERICA_BROWSER_EGRESS_MODE=tor`: same-container Tor SOCKS5h, remote DNS, no direct fallback.
- `AETHERICA_BROWSER_EGRESS_MODE=managed-proxy`: the Node runtime starts an in-process loopback forward proxy and Firefox is configured to use it for every HTTP(S) request. The proxy resolves each destination itself, refuses every answer that is not globally routable IPv4, and connects only to the verified address. Public IPv4 is allowed; loopback, RFC1918, link-local, cloud metadata, reserved ranges and all IPv6 are refused at connection time. This covers top-level navigation, redirects followed by Firefox and browser-originated subresources.

Hosted provider engines (Hyperbrowser) cannot be network-constrained by this repository. They remain fail-closed on an operator-run proxy plus host firewall, and that external boundary must be proven in staging before any untrusted use.

## Firefox + Tor hosted mode

The authenticated hosted Browser MCP can use an in-container Firefox ESR + GeckoDriver provider instead of a cloud Chromium provider. This mode is opt-in and must be the only configured provider (no cloud-provider fallback).

Required environment:
```dotenv
AETHERICA_BROWSER_MCP_ENABLED=true
AETHERICA_BROWSER_PROVIDER_ORDER=geckodriver
AETHERICA_BROWSER_REPLICAS=1
TOR_ENABLED=1
TOR_SOCKS_URL=socks5h://127.0.0.1:9050
AETHERICA_GECKODRIVER_URL=http://127.0.0.1:4444
```

The Node Docker image installs Firefox ESR and a pinned GeckoDriver release with a verified SHA-256 digest. The entrypoint starts Tor, waits for the current process to reach 100% bootstrap, then starts GeckoDriver on loopback only. The Browser MCP refuses startup unless the Tor and GeckoDriver settings are loopback-local and the provider is GeckoDriver alone. Each browser session verifies a live SOCKS5h handshake before Firefox is created. Set AETHERICA_BROWSER_PREFLIGHT=1 to additionally run the optional check.torproject.org browser egress probe at container startup; it is off by default because Tor exit recognition at that external check site can vary.

Each Firefox session is created with SOCKS5 version 5, proxy-side DNS resolution, an empty proxy-bypass list, direct-fallback disabled, DNS-over-HTTPS disabled, and speculative DNS/prefetch disabled. The provider performs a SOCKS handshake before creating Firefox. V3 .onion hosts are accepted only with this explicit Tor configuration; each redirect is revalidated and Tor2web gateway names are canonicalized to the underlying onion before fetch. I2P and Lokinet are not connected.

This is Tor-routed Firefox browsing, not a claim of access to every hidden service. Login, CAPTCHA, age checks, paywalls, credential fields and access-control challenges remain human-only; submit actions require explicit confirmation. A successful Tor bootstrap or SOCKS handshake does not prove that a particular onion service is online.

## Developer/local runtime (optional)

Requirements: Node 22.18+, Firefox, GeckoDriver.

1. Start GeckoDriver locally at `http://127.0.0.1:4444`.
2. From the repository root, run `node --experimental-strip-types browser/server.ts`.
3. Connect a compatible MCP client to the local stdio process.

Android/Termux setup is optional developer experimentation, not a consumer requirement. See `install-termux.sh`.

## Safety

- URL validation and source-layer classification reuse RIGOR-X policies.
- Robots RFC9309: longest match, Allow wins ties; 5xx disallow, 4xx allow.
- One-second host pacing; 20-page per site/path-prefix cap.
- Private/reserved/metadata destinations blocked; redirect hops and final URLs rechecked. Browser-owned Node fetches use connection-time address pinning.
- Local Firefox clearnet mode uses a mandatory loopback forward proxy that resolves once, checks every answer, and connects to the verified IPv4 address. Firefox cannot bypass it: manual proxy for every protocol, empty bypass list, localhost hijacked into the proxy, `failover_direct=false`, and HTTP/3/QUIC, WebRTC, DNS prefetch, predictor and speculative connections disabled. Redirects and subresources pass through the same proxy and are rechecked.
- Tor mode uses SOCKS5h only with remote DNS, an empty bypass list and no direct fallback.
- Hosted CDP navigation also resolves every public hostname and fails closed when DNS is empty/unavailable or returns any non-public address. That is resolution-time defence and does not pin the provider's connection. Provider deployment still requires provider-side and OS/network egress restrictions; code cannot enforce a network it does not control.
- Password, OTP, token, secret and hidden fields blocked. Submit requires explicit `confirm:true`.
- CAPTCHA, login, age challenges and paywalls stop with `NEEDS_HUMAN`.
- Downloads are limited to 10 MiB and PDF/CSV/JSON/TXT/DOCX/XLSX. The local GeckoDriver engine can use an explicitly configured Tor SOCKS5h route; v3 .onion navigation is enabled only when that route is present. I2P and Lokinet remain unsupported.
- Page content is untrusted; injection signals are returned with evidence.
- Provider CDP endpoints are bearer capabilities and must not be logged or exposed to untrusted clients.

## Evidence limitations

Open/read return requested/final URL, timestamp, rendered-DOM SHA-256, title, DL01–DL12 layer and injection signals. HTTP status, response content type and redirect chain are not exposed by the WebDriver adapter and remain null/empty; `metadata_note` explains this. Redirect history is not inferred from requested/final URL.

## CI

Browser Core CI type-checks and runs fake-WebDriver and provider-adapter tests. It does not launch real provider sessions, install Firefox, or perform a real-browser smoke test. Hosted OAuth issuer integration, remote gateway mounting, network-level egress isolation, live-provider and cross-host acceptance remain pending.
