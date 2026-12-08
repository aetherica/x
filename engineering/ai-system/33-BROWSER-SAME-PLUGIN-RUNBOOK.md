# Same-plugin browser tools — runtime configuration and staging verification

This runbook accompanies `32-BROWSER-SAME-PLUGIN-FEASIBILITY.md`. It describes the implementation
that exposes `aetherica_browser_*` tools through the existing Aetherica `/mcp` connector while the
browser execution boundary stays in the Node/hosted service.

## Architecture

```
@Aetherica connector
        |
        |  OAuth token for https://<canonical-origin>/mcp
        v
Cloudflare Worker  /mcp
  tools/list  -> RIGOR-X tools + aetherica_browser_* (when the bridge is configured)
  tools/call  -> RIGOR-X locally
              -> browser tools: signed HTTPS POST to the Node Browser service
        |
        |  HMAC-SHA256 over timestamp, nonce, method, path, owner, scopes, body hash
        v
Node runtime  POST /internal/browser-bridge   (not a public MCP endpoint)
  verifies signature, timestamp, single-use nonce, owner, scopes, tool name
  calls the in-process Browser MCP transport -> registry -> runtime -> provider
        |
        v
Existing browser provider (Hyperbrowser or local Firefox/GeckoDriver)
```

- `/browser-mcp` remains a separate OAuth resource. Its tokens are not accepted at `/mcp`, and
  `/mcp` tokens are not accepted at `/browser-mcp`.
- The Worker never runs Playwright or CDP. It only signs and forwards the call.
- The bridge route is mounted only when the Node runtime is explicitly configured for it. It is not
  a public MCP endpoint and has no unauthenticated mode.

## Node runtime configuration

The bridge is off by default. Enabling it requires the hosted Browser MCP runtime as well.

| Variable | Required value | Notes |
| --- | --- | --- |
| `AETHERICA_BROWSER_MCP_ENABLED` | `true` | The bridge has no browser runtime without it. |
| `AETHERICA_BROWSER_BRIDGE_ENABLED` | `true` | Default `false`; the internal route is not mounted otherwise. |
| `AETHERICA_BROWSER_BRIDGE_SECRET` | at least 32 bytes | Shared with the Cloudflare Worker. Supply only from the runtime secret manager. |
| `AETHERICA_BROWSER_BRIDGE_MAX_SKEW_SECONDS` | `30` (5–120) | Accepted clock skew for the signed timestamp. |

The existing browser enable-time variables still apply (`AETHERICA_BROWSER_PROVIDER_EGRESS`,
`AETHERICA_BROWSER_PROVIDER_ORDER`, the provider proxy, session limits, and so on). See
`deploy/node/README.md`.

Startup fails closed when:

- the bridge is enabled without `AETHERICA_BROWSER_MCP_ENABLED=true`;
- the secret is missing or shorter than 32 bytes;
- the skew value is outside 5–120 seconds; or
- the browser runtime itself is misconfigured.

Generate the secret in the operator's secret manager, not in source or chat:

```sh
openssl rand -base64 48
```

Set the same value as a Cloudflare Worker secret named `AETHERICA_BROWSER_BRIDGE_SECRET` and as the
Node service's `AETHERICA_BROWSER_BRIDGE_SECRET`. Never commit it, log it, or paste it into a ticket.

## Cloudflare Worker configuration

| Variable | Required value | Notes |
| --- | --- | --- |
| `AETHERICA_BROWSER_BRIDGE_ENABLED` | `true` | Default off. Without it, `/mcp` has no browser tools. |
| `AETHERICA_BROWSER_BRIDGE_URL` | `https://<node-service-origin>` | Must be `https` (or loopback `http` for local tests). No path, query or credentials. |
| `AETHERICA_BROWSER_BRIDGE_SECRET` | same secret as Node | Use a Worker secret, never a plaintext var. |
| `AETHERICA_BROWSER_BRIDGE_TIMEOUT_MS` | `60000` (1000–120000) | Upper bound on a bridge call. Keep it above `AETHERICA_BROWSER_ACTION_TIMEOUT_MS` so a slow browser action is not cut off by the bridge. |

When the bridge is configured, the `/mcp` protected-resource metadata advertises
`browser:access` and `browser:read` as the minimal scopes, and the authorization-server catalogue
adds `browser:access`, `browser:read`, `browser:write`, `browser:submit` and `offline_access`.
RIGOR-X tools continue to work for tokens without browser scopes; each browser tool returns an MCP
`insufficient_scope` challenge naming the missing scope.

If the Worker configuration is partial or invalid, the Worker logs a configuration error without the
secret and omits browser tools. It never falls back to an unsigned owner header or a public route.

## Tool surface

| Tool | Required scopes | Purpose |
| --- | --- | --- |
| `aetherica_browser_open` | `browser:access`, `browser:read` | Creates a session, navigates to a public URL, returns the session handle and (by default) a screenshot image. |
| `aetherica_browser_create_session` | `browser:access`, `browser:read` | Creates a session without navigating. |
| `aetherica_browser_navigate` | `browser:access`, `browser:read` | Navigates an existing session. |
| `aetherica_browser_read` | `browser:access`, `browser:read` | Reads bounded page text. |
| `aetherica_browser_scrape` | `browser:access`, `browser:read` | Extracts bounded structured page data. |
| `aetherica_browser_screenshot` | `browser:access`, `browser:read` | Returns MCP image content (`image/png`, base64). |
| `aetherica_browser_fetch` | `browser:access`, `browser:read` | Fetches a page resource through the session. |
| `aetherica_browser_click` | `browser:access`, `browser:write` | Clicks an element. |
| `aetherica_browser_write` | `browser:access`, `browser:write` | Types into an element. |
| `aetherica_browser_submit` | `browser:access`, `browser:submit` | Submits a form; requires explicit `confirm=true`. |
| `aetherica_browser_close_session` | `browser:access`, `browser:read` | Closes the session. |

`aetherica_browser_open` returns two MCP content items: a text summary containing the `session_id`
and final URL, and an `image` item when `screenshot` is not `false`. Use the session handle with the
explicit actions for later navigation, reading, clicking, typing, screenshots and closing. If
navigation is blocked, the session is closed and no screenshot is taken.

## Staging verification procedure

Run only in a staging environment after the operator has set the variables above. Do not deploy to
production or create provider sessions during review.

1. **Configuration is present.** Confirm the Node service started with
   `AETHERICA_BROWSER_BRIDGE_ENABLED=true` and the Worker has the matching secret. Do not print the
   secret; check only that the variable is set.
2. **Discovery.** Fetch `https://<canonical-origin>/.well-known/oauth-protected-resource/mcp`.
   `scopes_supported` must include `browser:access` and `browser:read`.
3. **Tool list.** With an `@Aetherica` token for `/mcp`, call `tools/list`. The response must contain
   both `rigorx_*` tools and `aetherica_browser_*` tools. The browser tools must carry
   `securitySchemes` `[{type:"oauth2",scopes:["browser:access","browser:read"]}]` (write/submit tools
   advertise their operation scope as well).
4. **Inline screenshot.** In the ChatGPT conversation, ask the existing `@Aetherica` plugin to open a
   public page, for example `https://example.com`. The tool result must include an MCP `image` item
   with `mimeType: "image/png"` and the chat must render it inline. Confirm the text summary includes
   a `session_id`.
5. **Session follow-up.** Call `aetherica_browser_read` with that `session_id`; it must return bounded
   page text. Call `aetherica_browser_close_session`; a later read must fail with a not-found error.
6. **Scope denial.** Use a token without `browser:read` and call `aetherica_browser_read`. The result
   must be an `insufficient_scope` challenge pointing at
   `/.well-known/oauth-protected-resource/mcp`; no browser work must start.
7. **Cross-owner denial.** With owner A's session handle, call as owner B. The result must be a
   not-found error and must not touch owner A's session.
8. **Audience isolation.** A token issued for `/browser-mcp` must be rejected at `/mcp` with `401`.
   A `/mcp` token must be rejected at `/browser-mcp` with `401`.
9. **Bridge replay.** Re-send a captured signed bridge request. The Node service must return
   `401 replayed_nonce`; a body, owner, scope or path change must return `401 invalid_signature`.
10. **SSRF and egress.** Ask the browser tool to open `http://127.0.0.1/`, a private address, or a
    metadata endpoint. It must be blocked before navigation. Confirm the provider egress control is
    the one described in `deploy/node/README.md`.
11. **Submit confirmation.** Call `aetherica_browser_submit` without `confirm=true`; it must be
    rejected before any browser action.
12. **Logs.** Confirm Worker and Node logs contain no secret, token, signed header value, page
    content, or provider credential. Bridge errors are logged by event name only.
13. **Connector refresh.** If the ChatGPT connector still shows only `rigorx_*`, refresh or
    re-authorize the existing `@Aetherica` connector so it re-reads `tools/list` and obtains the
    browser scopes. Do not add a second connector.

## Rollback

Unset `AETHERICA_BROWSER_BRIDGE_ENABLED` on the Worker. The next `/mcp` request omits browser tools
and the bridge configuration; RIGOR-X tools are unchanged. Unset the Node bridge flag to stop
mounting the internal route. The standalone `/browser-mcp` resource is controlled independently by
`AETHERICA_BROWSER_MCP_ENABLED`.

## Security invariants

- Owner identity and scopes come only from the verified OAuth context. Client tool arguments cannot
  set or override either.
- The bridge signature covers the HTTP method, exact path, body SHA-256, owner, scopes, timestamp and
  nonce. The secret never appears in a URL, header or log.
- Timestamps are limited to a 30-second default window. Nonces are single-use and persisted in
  SQLite, so a replay is rejected across restarts and across processes sharing the data directory.
- The bridge route is mounted only on the Node service and only when explicitly configured. It is not
  a public MCP endpoint.
- Browser execution, SSRF checks, egress controls, session quotas/TTL, action timeouts, artifact
  cleanup, secret-field blocking, human-only login/captcha/paywall behavior and `confirm=true` for
  submit remain in the existing Browser service.
