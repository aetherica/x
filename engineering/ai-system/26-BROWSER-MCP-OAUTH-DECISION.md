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
