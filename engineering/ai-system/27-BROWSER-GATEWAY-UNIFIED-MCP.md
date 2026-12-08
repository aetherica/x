# Unified Aetherica MCP Browser gateway

## Purpose
Expose the hosted Browser tool set through the existing canonical RIGOR-X /mcp connection, preserving one @Aetherica App identity. The browser runtime remains on Render. This does not merge Browser runtime or session storage into the Cloudflare Worker.

## Trust boundary
1. ChatGPT presents its existing RIGOR-X OAuth token only to the canonical Cloudflare /mcp resource. Its OAuth resource server validates the token and supplies the verified owner context.
2. The Worker publishes Browser schemas only when BROWSER_GATEWAY_SECRET is configured.
3. The Worker signs a 20-second HS256 assertion. Claims bind issuer, exact Render gateway audience, owner subject, one exact Browser tool, its derived operation scope, a unique JTI and SHA-256 of the exact request body.
4. Render verifies signature, issuer, audience, owner, tool/scope mapping, clock window, expiry and body digest. It accepts only POST tools/call requests whose name matches the signed claim. A bounded replay cache consumes each JTI once.
5. Render calls the Browser transport through its in-process authenticated handoff. The Browser registry enforces owner-scoped sessions and browser:read, browser:write or browser:submit. Existing URL policy, managed egress proxy, sensitive-field restrictions and explicit submit confirmation remain in force.

The user's RIGOR-X bearer is never forwarded to Render. It is not accepted by the internal gateway or the public Browser OAuth resource. The HMAC assertion is a separate credential with a separate audience, short lifetime and one-tool scope. Never reuse OWNER_KEY_SECRET, database credentials or OAuth signing keys.

## Runtime constraints
- Render must remain one instance because Browser session storage and replay cache are process-local.
- Keep HTTPS and the fixed Render URL; no caller-supplied gateway URL.
- Worker refuses redirects. Render route accepts no query string, no non-POST methods and no unauthenticated request.
- If horizontal scaling is introduced, move replay consumption to a shared atomic store first.
- Shared Browser schemas are in browser/hosted/tool-definitions.ts; the Worker never imports Node-only Browser runtime modules.

## Activation
The code is fail-closed until the same newly generated random value (at least 32 UTF-8 bytes) is installed as BROWSER_GATEWAY_SECRET in both places:
- Render web service x (environment variable), then deploy.
- Cloudflare Worker rigorx-mcp (secret binding), then deploy.

Do not place the value in source, chat, logs, Wrangler vars or a committed .env file. Set it in Render first, then the identical secret in Cloudflare. Until the Worker secret is deployed, Browser tools are not advertised on canonical /mcp. The standalone Render /browser-mcp resource remains unchanged.

## Verification gates
1. Unit tests prove issuer/audience/body/tool/scope binding, expiry, tamper rejection and one-time JTI consumption.
2. Browser Core and RIGOR-X test/typecheck CI must pass.
3. Confirm Cloudflare /mcp tools/list contains all aetherica_browser_* tools while rigorx_* remain.
4. Confirm a RIGOR-X OAuth bearer still gets 401 from the standalone Browser resource.
5. Through the same @Aetherica connection: create session, navigate to a public test page, read, screenshot, close.
6. Verify replay, body tampering, wrong audience and unknown tools are rejected.

This implementation does not add production secrets or alter database schema or OAuth issuers.
