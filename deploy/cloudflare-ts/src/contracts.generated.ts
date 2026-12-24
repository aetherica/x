// GENERATED FILE - DO NOT EDIT. Source: contracts/protocol-v2/contract.json
// Regenerate with: python contracts/scripts/generate_bindings.py

export const CONTRACT_VERSION = "2.1.0";
export const CONTRACT_PROTOCOL_VERSION = "2.0.0";
export const CONTRACT_GATE_VERSION = "2.3.0";
export const CONTRACT_MINIMUM_VERSION = "2.0.0";
export const CONTRACT_MAXIMUM_EXCLUSIVE = "3.0.0";
export const CONTRACT_FEATURES = [
 "protocol-v2",
 "readiness",
 "recovery",
 "delivery-disclosure",
 "idempotency",
 "requirement-corroboration",
 "semantic-assurance",
 "xr-internal-v1"
] as const;
export const CONTRACT_STAGES = [
 "QUERY",
 "CLASSIFY",
 "SELECT_METHODS",
 "ASSESS_COMPLEXITY",
 "IDENTIFY_CAPABILITIES",
 "PLAN",
 "EXECUTE",
 "EVALUATE_EVIDENCE",
 "VALIDATE",
 "STRESS_TEST",
 "OPTIMIZE",
 "DELIVER"
] as const;
export const CONTRACT_LEVELS = [
 "L01_BASIC",
 "L02_STANDARD",
 "L03_DEEP",
 "L04_COMPLEX",
 "L05_CRITICAL",
 "L06_HYPER_RIGOROUS"
] as const;
export const CONTRACT_STAKES = [
 "low",
 "medium",
 "high",
 "critical"
] as const;
export const CONTRACT_STAGE_STATUSES = [
 "NOT_STARTED",
 "IN_PROGRESS",
 "COMPLETED",
 "AUTO_SKIPPED",
 "PARTIAL",
 "BLOCKED",
 "FAILED"
] as const;
export const CONTRACT_RUN_STATUSES = [
 "IN_PROGRESS",
 "PARTIAL",
 "BLOCKED",
 "VALIDATION_FAILED",
 "COMPLETED",
 "DELIVERED_WITH_LIMITATIONS",
 "DELIVERED_UNVERIFIED",
 "CANCELLED"
] as const;
export const CONTRACT_TERMINAL_STATUSES = [
 "COMPLETED",
 "DELIVERED_WITH_LIMITATIONS",
 "DELIVERED_UNVERIFIED",
 "CANCELLED"
] as const;
export const CONTRACT_DELIVERY_STATUSES = [
 "COMPLETED",
 "DELIVERED_WITH_LIMITATIONS",
 "DELIVERED_UNVERIFIED",
 "CANCELLED"
] as const;
export const DELIVERY_DISCLOSURE_TEXT = {
 "COMPLETED": "Delivered: every registered requirement was answered, the structural gate passed, and no engine or host limitation remains to disclose.",
 "DELIVERED_WITH_LIMITATIONS": "Delivered with limitations: this result is issued together with the disclosures below. Structural validation establishes record completeness and consistency only; it does not establish semantic support or real-world truth. Every item listed as unmet, unverified, unknown, broken or single-origin must be read exactly as stated.",
 "DELIVERED_UNVERIFIED": "Delivered unverified: no structural validation was passed at this run's level. Treat every claim as unverified and every number as unchecked.",
 "CANCELLED": "Cancelled: no result was delivered."
} as const;
export const DELIVERY_REQUIRED_DISCLOSURES = [
 "unmet_requirements",
 "missing_capabilities",
 "unverified_assumptions",
 "broken_scenarios",
 "unknown_values",
 "single_origin_requirements"
] as const;
export const AMBIGUITY_RESOLUTIONS = [
 "resolved",
 "accepted_risk",
 "out_of_scope",
 "open"
] as const;
export const CORROBORATION_MODES = [
 "single_origin",
 "independent_origins"
] as const;
export const AUTONOMY_TIERS = [
 "A0",
 "A1",
 "A2",
 "A3",
 "A4",
 "A5"
] as const;
export const OPERATION_STATUSES = [
 "done",
 "failed",
 "not_done"
] as const;
export const CONTRACT_CLAIM_STATUSES = [
 "ESTABLISHED",
 "VERIFIED",
 "SUPPORTED",
 "PROBABLE",
 "PLAUSIBLE",
 "HYPOTHESIS",
 "UNVERIFIED",
 "UNKNOWN",
 "CONTRADICTED",
 "FAILED",
 "BLOCKED"
] as const;
export const CONTRACT_SUPPORTING_STATUSES = [
 "ESTABLISHED",
 "VERIFIED",
 "SUPPORTED"
] as const;
export const CONTRACT_DISQUALIFYING_STATUSES = [
 "CONTRADICTED",
 "FAILED",
 "BLOCKED"
] as const;
export const VALUE_STATUSES = [
 "KNOWN",
 "ZERO",
 "UNKNOWN",
 "NOT_COLLECTED",
 "UNAVAILABLE",
 "NOT_APPLICABLE"
] as const;
export const UNKNOWN_VALUE_STATUSES = [
 "UNKNOWN",
 "NOT_COLLECTED",
 "UNAVAILABLE"
] as const;
export const EVIDENCE_ENGINE_TYPES = [
 "HOST_REPORTED_ACTION",
 "COMPUTE_RECEIPT",
 "SOURCE_CHECK"
] as const;
export const EVIDENCE_HOST_TYPES = [
 "SOURCE",
 "USER_APPROVAL",
 "SEMANTIC_REVIEW"
] as const;
export const EVIDENCE_VERIFICATION_MODES = [
 "HOST_REPORTED",
 "ENGINE_VERIFIED"
] as const;
export const PROVENANCE_FIELDS = [
 "source_layer",
 "origin_ref",
 "derived_from",
 "publisher",
 "access",
 "primary",
 "as_of"
] as const;
export const DISCOVERY_LAYERS = [
 "DL01",
 "DL02",
 "DL03",
 "DL04",
 "DL05",
 "DL06",
 "DL07",
 "DL08",
 "DL09",
 "DL10",
 "DL11",
 "DL12"
] as const;
export const UNCORROBORATED_LAYERS = [
 "DL04",
 "DL11"
] as const;
export const CONTRACT_VERIFICATION_LEVELS = [
 "structural",
 "sources_resolved",
 "computations_checked"
] as const;
export const SEMANTIC_ASSURANCE_STATUSES = [
 "NOT_INDEPENDENTLY_REVIEWED",
 "HOST_CLAIMED_INDEPENDENT_REVIEW",
 "INDEPENDENTLY_REVIEWED",
 "NOT_APPLICABLE"
] as const;
export const EPISTEMIC_BOUNDARIES = [
 "SOURCE_RESOLUTION_IS_NOT_CLAIM_SUPPORT: SOURCE_CHECK proves retrieval and metadata capture only.",
 "CLAIM_STATUS_IS_HOST_ASSESSED: ESTABLISHED, VERIFIED and SUPPORTED labels are not independently adjudicated by this engine.",
 "REAL_WORLD_TRUTH_IS_NOT_ESTABLISHED: neither source retrieval nor exact-quote presence proves semantic entailment or real-world truth.",
 "ASSUMPTION_STATUS_IS_HOST_ASSESSED: a verified assumption label is still supplied by the host; inspect its evidence and consequences.",
 "INDEPENDENCE_IS_NOT_TRUTH: two distinct checked origins reduce single-source risk but can still repeat the same error or share a common cause."
] as const;
export const READINESS_STATUSES = [
 "READY",
 "AWAITING_VALIDATION",
 "NEEDS_PRIOR_STAGES",
 "NEEDS_EVIDENCE",
 "NEEDS_CLAIM_SUPPORT",
 "NEEDS_OPERATION_COMPLETION",
 "NEEDS_CORROBORATION",
 "UNMET",
 "VALIDATION_FAILED",
 "CLOSED",
 "UNASSESSED"
] as const;
export const READINESS_TOP_LEVEL_STATUSES = [
 "READY_TO_VALIDATE",
 "NOT_READY",
 "VALIDATION_FAILED",
 "CLOSED"
] as const;
export const RECOVERY_STATUSES = [
 "CONSISTENT",
 "RECOVERED",
 "IRREPARABLE"
] as const;
export const RECOVERY_EVENT_TYPE = "RUN_RECOVERED";
export const CONTRACT_OPERATIONS = [
 "start_run",
 "get_run",
 "submit_stage",
 "record_evidence",
 "report_action",
 "verify",
 "deliver_run",
 "readiness",
 "recover_run",
 "reenter",
 "cancel_run",
 "delete_run",
 "list_runs",
 "usage",
 "profile",
 "compute",
 "evidence_for_check",
 "record_source_check",
 "reserve_fetch",
 "memory_topic",
 "memory_write",
 "memory_recall",
 "memory_delete",
 "assess_sources",
 "delete_account_data",
 "request_approval",
 "approval_view",
 "approval_decide",
 "contract_negotiate"
] as const;
export const APPROVAL_TTL_SECONDS = 86400;
export const APPROVAL_SINGLE_USE = true;
export const XR_INTERNAL_CONTRACT = {
 "protocol": "xr-internal-v1",
 "envelopeVersion": "2",
 "caller": "rigorx-mcp",
 "responseCaller": "rigorx-xr",
 "dispatchPath": "/_internal/dispatch",
 "capabilitiesPath": "/_internal/capabilities",
 "minimumSecretBytes": 32,
 "headers": {
  "protocol": "x-xr-internal-protocol",
  "caller": "x-xr-internal-caller",
  "envelope": "x-xr-internal-envelope",
  "timestamp": "x-xr-internal-timestamp",
  "request_id": "x-xr-internal-request-id",
  "signature": "x-xr-internal-signature"
 },
 "signingInput": "protocol\\ncaller\\ntimestamp\\nrequest_id\\nbody_sha256",
 "signingInputFields": [
  "protocol",
  "caller",
  "timestamp",
  "request_id",
  "body_sha256"
 ],
 "timestampSkewSeconds": 300,
 "capabilities": [
  "vector_memory",
  "semantic_review",
  "source_check"
 ]
} as const;

export type ContractStage = (typeof CONTRACT_STAGES)[number];
export type ContractLevel = (typeof CONTRACT_LEVELS)[number];
export type ContractRunStatus = (typeof CONTRACT_RUN_STATUSES)[number];
export type ContractDeliveryStatus = (typeof CONTRACT_DELIVERY_STATUSES)[number];
export type ContractReadinessStatus = (typeof READINESS_STATUSES)[number];
export type ContractSemanticAssurance = (typeof SEMANTIC_ASSURANCE_STATUSES)[number];
