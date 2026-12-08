# Browser tools through the existing Aetherica `/mcp` connector — feasibility finding

Snapshot: 2026-12-08. This is an implementation record, not a deployment claim.

## Question

Can the single, already-installed @Aetherica connector expose browser tools without adding a second
connector, and without weakening OAuth audience or scope separation?

## Finding

**Yes, with one documented authorization step.**

- MCP tool discovery and dispatch are per endpoint. The installed connector targets the canonical
  Cloudflare `/mcp` endpoint, so adding the `aetherica_browser_*` tool definitions to that endpoint's
  `tools/list` and dispatching them from the same `tools/call` exposes them to the existing connector.
  The tool names do not collide with `rigorx_*`.
- The browser execution boundary must remain in the existing Node/hosted service. Playwright/CDP
  cannot run in the Cloudflare Worker. The Worker therefore calls the Node service through a signed
  service-to-service bridge. The bridge secret is supplied only by the runtime secret manager.
- The standalone `/browser-mcp` resource remains a distinct OAuth resource with its own audience and
  `browser:access` requirement. A `/browser-mcp` token is not accepted at `/mcp`, and a `/mcp` token
  is not accepted at `/browser-mcp`; the OAuth library's exact-resource validation is unchanged.
- Owner identity is taken only from the verified `/mcp` OAuth context (`ctx.props.owner`) and scopes
  only from the verified token (`ctx.auth.scope`). No owner or scope is accepted from tool arguments.
  The Node bridge re-validates the owner and scopes from the signed request.

## The one constraint

A browser operation requires `browser:access` plus its operation scope (`browser:read`,
`browser:write` or `browser:submit`). A token issued before this change does not carry those scopes.
The implementation therefore:

1. advertises `browser:access` and `browser:read` as the `/mcp` resource's minimal scopes, and all
   four browser scopes in the authorization-server catalogue, when the bridge is enabled; and
2. returns a normal MCP `insufficient_scope` challenge when a token lacks a required browser scope.

The connector must be refreshed/re-authorized after the operator enables the bridge so the new grant
includes the browser scopes. This is fail-closed: without the scopes, no browser work starts.

## Not a blocker

No MCP host/app protocol limitation prevents a single connector from listing and calling both tool
families. The remaining uncertainty is whether a particular host refreshes its cached tool list and
OAuth grant automatically; that is an operator/ChatGPT connector-refresh step and a staging
verification gate, not an architectural blocker.

## What this does not authorize

- No deployment to production or staging.
- No provider session creation or browser-provider credit use.
- No inspection, rotation or modification of production secrets, bindings, databases or provider
  settings.
- No change to `aetherica/xs` or any other repository.
