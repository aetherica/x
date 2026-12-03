# Browser MCP OAuth decision and execution boundary

**Decision:** Option A is approved for implementation: Browser MCP is a distinct OAuth resource under the existing Aetherica identity and authorization infrastructure.

## Non-negotiable isolation
- Keep the existing RIGOR-X `/mcp` authentication and token semantics unchanged.
- Browser MCP must have a distinct resource URI, audience, scopes, and signing authority.
- RIGOR-X tokens must never be accepted by Browser MCP, including tokens carrying both audiences.
- Do not change production OAuth routes, DB schemas, migrations, secrets, or deployment configuration without separate approval.
- Reuse identity, sign-in and consent components only through an isolated, reversible extension. Preserve existing client and consent behavior.
- Prefer ES256 with resource-specific keys. Never log, expose or commit token/key material.

## Execution order
1. Security hardening: concrete verifier and DNS resolution-time egress checks; test and document residual network/provider risks.
2. OAuth issuer/resource integration: verify provider-library support and architecture before touching production composition. If separate-resource support cannot be added without altering existing OAuth behavior, stop and propose a minimal design review rather than guessing.
3. Node runtime mount behind explicit feature flag; preserve byte-for-byte behavior when disabled. Include auth bypass, route collision and startup-failure tests.
4. Lifecycle and resource controls: expiry/reconciliation, quotas/time budgets, orphan cleanup, crash recovery, artifact retention and per-owner concurrency.
5. Network egress isolation, connection-time pinning where possible, and provider-side policy verification.
6. CI and staging smoke tests. Live providers, credits, staging and production deployment each require separate approval.

## Approval
Owner approved Option A in chat on 2026-11-28. This is authorization for implementation on a feature branch only, not merge, deployment, production credential access, billing changes, or live provider sessions.

## OAuth library architecture finding

The pinned package is `@cloudflare/workers-oauth-provider@^1.3.0`. Its `OAuthProvider` combined mode is documented as a single-resource provider. Multi-resource support uses the explicit `OAuthAuthorizationServer` + `OAuthResourceServer` composition:

- Authorization server declares a fixed resource catalogue (RIGOR-X `/mcp` and Browser MCP `/browser-mcp`) and shared issuer, scopes, client registration, PKCE, token and revocation endpoints.
- Resource handlers validate a token against their exact resource URI through the authorization server's `validateToken(resource, token)`; audience is checked by the library.
- The existing interactive account/consent implementation must be adapted to the authorization-server API without changing identity/account ownership semantics.
- Both resource endpoints should share the issuer but must enforce distinct resource URIs and operation scopes. Browser tool owner comes only from verified token props/subject.

**Migration risk:** Existing RIGOR-X uses the combined `OAuthProvider` path. Replacing it with the split/multi-resource composition could alter authorization discovery, consent, dynamic registration, client metadata, token grants, and revocation. This must be a dedicated integration commit with compatibility/regression tests before Node mounting. The new standalone JWT verifier is not a substitute for validating tokens issued by the shared OAuth library; the production integration should use the library's resource-aware validation API. Keep the verifier as a separately tested boundary only if a future external issuer requires it.

Reference checked against upstream package v1.3.0 documentation:
- `README.md`: `OAuthProvider` is the combined one-resource mode; split roles are recommended.
- `docs/resource-servers.md`: multi-resource same-worker and split-worker examples, exact resource validation and audience enforcement.
- `docs/authorization-server.md`: `parseAuthRequest`, `completeAuthorization`, PKCE and resource-indicator flow.
