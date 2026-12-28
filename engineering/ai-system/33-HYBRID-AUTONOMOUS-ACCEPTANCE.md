# Aetherica X — Hybrid Autonomous Execution: Remediation and Acceptance Plan

**Owner decision:** C — Hybrid autonomous architecture, approved 2026-12-29.  
**Canonical repository:** `aetherica/x`, branch `main`.  
**Engineering rule:** direct-main changes only; no branch, PR, fork or production deployment without the corresponding explicit release gate.  
**Status:** validation-contract remediation and the first private hybrid model-gateway implementation are committed on X and XR main; CI and live rollout acceptance are pending. Provider policy, pricing, model identifiers and inference deployment are not configured or enabled.

## 1. Architecture contract

The hybrid system has two model-execution lanes and one execution authority:

- **Host lane (primary):** ChatGPT, Claude or another MCP host provides model reasoning and calls public X MCP tools.
- **Private runtime lane (optional):** X may delegate selected model tasks to private XR through X's internal service binding, only after a provider adapter, policy, quotas and acceptance tests exist.
- **Single control plane:** X owns run state, capabilities, authorization, approvals, action receipts, evidence provenance, verification and delivery.
- **No direct side effects from model output:** output from either lane is an untrusted proposal. Actions must pass through X's registered tool/capability path and the existing approval policy.
- **No host-model callback:** X does not call the host model through MCP Sampling.
- **Boundary:** X is the sole public MCP/OAuth front door. XR remains private; no public XR route, second OAuth surface or duplicate provider credentials. Provider secrets, if later approved, remain in XR only.
- **Persistence:** never persist raw hidden chain-of-thought. Persist only the approved run/evidence/receipt metadata and operational telemetry.

The standalone Python `AgentRuntime` remains a separate self-hosted protocol-1 mode under ADR-012. The TypeScript protocol-2 Worker remains canonical.

## 2. Root-cause findings from the failed runs

The inspected failed L05/L06 runs show that the host submitted structurally incomplete validation answers:

- Some met requirements had no evidence unique to that requirement.
- Enumerated requirement items were omitted or had no item-specific evidence.
- Cited sources lacked current engine-created `SOURCE_CHECK` receipts.
- Some cited evidence had no claim status or no supporting claim linked to the requirement.
- L06 requirements had fewer than two checked independent origin groups.
- QUERY ambiguities and some assumptions remained unresolved or unverified.
- The runs recorded Gate 2.2.0, whose `claim_support_not_independently_established` check conflated semantic assurance with structural validation.

The canonical `main` source already contains Gate 2.3.0, which separates structural validation from semantic assurance. Missing independent semantic-review receipts are now reported separately and are not a structural gate blocker. This does not weaken source checks, requirement/item evidence, claim linkage, independent-origin or numeric-computation requirements.

The production `rigorx-mcp` Worker was still v103 from source commit `481b918905b9a6f711c2f5d30d50818ca365ce28` (Gate 2.2.0). The current `main` source was ahead of that deployed source. This source/runtime drift is a separate rollout blocker. The connected host tool catalogue observed in this session was older still: its `rigorx_verify` description advertised Gate 2.1.0 and it did not expose `rigorx_readiness`, `rigorx_deliver`, `rigorx_recover_run` or `rigorx_contract`. The existing host connection must be refreshed after deployment; source changes alone do not update a cached host catalogue.

## 3. Code remediation committed on main

- The `rigorx_verify` MCP input schema now describes the nested requirement and item answer contract instead of accepting opaque objects.
- The verification tool description derives its gate version from the canonical `GATE_VERSION` constant, preventing a hard-coded version from drifting.
- MCP server instructions require a `rigorx_readiness` dry run before `rigorx_verify`, exact requirement/item evidence mapping, L06 source checks, independent-origin corroboration and claim-bound computation receipts.
- The structured-work plugin skill now gives the same readiness-first process and makes the unique-evidence rules explicit.
- The gate rejects duplicate item-answer IDs rather than silently collapsing them through a Map.
- The production-release smoke job now compares the live `/version` contract, engine-protocol and gate versions with `deploy/release-manifest.json`, in addition to the Worker tag.
- Gate 2.3.0 documentation now correctly states that semantic assurance is separate from structural acceptance.
- This hybrid architecture and its unimplemented boundaries are recorded here and in the host/plugin architecture document.

## 4. Regression and CI acceptance

Required before release:

1. TypeScript strict typecheck.
2. Full Worker unit suite, including MCP tool-list schema assertions and duplicate-item regression.
3. Gate conformance suite, including L06 structural-versus-semantic separation.
4. Security mutation tests; disabling a security guard must fail the suite.
5. Official MCP SDK conformance for stateless and handshake protocol modes.
6. Real Worker OAuth path, Durable Object storage and owner-isolation tests.
7. Portable Node runtime, PostgreSQL storage, SSRF and shutdown tests.
8. CodeQL and dependency audit.
9. Cloudflare Production Release verify job on the exact `main` SHA.

A successful CI run does not imply production deployment or live OAuth acceptance.

## 5. Hybrid runtime implementation gates

The private XR model gateway now has Workers AI and external OpenAI-compatible adapter code, policy-driven route ordering, bounded fallback, per-owner Durable Object budget reservations and an X MCP tool gated by the X feature flag and protected at invocation by the signed XR capability handshake. The owner selected both provider families; provider priority, model identifiers, provider prices, fallback failure list and numeric budget ceilings remain unset. Therefore the XR policy is fail-closed by default, the X feature flag is false, and no paid inference, new provider credential or production deployment has been authorized.

Once configured, acceptance requires:

- Host-only, XR-only and hybrid routing tests with deterministic route receipts.
- Provider timeout, rate-limit, unavailable-provider and malformed-response recovery.
- Fallback only to explicitly enabled providers; no unbounded retry loops.
- Capability allowlists, argument schema validation and tenant isolation.
- No model-generated side effect outside X's execution/approval path.
- No duplicate action execution across fallback; repeated inference requests remain separately metered and bounded by the per-owner budget.
- Budget, token/usage and latency limits enforced before provider calls.
- No secret leakage in logs, receipts, MCP responses or public X.
- Model outputs treated as untrusted; no raw hidden chain-of-thought persistence.

## 6. Live acceptance sequence

1. Deploy the compatible private XR receiver first if an XR protocol change is included; keep XR private.
2. Deploy the X core and front door from the same exact `main` SHA through the manual production workflow.
3. Verify `/version` reports the expected `contract_version`, `engine_protocol`, `gate` and Worker tag.
4. Refresh the existing host connector and confirm its authenticated `tools/list` exposes the new nested `rigorx_verify` schema and current gate description.
5. Run one authenticated task through the host lane. Register acceptance requirements and enumerated items before execution.
6. Record each source and action; run `rigorx_check_source` for every cited external source; link claim statuses and requirement IDs; resolve ambiguities and assumptions; compute-check every numeric L06 claim.
7. Call `rigorx_readiness` with the exact proposed answers. Resolve every blocker before calling `rigorx_verify`.
8. Pass the deterministic gate, complete required stress/optimization stages and deliver the truthful terminal status.
9. For hybrid acceptance, configure the owner-approved XR policy and external secret, then repeat with the optional XR model lane enabled and prove both route orders, fallback boundaries, budget enforcement, approvals, owner isolation and no duplicate side effects.
10. Re-run L06 acceptance against the deployed versions and retain the source SHA, Worker versions, workflow run IDs and redacted receipts.

## 7. Acceptance states

- **SOURCE_CI_PASS:** all required CI/security checks pass on the exact main SHA.
- **DEPLOYMENT_CONTRACT_PASS:** live `/version` matches the release manifest and Worker tag.
- **HOST_CONTRACT_PASS:** refreshed host schema and authenticated MCP conformance pass.
- **HOST_LANE_ACCEPTED:** an authenticated end-to-end host-driven task passes its declared gate.
- **HYBRID_LANE_ACCEPTED:** optional XR model routing and fallback pass all provider, budget, privacy and execution-safety tests.
- **PRODUCTION_ACCEPTED:** all applicable states above pass; no status is inferred from another.

Do not label the hybrid system production-accepted while the XR model adapter, provider policy or live hybrid acceptance remains unimplemented.
