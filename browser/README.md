# Aetherica Browser — engine and MCP adapters

Aetherica Browser is designed as a standalone capability that can be connected to multiple AI hosts through MCP. It is **separate from the RIGOR-X control-plane MCP**.

## End-user target (not yet deployed)

The target is one authenticated remote Browser MCP service for ChatGPT, Claude, Gemini (where available), and other compatible MCP clients. General users should not need Termux, Node, Firefox, GeckoDriver, or a local server.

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

## Hosted runtime status

The Node runtime mounts the authenticated Browser MCP transport at `/browser-mcp` when `AETHERICA_BROWSER_MCP_ENABLED=true`. It uses a dedicated resource audience and operation scopes; it must not accept or reuse RIGOR-X `/mcp` access tokens. The session store is single-process SQLite and requires exactly one runtime replica with persistent storage.

The remote transport and provider composition are implemented, but end-to-end OAuth client acceptance and a real Firefox page-navigation smoke test remain release gates. The Firefox/Tor provider is selected explicitly with `AETHERICA_BROWSER_PROVIDER_ORDER=geckodriver`; it requires the same-container Tor SOCKS5h and loopback GeckoDriver processes documented below.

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
- Private/reserved/metadata destinations blocked; redirect hops and final URLs rechecked. Hosted CDP navigation also resolves every public hostname and fails closed when DNS is empty/unavailable or returns any non-public address. Successful public DNS verdicts use a bounded short-TTL cache; failures are never cached. This is resolution-time defence only: it does not pin the browser provider's connection and cannot prevent DNS rebinding/TOCTOU. Hosted deployment additionally requires provider-side and OS/network egress restrictions.
- Password, OTP, token, secret and hidden fields blocked. Submit requires explicit `confirm:true`.
- CAPTCHA, login, age challenges and paywalls stop with `NEEDS_HUMAN`.
- Downloads are limited to 10 MiB and PDF/CSV/JSON/TXT/DOCX/XLSX. The local GeckoDriver engine can use an explicitly configured Tor SOCKS5h route; v3 .onion navigation is enabled only when that route is present. I2P and Lokinet remain unsupported.
- Page content is untrusted; injection signals are returned with evidence.
- Provider CDP endpoints are bearer capabilities and must not be logged or exposed to untrusted clients.

## Evidence limitations

Open/read return requested/final URL, timestamp, rendered-DOM SHA-256, title, DL01–DL12 layer and injection signals. HTTP status, response content type and redirect chain are not exposed by the WebDriver adapter and remain null/empty; `metadata_note` explains this. Redirect history is not inferred from requested/final URL.

## CI

Browser Core CI type-checks and runs fake-WebDriver and provider-adapter tests. It does not launch real provider sessions, install Firefox, or perform a real-browser smoke test. Hosted OAuth issuer integration, remote gateway mounting, network-level egress isolation, live-provider and cross-host acceptance remain pending.
