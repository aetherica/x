# Aetherica Production Go-Live Runbook

Last verified: 2026-11-29

## Production topology currently verified

| Surface | Production endpoint | Observed state |
|---|---|---|
| Public site | https://aetherica.aetherica.workers.dev/ | Responds over HTTPS |
| API front door | https://x.aetherica.workers.dev/ | Cloudflare Worker |
| API health | https://x.aetherica.workers.dev/health | `ok: true` |
| Lab entry | https://x.aetherica.workers.dev/ai | OTP sign-in UI |
| OAuth metadata | https://x.aetherica.workers.dev/.well-known/oauth-authorization-server | Metadata responds |
| Privacy | https://privacy.aetherica.workers.dev/ | Responds over HTTPS |
| Terms | https://terms.aetherica.workers.dev/ | Responds over HTTPS |
| Database | Supabase project `jlobzwneufhzgpdszsau` | ACTIVE_HEALTHY, PostgreSQL 17 |

The Cloudflare `x` Worker has service bindings to `rigorx-mcp` and `rigorx-lab`. The production API reports version `0.4.0.dev0` and commit tag `10f4b5cb80b3`. The Lab Worker reports version `0.4.0.dev0`.

## Do not route production traffic to these candidates

### Vercel project `x`

The latest inspected deployment is marked READY by Vercel, but requests to the root, `/health`, and OAuth metadata returned HTTP 500 `FUNCTION_INVOCATION_FAILED`. The project had no environment variables in the inspected inventory, and the build skipped TypeScript typechecking because TypeScript was unavailable. This is not a healthy production deployment. Keep it isolated until its runtime, build output, environment, and authentication are corrected and smoke-tested.

### Render release candidate

The candidate service `aetherica-browser-mcp-rc` is not a healthy browser service. It was built from `deploy/node/Dockerfile`, then failed startup due to missing `PUBLIC_ORIGIN` and Google OAuth credentials. Do not copy credentials from another environment. The established Render Node service is documented by the repository as staging/backup, not the production system of record; its PostgreSQL storage is not automatically interchangeable with Cloudflare Durable Objects/KV/D1 state.

## Browser service status

The repository's local browser MCP uses stdio with local Firefox/GeckoDriver. The hosted browser documentation is preparation-only. Cloudflare Browser Run is a possible hosted execution backend, but an authenticated Worker adapter, per-owner session isolation, navigation and subresource URL checks, egress/SSRF controls, robots/pacing enforcement, budgets, and destructive-action approval still require implementation and tests. Until these controls are demonstrated, do not expose remote browser control publicly.

## Custom domain

The Cloudflare zone `aetherica.eu.org` was observed as pending. Cloudflare assigned:
- `christian.ns.cloudflare.com`
- `colette.ns.cloudflare.com`

The registrar delegation must be updated by the domain owner. Until Cloudflare confirms activation and TLS, use the verified `workers.dev` production URLs.

## Release gates

1. Verify current source commit and deployment provenance for each Cloudflare Worker.
2. Run repository tests, type checks, and production build from the exact release commit.
3. Verify authentication and owner isolation for every public API route; verify unauthenticated requests fail closed.
4. Verify persistence read/write using a non-destructive test account or fixture; do not alter or delete existing production rows.
5. Implement and test the hosted browser security boundary before enabling browser routes.
6. Deploy to a staged version, run smoke tests, then promote with a rollback target recorded.
7. Re-run HTTPS, health, sign-in, OAuth metadata, MCP, persistence, and security smoke tests after promotion.
8. Confirm custom-domain DNS/TLS separately; do not conflate workers.dev availability with custom-domain activation.

## Safety rules

- Do not weaken the Python MCP loopback-only guard without verified remote authentication and owner scoping.
- Do not publish unauthenticated browser-control routes.
- Do not invent or copy secrets; provision credentials through the provider's secret manager.
- Do not migrate, truncate, or rewrite production data as part of a deployment smoke test.
- Do not treat a provider's deployment status label as proof that the application is healthy; verify real HTTP behavior.
