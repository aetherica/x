#!/usr/bin/env python3
"""Generate the TypeScript and Python bindings of the shared protocol-v2 contract.

The contract JSON is the only source of truth. ``--check`` fails when a committed
binding differs from what this generator produces (contract drift), which is the
guard that keeps X's two languages on one contract.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / "contracts" / "protocol-v2" / "contract.json"
TS_TARGET = ROOT / "deploy" / "cloudflare-ts" / "src" / "contracts.generated.ts"
PY_TARGET = ROOT / "src" / "rigorx" / "contracts_generated.py"

HEADER_TS = (
    "// GENERATED FILE - DO NOT EDIT. Source: contracts/protocol-v2/contract.json\n"
    "// Regenerate with: python contracts/scripts/generate_bindings.py\n"
)
HEADER_PY = (
    '"""GENERATED FILE - DO NOT EDIT. Source: contracts/protocol-v2/contract.json.\n\n'
    'Regenerate with: python contracts/scripts/generate_bindings.py\n"""\n'
)


def load() -> dict:
    return json.loads(CONTRACT.read_text(encoding="utf-8"))


def _js(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, indent=1).replace("\n", "\n")


def _ts_const(name: str, value: object) -> str:
    body = json.dumps(value, ensure_ascii=False, indent=1)
    if isinstance(value, (list, dict)):
        return f"export const {name} = {body} as const;\n"
    return f"export const {name} = {body};\n"


def _py_literal(value: object) -> str:
    if isinstance(value, bool):
        return "True" if value else "False"
    if isinstance(value, (list, tuple)):
        items = ", ".join(_py_literal(item) for item in value)
        return f"({items}{',' if len(value) == 1 else ''})"
    if isinstance(value, dict):
        return "{" + ", ".join(f"{key!r}: {_py_literal(item)}" for key, item in value.items()) + "}"
    return repr(value)


def _py_const(name: str, value: object) -> str:
    return f"{name} = {_py_literal(value)}\n"


def generate_ts(c: dict) -> str:
    life = c["lifecycle"]
    claims = c["claims"]
    evidence = c["evidence"]
    verification = c["verification"]
    xr = c["xr_internal"]
    out = [HEADER_TS, "\n"]
    out.append(_ts_const("CONTRACT_VERSION", c["contract_version"]))
    out.append(_ts_const("CONTRACT_PROTOCOL_VERSION", c["protocol_version"]))
    out.append(_ts_const("CONTRACT_GATE_VERSION", c["gate_version"]))
    out.append(_ts_const("CONTRACT_MINIMUM_VERSION", c["compatibility"]["minimum_supported"]))
    out.append(_ts_const("CONTRACT_MAXIMUM_EXCLUSIVE", c["compatibility"]["maximum_exclusive"]))
    out.append(_ts_const("CONTRACT_FEATURES", c["compatibility"]["supported_features"]))
    for name, value in (
        ("CONTRACT_STAGES", life["stages"]),
        ("CONTRACT_LEVELS", life["levels"]),
        ("CONTRACT_STAKES", life["stakes"]),
        ("CONTRACT_STAGE_STATUSES", life["stage_statuses"]),
        ("CONTRACT_RUN_STATUSES", life["run_statuses"]),
        ("CONTRACT_TERMINAL_STATUSES", life["terminal_statuses"]),
        ("CONTRACT_DELIVERY_STATUSES", life["delivery_statuses"]),
        ("DELIVERY_DISCLOSURE_TEXT", life["delivery_disclosure"]),
        ("DELIVERY_REQUIRED_DISCLOSURES", life["delivery_required_disclosures"]),
        ("AMBIGUITY_RESOLUTIONS", life["ambiguity_resolutions"]),
        ("CORROBORATION_MODES", life["corroboration_modes"]),
        ("AUTONOMY_TIERS", life["autonomy_tiers"]),
        ("OPERATION_STATUSES", life["operation_statuses"]),
        ("CONTRACT_CLAIM_STATUSES", claims["statuses"]),
        ("CONTRACT_SUPPORTING_STATUSES", claims["supporting_statuses"]),
        ("CONTRACT_DISQUALIFYING_STATUSES", claims["disqualifying_statuses"]),
        ("VALUE_STATUSES", claims["value_statuses"]),
        ("UNKNOWN_VALUE_STATUSES", claims["unknown_value_statuses"]),
        ("EVIDENCE_ENGINE_TYPES", evidence["engine_types"]),
        ("EVIDENCE_HOST_TYPES", evidence["host_declared_types"]),
        ("EVIDENCE_VERIFICATION_MODES", evidence["verification"]),
        ("PROVENANCE_FIELDS", evidence["provenance_fields"]),
        ("DISCOVERY_LAYERS", evidence["discovery_layers"]),
        ("UNCORROBORATED_LAYERS", evidence["uncorroborated_layers"]),
        ("CONTRACT_VERIFICATION_LEVELS", verification["levels"]),
        ("SEMANTIC_ASSURANCE_STATUSES", verification["semantic_assurance"]),
        ("EPISTEMIC_BOUNDARIES", verification["epistemic_boundaries"]),
        ("READINESS_STATUSES", c["readiness"]["statuses"]),
        ("READINESS_TOP_LEVEL_STATUSES", c["readiness"]["top_level_statuses"]),
        ("RECOVERY_STATUSES", c["recovery"]["statuses"]),
        ("RECOVERY_EVENT_TYPE", c["recovery"]["event_type"]),
        ("CONTRACT_OPERATIONS", c["dispatch"]["operations"]),
    ):
        out.append(_ts_const(name, value))
    out.append(_ts_const("APPROVAL_TTL_SECONDS", c["approvals"]["ttl_seconds"]))
    out.append(_ts_const("APPROVAL_SINGLE_USE", c["approvals"]["single_use"]))
    out.append(_ts_const("XR_INTERNAL_CONTRACT", {
        "protocol": xr["protocol"],
        "envelopeVersion": xr["envelope_version"],
        "caller": xr["caller"],
        "responseCaller": xr["response_caller"],
        "dispatchPath": xr["dispatch_path"],
        "capabilitiesPath": xr["capabilities_path"],
        "minimumSecretBytes": xr["minimum_secret_bytes"],
        "headers": xr["headers"],
        "signingInput": xr["signing_input"],
        "signingInputFields": xr["signing_input_fields"],
        "timestampSkewSeconds": xr["timestamp_skew_seconds"],
        "capabilities": xr["capabilities"],
    }))
    out.append("\nexport type ContractStage = (typeof CONTRACT_STAGES)[number];\n")
    out.append("export type ContractLevel = (typeof CONTRACT_LEVELS)[number];\n")
    out.append("export type ContractRunStatus = (typeof CONTRACT_RUN_STATUSES)[number];\n")
    out.append("export type ContractDeliveryStatus = (typeof CONTRACT_DELIVERY_STATUSES)[number];\n")
    out.append("export type ContractReadinessStatus = (typeof READINESS_STATUSES)[number];\n")
    out.append("export type ContractSemanticAssurance = (typeof SEMANTIC_ASSURANCE_STATUSES)[number];\n")
    return "".join(out)


def generate_py(c: dict) -> str:
    life = c["lifecycle"]
    claims = c["claims"]
    evidence = c["evidence"]
    verification = c["verification"]
    xr = c["xr_internal"]
    out = [HEADER_PY, "\n", "from __future__ import annotations\n\n"]
    for name, value in (
        ("CONTRACT_VERSION", c["contract_version"]),
        ("CONTRACT_PROTOCOL_VERSION", c["protocol_version"]),
        ("CONTRACT_GATE_VERSION", c["gate_version"]),
        ("CONTRACT_MINIMUM_VERSION", c["compatibility"]["minimum_supported"]),
        ("CONTRACT_MAXIMUM_EXCLUSIVE", c["compatibility"]["maximum_exclusive"]),
        ("CONTRACT_FEATURES", c["compatibility"]["supported_features"]),
        ("CONTRACT_STAGES", life["stages"]),
        ("CONTRACT_LEVELS", life["levels"]),
        ("CONTRACT_STAKES", life["stakes"]),
        ("CONTRACT_STAGE_STATUSES", life["stage_statuses"]),
        ("CONTRACT_RUN_STATUSES", life["run_statuses"]),
        ("CONTRACT_TERMINAL_STATUSES", life["terminal_statuses"]),
        ("CONTRACT_DELIVERY_STATUSES", life["delivery_statuses"]),
        ("DELIVERY_DISCLOSURE_TEXT", life["delivery_disclosure"]),
        ("DELIVERY_REQUIRED_DISCLOSURES", life["delivery_required_disclosures"]),
        ("AMBIGUITY_RESOLUTIONS", life["ambiguity_resolutions"]),
        ("CORROBORATION_MODES", life["corroboration_modes"]),
        ("AUTONOMY_TIERS", life["autonomy_tiers"]),
        ("OPERATION_STATUSES", life["operation_statuses"]),
        ("CONTRACT_CLAIM_STATUSES", claims["statuses"]),
        ("CONTRACT_SUPPORTING_STATUSES", claims["supporting_statuses"]),
        ("CONTRACT_DISQUALIFYING_STATUSES", claims["disqualifying_statuses"]),
        ("VALUE_STATUSES", claims["value_statuses"]),
        ("UNKNOWN_VALUE_STATUSES", claims["unknown_value_statuses"]),
        ("EVIDENCE_ENGINE_TYPES", evidence["engine_types"]),
        ("EVIDENCE_HOST_TYPES", evidence["host_declared_types"]),
        ("EVIDENCE_VERIFICATION_MODES", evidence["verification"]),
        ("PROVENANCE_FIELDS", evidence["provenance_fields"]),
        ("DISCOVERY_LAYERS", evidence["discovery_layers"]),
        ("UNCORROBORATED_LAYERS", evidence["uncorroborated_layers"]),
        ("CONTRACT_VERIFICATION_LEVELS", verification["levels"]),
        ("SEMANTIC_ASSURANCE_STATUSES", verification["semantic_assurance"]),
        ("EPISTEMIC_BOUNDARIES", verification["epistemic_boundaries"]),
        ("READINESS_STATUSES", c["readiness"]["statuses"]),
        ("READINESS_TOP_LEVEL_STATUSES", c["readiness"]["top_level_statuses"]),
        ("RECOVERY_STATUSES", c["recovery"]["statuses"]),
        ("RECOVERY_EVENT_TYPE", c["recovery"]["event_type"]),
        ("CONTRACT_OPERATIONS", c["dispatch"]["operations"]),
        ("APPROVAL_TTL_SECONDS", c["approvals"]["ttl_seconds"]),
        ("APPROVAL_SINGLE_USE", c["approvals"]["single_use"]),
        ("XR_INTERNAL_PROTOCOL", xr["protocol"]),
        ("XR_INTERNAL_ENVELOPE_VERSION", xr["envelope_version"]),
        ("XR_INTERNAL_CALLER", xr["caller"]),
        ("XR_INTERNAL_RESPONSE_CALLER", xr["response_caller"]),
        ("XR_INTERNAL_DISPATCH_PATH", xr["dispatch_path"]),
        ("XR_INTERNAL_CAPABILITIES_PATH", xr["capabilities_path"]),
        ("XR_INTERNAL_MIN_SECRET_BYTES", xr["minimum_secret_bytes"]),
        ("XR_INTERNAL_HEADERS", xr["headers"]),
        ("XR_INTERNAL_SIGNING_INPUT", xr["signing_input"]),
        ("XR_INTERNAL_SIGNING_INPUT_FIELDS", xr["signing_input_fields"]),
        ("XR_INTERNAL_TIMESTAMP_SKEW_SECONDS", xr["timestamp_skew_seconds"]),
        ("XR_INTERNAL_CAPABILITIES", xr["capabilities"]),
    ):
        out.append(_py_const(name, value))
    return "".join(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when a committed binding is stale")
    args = parser.parse_args(argv)
    contract = load()
    outputs = {TS_TARGET: generate_ts(contract), PY_TARGET: generate_py(contract)}
    stale: list[str] = []
    for path, content in outputs.items():
        if args.check:
            current = path.read_text(encoding="utf-8") if path.exists() else ""
            if current != content:
                stale.append(str(path.relative_to(ROOT)))
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
            print(f"wrote {path.relative_to(ROOT)}")
    if stale:
        print("stale generated bindings (run python contracts/scripts/generate_bindings.py):", file=sys.stderr)
        for name in stale:
            print(f"  {name}", file=sys.stderr)
        return 1
    if args.check:
        print("generated bindings match the shared contract")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
