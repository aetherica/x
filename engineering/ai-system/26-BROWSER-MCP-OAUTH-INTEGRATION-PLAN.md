# Browser MCP shared OAuth integration — execution plan

**Status:** architecture contract verified; implementation is not yet committed.
**Branch:** `feature/browser-mcp-oauth-multiresource`
**Decision:** Option A (shared Aetherica identity and authorization server; distinct resource/audience) approved on 2026-11-28.
**Scope:** feature branch only. No merge, deployment, live provider session, production secret access, billing change, schema migration, or production environment edit.

## Verified upstream contract

The repo pins `@cloudflare/workers-oauth-provider@1.3.0`.

- `OAuthProvider` is the combined one-resource composition used today.
- `OAuthAuthorizationServer` supports a fixed resource catalogue and shares issuer, client registry, token endpoint and revocation.
- `OAuthAuthorizationServer.getOAuthApi(env)` exposes the application authorization helpers: `parseAuthRequest`, `describeConsent`, `beginConsent`, `approveConsent`, `denyConsent`, `beginUpstream`, `finishUpstream`, `completeAuthorization`.
- `AuthRequest` includes canonical `resource`; `completeAuthorization({request,...})` binds the grant/token to that resource.
- `OAuthAuthorizationServer.validateToken(resource, token, env)` validates tokens against the exact resource audience and returns decrypted `props`, scope, subject, client ID and expiry.
- `OAuthResourceServer` publishes RFC 9728 metadata, authenticates bearer tokens, enforces audience/expiry and supplies `ctx.props` and `ctx.auth` to its handler.
- The split authorization server serves discovery, token, revocation and registration endpoints; application routes and protected resource paths must be dispatched separately.

Upstream v1.3.0 sources inspected: `src/oauth-provider.ts`, `src/oauth-resource-server.ts`, `examples/split-workers/auth-server/index.ts`, README and authorization/resource-server docs.

## Required architecture

One authorization-server instance per canonical issuer/origin, cached by origin.

Resource catalogue:
- `https://<origin>/mcp` — existing RIGOR-X resource.
- `https://<origin>/browser-mcp` — Browser MCP resource.

Both use the same account registry, sign-in providers, consent/session infrastructure and OAuth KV. Tokens and grants are resource-specific; a token for one audience must fail at the other resource.

Use the v1.3 library's resource-aware APIs, not PR #19's standalone JWT verifier, as the production token validator. The library stores opaque/encrypted tokens and validates them through its own KV record. Keep the independent verifier only if a separately documented external issuer needs it.

## Auth migration seams

1. `deploy/cloudflare-ts/src/auth.ts`
   - Replace `OAuthProvider` composition with `OAuthAuthorizationServer`.
   - Add resource-server composition for `/mcp` and `/browser-mcp`.
   - Change auth helper access from injected `env.OAUTH_PROVIDER` to `authorizationServer.getOAuthApi(env)`.
   - Preserve existing consent page, Google/GitHub/ChatGPT callbacks, Terms acceptance, account pages and approval pages.
   - Keep `AuthRequest.resource` intact through upstream state and `PendingSignup` KV serialization.
   - `finishGrant` must complete the original parsed resource-bearing request.
   - Keep `/mcp` user props (`{owner}`) and token identity semantics compatible.
2. OAuth endpoints
   - Preserve public client registration and metadata behaviour where possible.
   - Explicitly preserve token/revocation path semantics or document/test path changes.
   - Establish issuer/resource metadata precisely; test authorization-server metadata and both protected-resource metadata documents.
   - Verify legacy pre-resource grants/tokens. Do not configure `legacyGrantResource` or a default resource without migration tests proving old records map only to `/mcp`.
3. `deploy/cloudflare-ts/src/app.ts`
   - Route exact `/mcp` through its `OAuthResourceServer`.
   - Dispatch `/browser-mcp` only when an explicit hosted Browser service is supplied; otherwise return a safe disabled response.
   - Route auth protocol endpoints and existing account/terms/approval pages through the correct handlers.
4. Browser transport
   - Refactor `browser/hosted/http-mcp.ts` so production authorization comes exclusively from `OAuthResourceServer` context. Add a handler accepting verified owner/claims from trusted server context; never accept owner IDs from headers, URL, body or untrusted env.
   - Keep protocol checks (POST, JSON, Accept, body limit, JSON-RPC, safe errors).
   - Remove direct custom JWT verifier use from production path. Test RIGOR-X token replay against Browser MCP and cross-audience replay using actual OAuth library tokens.
   - Add operation scopes for browser read/write/submit. At minimum require `browser:read`; gate writes/submission on explicit scopes. Verify tool-to-scope mapping and resource-specific consent copy.
5. Node runtime
   - Browser execution is Node-only. Add explicit opt-in config; disabled must preserve current runtime behaviour.
   - Load provider secrets explicitly only when enabled; never log values.
   - Create/close hosted service once per server lifecycle. Do not launch billable sessions at startup.
   - Add `playwright-core` to deterministic lockfile-backed production dependency and Docker build; ensure Browser runtime dependencies are included in image.
   - Route exact `/browser-mcp` and metadata without auth bypass or route collision; preserve static-file branch.
   - Enforce one-process restriction for SQLite browser store; refuse multi-replica until shared transactional storage exists.
6. Gate 4 lifecycle
   - TTL/expiry, provider reconciliation, orphan cleanup, restart recovery, time budgets, atomic quotas, per-owner concurrency and artifact retention/deletion.
   - Fail closed when provider session status cannot be reconciled.
7. Network egress
   - Resolution-time checks are defence-in-depth only.
   - Add connection-time pinning for browser-owned fetch where possible.
   - Verify provider-side egress restrictions and host OS/network policy before live tests.

## Mandatory regression matrix

- Existing RIGOR-X: account creation/sign-in, upstream callbacks, terms pending/accept/decline, consent binding/CSRF, client registration, CIMD, PKCE S256, code single-use, refresh, revocation, metadata, origin handling, `/mcp` initialize/list/call, owner isolation, account deletion/revocation.
- Resource isolation: RIGOR-X token on Browser MCP => 401; Browser token on `/mcp` => 401; wrong issuer/audience/resource rejected; no multi-audience token; no client-supplied owner.
- Browser scopes: read works with `browser:read`; write/submit denied without respective scopes; explicit submit confirmation retained.
- Browser transport: 1 MiB cap, JSON+SSE Accept, GET 405, RPC parse/shape, sanitized errors, owner-scoped handles, unauthorized/disabled service.
- Runtime: flag off preserves existing responses and avoids Browser initialization; enabled with incomplete config fails startup without printing values; route collision/auth bypass tests; clean shutdown closes store without startup session.
- Docker: lockfile `npm ci`, image build and runtime startup smoke test in CI.
- CI: Cloudflare typecheck/tests, Node tests, Browser Core tests, Node Docker job green. Partial/skipped/cancelled is not full PASS.

## Rollback

- Keep changes on `feature/browser-mcp-oauth-multiresource`.
- No schema change or migration in first implementation.
- Do not merge or deploy.
- On regression, revert the isolated OAuth migration commit; PR #18 and #19 branches remain intact.
- Production OAuth settings/secrets are not read or changed.

## Current evidence / blockers

- GitHub push permission is available in this session.
- A feature branch was created from PR #19 head.
- Upstream v1.3.0 APIs and routing contracts were inspected.
- Local `git clone` failed because this execution environment could not resolve `github.com`; no local typecheck, unit tests or Docker build can currently run.
- Do not push an uncompiled security-sensitive authorization rewrite. Next implementation pass must restore local checkout or another code-edit/test environment, implement the above seams, run tests, then push commits to this branch.
