# Aetherica Hybrid Model Gateway — Implementation Contract

**Owner decision:** Hybrid Architecture C; both Workers AI and an external OpenAI-compatible provider, with policy-controlled fallback.  
**Public control plane:** `aetherica/x` only. **Private execution runtime:** `aetherica/xr` only.  
**Status:** source implementation committed on both `main` branches; CI and live acceptance pending. No provider policy or production inference is enabled by this document.

## 1. Request path

```text
MCP host
  └─ rigorx_model_execute
       └─ public X MCP / OAuth
            └─ authenticated, signed X → XR service binding
                 └─ private XR model gateway
                      ├─ Cloudflare Workers AI adapter
                      └─ external OpenAI-compatible adapter
```

X authenticates the owner and remains the only control plane. XR derives the tenant from the authenticated X envelope. Model output is an untrusted proposal; it cannot execute tools, mutate data or bypass X approvals. No public XR route, second OAuth surface or external provider credential is added to X.

## 2. Provider adapters and routing

- Workers AI uses the existing private XR `AI` binding. Its text-generation model identifier is configured independently from the existing BGE-M3 embedding model.
- The external adapter uses an HTTPS OpenAI-compatible `/chat/completions` endpoint. Base URL, model name and API key are configured only on XR; the API key must be a Cloudflare Worker secret named `XR_MODEL_EXTERNAL_API_KEY`, never a Wrangler variable or repository value.
- The owner-supplied `XR_MODEL_POLICY_JSON` selects the order. Both provider names must be present exactly once. The implementation does not choose which provider is primary.
- Fallback is bounded to the other enabled provider, at most once. It is allowed only for explicitly listed `UNAVAILABLE`, `TIMEOUT`, `RATE_LIMIT` or `INVALID_RESPONSE` failures. Policy errors and budget exhaustion do not trigger fallback.
- There are no unbounded retries. Provider responses are size-checked and usage metadata is validated.

## 3. Budget enforcement

XR persists UTC-day ledgers in each owner's Durable Object and in a separate global budget Durable Object. Reservation and settlement are transactional within each ledger; a provider call starts only after both reservations succeed.

- Workers AI: per-owner (`workers_ai_daily_requests` and `workers_ai_global_daily_requests`) and global XR (`workers_ai_global_daily_requests`) daily request ceilings; attempted calls count against the ceilings, including failed calls.
- External provider: per-owner and global XR daily USD-micro budgets, a per-call USD-micro ceiling and configured input/output price per million tokens.
- Before an external request, XR estimates a conservative upper bound using UTF-8 input bytes, per-message overhead and the configured output-token ceiling; it rejects requests whose estimate exceeds the per-call cap, then reserves the full per-call ceiling against both daily ledgers. On success, unused reservation is released during settlement.
- On success, XR settles the reservation using provider-reported usage; abandoned reservations remain reserved for 24 hours so a crash cannot immediately release potentially billable spend. Failures after dispatch that may have incurred provider charges consume the full reserved per-call ceiling; pre-dispatch configuration/authentication failures release it.
- If policy, prices, budgets, model IDs or provider credentials are absent/invalid, inference fails closed. No guessed budget, free-tier assumption or paid fallback is enabled.

USD micro-units: 1 USD = 1,000,000 micros. Provider price values are owner-supplied in USD micros per million tokens and must match the selected provider's current billing terms.

## 4. Policy configuration

XR deployment materialization accepts these environment inputs:

- `XR_MODEL_POLICY_JSON`: policy JSON (empty means disabled).
- `XR_MODEL_EXTERNAL_BASE_URL`, `XR_MODEL_EXTERNAL_NAME`.
- `XR_MODEL_WORKERS_AI_NAME`.
- `XR_MODEL_EXTERNAL_API_KEY`: provision separately as a Worker secret; never passed to the materializer.

An enabled policy must include both providers, an explicit route order, fallback failure list, input/output ceilings, per-owner and global Workers AI request ceilings, per-owner and global external daily/per-call cost ceilings, and external input/output price rates. The materializer and runtime reject incomplete configuration. Non-secret policy and model endpoint values are configured on XR; the external API key is an XR Worker secret only. X separately requires `XR_MODEL_INFERENCE_ENABLED=true` before it advertises the MCP tool. The flag gates discovery; on invocation, X also requires the signed XR capability handshake to report `model_inference=true`. The flag is currently committed as `false`.

No model IDs, external vendor, provider order, prices, budget caps or fallback conditions have been selected by the owner yet. Until those values are supplied and deployed through the controlled release, the tool remains unavailable.

## 5. Regression and acceptance

Required tests include policy parsing and rejection, provider response validation, tenant-scoped budget reservation/settlement/release, abandoned-reservation expiry, per-call and daily budget exhaustion, provider timeout/rate-limit/unavailable/malformed-response behavior, both route orders, bounded fallback, no fallback on budget/policy errors, MCP tool visibility gating, signed private dispatch, tenant isolation and no model-output side effects.

Release acceptance is separate from source CI:
1. Validate exact X and XR main SHAs and both CI suites.
2. Configure provider IDs and policy only after owner-approved values exist; provision the external key as an XR Worker secret.
3. Deploy XR first, privately, with the policy enabled.
4. Verify the signed capability handshake reports `model_inference=true`.
5. Enable X's `XR_MODEL_INFERENCE_ENABLED` flag and deploy X from a compatible main SHA.
6. Refresh the MCP host and confirm `rigorx_model_execute` appears only when the private capability is present.
7. Test both providers, both route orders, all fallback cases, cost ceilings, daily limits, tenant isolation, redacted logs and action-safety boundaries.
8. Keep production acceptance false until every live test passes.

Never infer production acceptance from a passing test suite or a successful deployment alone.
