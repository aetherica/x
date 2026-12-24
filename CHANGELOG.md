# Changelog

This project is in pre-release development. Entries summarize notable changes; they are not a guarantee of stable API compatibility.

## Plugin package 1.0.4 — 2026-12-24 (consolidation status)

The public plugin manifests already declare `1.0.4`; this entry records the coordinated X/XR source consolidation, not a claim that every external acceptance gate is complete.

### Included in the 1.0.4 product scope
- Canonical public X MCP/OAuth front door with the private XR runtime reachable only through the X-owned service binding; no public XR ingress or duplicate provider credentials.
- Signed `xr-internal-v1` HMAC dispatch from X to XR, with the shared dispatch-secret binding present on both deployed Workers (secret values are never stored in source or release notes).
- Per-owner topic memory, lexical retrieval, persistent multilingual vector memory, hybrid semantic/lexical retrieval, tenant isolation, provenance and explicit record deletion.
- XR memory schema with pgvector, pinned 1024-dimensional BGE-M3 profile, lexical fallback, reciprocal-rank fusion and account-wide embedding budget.
- Twelve-stage Protocol-v2 workflow, L01-L06 controls, Gate 2.2.0 implementation, current source-check receipts and explicit epistemic limits.
- X verify/deploy/smoke workflow run 51373819699 and XR validation/deploy workflow run 51574358793 passed on their respective main commits.

### Release gates still open
- The canonical gate implementation is 2.2.0, but `deploy/release-manifest.json` and the MCP tool description still report 2.1.0; these contract fields and their regression test must be synchronized before the production release commit.
- Authenticated same-session X→XR production memory acceptance remains pending: bilingual write/search/delete, tenant-negative checks, post-delete absence and real deployed BGE-M3 inference. The inspected Neon memory tables currently contain zero rows.
- No `v1.0.4` Git ref was found in either repository; the formal tag/release record remains outstanding.
- Plugin installation/marketplace metadata refresh is separate from repository source versioning and is not confirmed by this source audit.

## 0.4.1 — 2026-12-07

### Changed
- Align the Cloudflare MCP server and Python package metadata on release version `0.4.1`. This version change does not imply completion of external provider integrations or the separate Browser MCP release gates.

## Unreleased

### Security and decision integrity
- Gate 2.2.0 in the canonical Protocol-v2 TypeScript engine: L06 now requires a current successful engine-created SOURCE_CHECK receipt for every cited external source; only checked independent origins count; later failed or stale checks invalidate prior success. L06 also blocks recorded unresolved ambiguities, unverified assumptions, and factual supporting claims without an authenticated independent semantic-review receipt. Verification results carry an explicit epistemic boundary; `rigorx_verify_claim` now labels exact-quote presence separately from semantic support and claim truth; memory `run_validated` provenance preserves the original boundary and is explicitly structural-only. This intentionally prevents unconditional L06 completion until an independent claim-review path exists; retrieval, exact-quote presence and deterministic computation are not treated as proof of real-world truth.

### Added
- Vercel ingress verification and contract hardening: `deploy/scripts/verify-vercel-ingress.mjs` performs a read-only identity, metadata and optional gated-Browser check without deploying or printing the optional Vercel automation-bypass value; `deploy/test/verify-vercel-ingress.test.mjs` and `deploy/test/release-manifest.test.mjs` cover the verifier and manifest; `.github/workflows/deployment-contract.yml` runs the offline contract tests, and Browser Core CI now runs `browser/api/*.test.ts`. The release manifest records Vercel as read-only `ingress-only`. See `docs/infra/vercel-ingress-runbook.md`.
- Zero-cost architecture enforcement (`tests/test_zero_cost_policy.py`) and a canonical service-ownership/secret-name inventory (`docs/infra/service-ownership.md`); refreshed the free-tier ledger and production-environment notes.
- `rigorx_verify_claim` (2026-11-29): checks one claim against its source for anyone, no run needed. RIGOR-X fetches the page itself (same guarded path as `rigorx_check_source`) and answers VERIFIED only when the page text contains the quoted passage word for word; otherwise NOT_VERIFIED with the reason (unreachable, refused, passage not on the page with how close it came, not a text page, or text near the passage addressing an AI). VERIFIED is stated as "the source contains this passage", not as proof of the claim. In MCP Apps hosts (Claude, ChatGPT, VS Code ...) the result is an interactive card (`ui://aetherica/verify-claim`): verdict, the claim beside the passage in context, source, and buttons to open the page with the passage highlighted (URL text fragment), ask the assistant to show it in its own browser, or check again. One fetch of the daily source-check budget, reserved before fetching; nothing stored.
- Aetherica account: sign-in with Google, GitHub or ChatGPT into one account (registry in Cloudflare D1 storing only provider subjects and timestamps), sign-in methods managed on `/account`, provider choice on the consent, account and approval pages.
- Deterministic 11-stage pipeline controller, typed artifacts, verification gates, bounded re-entry and durable SQLite event/snapshot storage.
- Registry validation/resolution, adaptive reasoning controls, transparent adaptive intensity and analysis-mode profiles.
- Fail-closed command runtime and bounded live model/tool loop with injected backend and host callbacks.
- OpenAI-compatible HTTPS transport, CLI entry points, slash-command catalogue integration, and optional heuristic domain routing.
- Crosswalk validator for the canonical 18 Functional Groups and candidate command-library categories.
- CI matrix for Python 3.13/3.15, lint, tests, source/wheel build and installed-wheel smoke checks.
- Apache License 2.0 adoption for the RIGOR-X core repository, with NOTICE, trademark policy, open-source contribution terms, and optional service monetization boundaries.

### Changed
- Discovery layers (Source Intelligence Gate) re-implemented to the owner's twelve: DL01 direct, DL02 surface, DL03 deep, DL04 dark, DL05 archive, DL06 local media, DL07 social media, DL08 alternate media, DL09 mainstream media, DL10 independent journalism, DL11 conspiracy theory, DL12 blog. The old D01–D09 domains had no dark, blog or independent-journalism layer and merged direct with surface. Old IDs are still accepted and stored records keep their meaning. DL04 and DL11 sources cannot meet a requirement alone.
- Dark web (DL04): onion sources are checked through a Tor egress (SOCKS5h, name resolved inside Tor) on the Node runtime (`TOR_SOCKS_URL`, or `TOR_ENABLED=1` in the container, which starts Tor); Tor2web gateway URLs are checked as the onion itself; only text and HTML are downloaded over Tor. Without an egress (Cloudflare) the check reports NOT_CONNECTED.
- Deep web (DL03): OpenAlex work record (citations, open-access status and location, retraction flag) for DOIs and arXiv IDs; an OpenAlex retraction fails the source like a Crossref one.
- Independence groups: on multi-author platforms (X, GitHub, YouTube, LinkedIn, Medium …) the origin is the account, not the whole platform, so two different people are no longer counted as one source.

### Fixed
- Google and GitHub sign-in on the Cloudflare Worker: the provider token exchange, the OIDC signing-key fetch and the GitHub profile fetch now use `redirect: "manual"` and reject a redirect themselves. `redirect: "error"` throws in workerd ("Invalid redirect value") unless the `fetch_redirect_error` compatibility flag is set, so every Google and GitHub sign-in on `x.aetherica.workers.dev` failed at the token exchange before any request reached the provider. Reproduced under `wrangler dev` with the production compatibility flags; the same code path is unchanged for the Node runtime, where `"error"` is supported.
- OIDC sign-in: Google/OpenAI ID tokens are verified with RS256 against fixed provider JWKS endpoints before claims are trusted; provider fetches use redirect rejection, bounded JWKS reads and timeouts.
- Account registry: serialize identity linking/unlinking and enforce conditional writes so concurrent requests cannot create duplicate provider links or remove the last sign-in method.
- Scheduled monitoring: probe production only; waking free staging and running the quota/database guard now require explicit manual opt-in.
- Browser MCP consent again names remote browser access when `browser:access` is requested, and the production smoke workflow again runs on `main` pushes while keeping staging and quota checks manual.
- Production release now fails closed unless the core Worker and front-door checkouts both equal the dispatch `main` SHA; the front-door step no longer tags a possibly newer checkout.
- `abcnews.go.com` was never classified as mainstream media (its registrable site is go.com).
- Think tanks and NGOs were classified as "alternative media"; they are now surface web unless declared.
- Release maturity and capability claims distinguish implemented, tested, verified, partial, planned and host-integration-dependent functionality.
- CI workflows pin checkout/setup actions by immutable commit SHA and use read-only repository permissions.
- Root README, contributor guidance, and repository licensing policy consistently identify RIGOR-X as Apache-2.0 open-source software; paid services are optional and do not restrict open-source rights.
- Removed the superseded proprietary subscription license and deployment addenda from the active repository document set.

### Added (WS32, Cloudflare Worker — the canonical engine)
- Engine protocol 2: twelve distinct stages, six levels with level-dependent mandatory stages, pre-registered requirements, coverage gate 2.0.0, plan graph, assumptions, stress test, OPTIMIZE loop guard, disclosures at DELIVER, value statuses, autonomy tiers.
- Tools: `rigorx_list_runs`, `rigorx_usage`, `rigorx_compute` (SI dimensional analysis), `rigorx_check_source`, topic memory (`rigorx_memory_topic`, `_write`, `_recall`, `_delete`), `rigorx_humor_policy`; `rigorx_resolve_commands` now works on the Worker.
- MCP 2026-07-28 (stateless) alongside the handshake era; per-owner quotas; schema migrations; random per-owner profile IDs.
- CI: real Worker auth path and Durable Object storage under `wrangler dev`, type check, conformance suite, memory benchmarks, compute differential test against pint, slash catalogue sync.

### Security and integrity (2026-11-26 engineering audit)
- Source checks follow redirects manually and check every hop (IPv4/IPv6 special-purpose ranges in every spelling, local names, ports, loops, at most 10 hops); the quota is reserved before any external fetch.
- Gate 2.1.0: claims linked by requirement IDs or shared evidence; numeric claims bound to a computation that checked their own value; single-use, expiring approvals bound to one operation; dependency integrity; canonical source independence; retraction and fringe-corroboration checks.
- Topic memory: atomic operations (storage transactions), merge preflight, move-collision check, whole-word short-token recall, scoped supersession, run_validated bound to a validated claim by SHA-256.
- Router risk floor for explicit low levels and a multilingual risk lexicon; compute exponents validated (no runtime exceptions); MCP request limits (1 MiB, depth 32, string/integer IDs).

### Node runtime: account registry and clearer storage errors (2026-11-27)
- The shared account registry (sign-in methods linked into one account, terms accepted once per version) now runs on the Node runtime: SQLite (the D1 migration files) or PostgreSQL (migration 2: `rigorx_private.accounts`/`identities`, same RLS and privilege rules).
- Configuration and connection errors name the fix: password placeholder, copied `…`/curly quotes, `DATABASE_URL=` prefix or quotes, unencoded password, transaction pooler port; IPv6-only direct host, unknown host, wrong pooler cluster or user, wrong password, TLS CA, refused connection, paused project. Warnings are logged before connecting.
- Version-conflict retries wait a short random time (no lockstep collisions or starvation under load).
- Rollout: apply migration 2 to the database before deploying this release (the server refuses a schema without it; a running server is unaffected).

### PostgreSQL storage for the Node runtime (2026-11-27)
- `STORAGE=postgres` (for example Supabase): each owner's engine database stored as one snapshot row, written with compare-and-swap under a per-owner advisory lock; bounded retries on version conflicts; deletion tombstones (generation) so a stale operation cannot recreate a deleted account; account deletion, tombstone and OAuth grant/token removal in one transaction; HMAC-keyed owner rows with secret rotation; SHA-256, integrity and schema checks before a snapshot is used; snapshot size limit. OAuth KV in PostgreSQL with Workers KV TTL semantics (one conformance suite for both KV stores). Private schema with RLS and no API-role privileges; explicit, locked migration command; fail-closed startup on a missing or incompatible schema. Session pooler only (port 6543 refused), mandatory TLS with certificate and hostname verification. Cloudflare production code unchanged.
- Node runtime test: the landing page at `/` (the pipeline was red on main since 4fe5204).

### Portable Node runtime (2026-11-26)
- `deploy/node`: the same application (MCP, OAuth, approvals, quotas, engine) on `node:http` for staging or backup hosting: one SQLite file per owner (the Durable Object boundary), a SQLite KV with Workers KV TTL semantics for OAuth, a connection-time SSRF address check, startup validation, graceful shutdown, Dockerfile and `.env.example`. `src/app.ts` holds the platform-neutral application; `src/index.ts` binds it to Cloudflare (production unchanged). CI runs the Worker's auth probe and the official MCP SDK client against the Node runtime with real OAuth tokens and builds the container.

### Aetherica sign-in (2026-11-26)
- Sign-in, approval, privacy, terms and home pages carry the Aetherica brand in one card design (light/dark, phone-first): "Allow <app> to use Aetherica?", Cancel/Continue, a one-line Terms/Privacy notice; the redirect host stays visible. Pages send CSP, `frame-ancestors none` and X-Frame-Options DENY. MCP serverInfo title is "Aetherica"; tool names keep the `rigorx_` prefix.

### Release hardening (2026-11-26)
- Resilience policy (retries, deadlines, circuit breakers, bulkhead), DNS-verified source fetches, idempotency keys, engine-verified user approvals (`rigorx_request_approval`), account data deletion, suspension, source-check quota, OIDC azp/iat/nonce, `/version` and `/health`, structured logs, commit-tagged deploys, discovery gap register; rollback-compatible storage; mutation test in CI.
- Router: a destructive action with no risk vocabulary ("/l01 delete production database") was routable at L01; it now has an L05 floor (L03 for one broad term such as "format"), found by post-deploy verification.

### Changed (2026-11-27 user-facing surface)
- MCP tools reduced from 24 to 19, with plain titles ("Start a structured task", "Check the work", "Remember a note", …); tool names are unchanged. Removed from MCP: `rigorx_usage`, `rigorx_delete_run`, `rigorx_memory_delete`, `rigorx_delete_account_data` (now on the account page) and `rigorx_humor_policy` (internal helper). `rigorx_memory_topic` no longer deletes topics and is no longer marked destructive.
- New `/account` page: the user signs in with Google (15-minute session, HttpOnly cookie scoped to `/account`, CSRF token on every form) to see today's usage and delete a task, a topic with its notes, or all data (typed confirmation). Privacy policy and the plugin skill point there.

### Added (2026-11-26 audit, scope C)
- Owner-authored command set `library/rigorx-commands/` (48 candidate entries `RXC-001`…`RXC-048`: 42 MACRO task modifiers, 6 UI/MENU host commands) with its own validator in CI. It stays separate from the fixed 999-entry research corpus and may not repeat any corpus name or alias. The Worker bundle now holds both (1,047 entries, corpus first); the frozen Python resolver reads the corpus only.

### Fixed (2026-11-26 audit, scope A)
- README: the Worker is described as the canonical protocol-2 engine with 24 tools and one runtime dependency; the retired Python parity claim and "same tools" wording were removed, and the Python engine is labelled as the frozen protocol-1 reference (ADR-012).

### Fixed (2026-11-26 connector test)
- `data.level` at CLASSIFY and ASSESS_COMPLEXITY accepts the short codes `L01`–`L06` (any case) and normalizes them to the full level name; the stage guidance lists the full names.
- Finished runs return host-disclosed DELIVER limitations in `disclosed_limitations` (count, SHA-256 digests and lengths; the text is still not stored), next to the engine's own `limitations`.

### Added (2026-11-26 engineering audit)
- Source Intelligence Gate (`src/sources.ts`, tool `rigorx_assess_sources`): canonical identity, nine source domains, independence groups, lifecycle verdicts, claim-level cross-checks; Crossref (metadata, retractions) and Wayback lookups in `rigorx_check_source`; HTML metadata and injection signals.
- Circular transparent Aetherica icons (static assets, MCP `serverInfo.icons`, sign-in pages).
- Regression tests for every finding (`test/audit.test.ts`, `test/sources.test.ts`), workerd transaction probe, Chromium render check, CPU benchmark (`scripts/bench.ts`), live source check (`scripts/live_source_check.ts`).

### Changed (WS32)
- Text policy accepts Chinese, Japanese and Thai text; dense scripts count two units for minimum length.
- Tasks without a router signal are UNKNOWN and need a declared level and stakes.
- The Python engine is the frozen protocol-1 reference (ADR-012); Python/TypeScript parity is replaced by the conformance suite.

### Removed
- Static shared-token ("spike token") access to the Cloudflare MCP server: OAuth sign-in is the only credential for `/mcp` (WS32 P0.1).
- The Python Cloudflare Worker spike (`deploy/cloudflare`), superseded by the TypeScript Worker and sharing its Worker name.

### Known limitations
- No stable release/tag yet; package version remains `0.4.0.dev0`.
- External model/provider and host-plugin integrations require an integrating host and have not been acceptance-tested end-to-end in this repository.
- No claim of production autonomous-agent readiness, certification, or implementation of every catalogued command.
- Full-history rights/provenance audit and third-party license compatibility review remain separate release gates.
