#!/usr/bin/env python3
"""Validate the shared contract, its schemas, examples and generated bindings.

Checks (all deterministic):
- the contract's own invariants (twelve distinct stages, terminal/delivery agreement);
- GATE_VERSION and PROTOCOL_VERSION in the TypeScript engine match the contract;
- committed TypeScript/Python bindings equal freshly generated output (drift);
- every example and the XR test vector validates against its JSON Schema;
- the XR vector's HMAC-SHA256 signature reproduces from the five-field signing input.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib.util
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_PATH = ROOT / "contracts" / "protocol-v2" / "contract.json"
SCHEMA_PATH = ROOT / "contracts" / "protocol-v2" / "protocol-v2.schema.json"
XR_SCHEMA_PATH = ROOT / "contracts" / "protocol-v2" / "xr-internal-v1.schema.json"
XR_VECTOR_PATH = ROOT / "contracts" / "protocol-v2" / "vectors" / "xr-internal-v1.json"
EXAMPLES = ROOT / "contracts" / "protocol-v2" / "examples"
TS_PROTOCOL = ROOT / "deploy" / "cloudflare-ts" / "src" / "protocol.ts"
TS_GATE = ROOT / "deploy" / "cloudflare-ts" / "src" / "gate.ts"


class ContractError(RuntimeError):
    """A contract invariant, schema or drift check failed."""


def load(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ContractError(f"{path.relative_to(ROOT)}: {exc}") from exc


def _generator():
    path = Path(__file__).with_name("generate_bindings.py")
    spec = importlib.util.spec_from_file_location("generate_bindings", path)
    if spec is None or spec.loader is None:
        raise ContractError("generate_bindings.py could not be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_invariants(contract: dict) -> list[str]:
    notes: list[str] = []
    stages = contract["lifecycle"]["stages"]
    if len(stages) != 12 or len(set(stages)) != 12:
        raise ContractError("the protocol must have exactly 12 distinct stages")
    terminal = set(contract["lifecycle"]["terminal_statuses"])
    delivery = set(contract["lifecycle"]["delivery_statuses"])
    if not delivery <= terminal:
        raise ContractError("every delivery status must be a terminal run status")
    run_statuses = set(contract["lifecycle"]["run_statuses"])
    if not terminal <= run_statuses:
        raise ContractError("terminal statuses must be run statuses")
    if "DELIVERED_WITH_LIMITATIONS" not in contract["lifecycle"]["delivery_disclosure"]:
        raise ContractError("DELIVERED_WITH_LIMITATIONS needs explicit disclosure text")
    if not set(contract["claims"]["supporting_statuses"]) <= set(contract["claims"]["statuses"]):
        raise ContractError("supporting claim statuses must be claim statuses")
    signing = contract["xr_internal"]["signing_input_fields"]
    if signing != ["protocol", "caller", "timestamp", "request_id", "body_sha256"]:
        raise ContractError("xr-internal-v1 must authenticate protocol, caller, timestamp, request_id and body hash")
    if contract["xr_internal"]["envelope_version"] != "2":
        raise ContractError("xr-internal-v1 envelope must be version 2 (request ID included)")
    notes.append("contract invariants hold")
    return notes


def check_engine_versions(contract: dict) -> list[str]:
    protocol = TS_PROTOCOL.read_text(encoding="utf-8")
    gate = TS_GATE.read_text(encoding="utf-8")
    found_protocol = re.search(r'export const PROTOCOL_VERSION = "([^"]+)"', protocol)
    found_gate = re.search(r'export const GATE_VERSION = "([^"]+)"', gate)
    if not found_protocol or found_protocol.group(1) != contract["protocol_version"]:
        raise ContractError("deploy/cloudflare-ts/src/protocol.ts PROTOCOL_VERSION differs from the contract")
    if not found_gate or found_gate.group(1) != contract["gate_version"]:
        raise ContractError("deploy/cloudflare-ts/src/gate.ts GATE_VERSION differs from the contract")
    return ["engine protocol and gate versions match the contract"]


def check_generated(contract: dict) -> list[str]:
    gen = _generator()
    for path, content in (
        (gen.TS_TARGET, gen.generate_ts(contract)),
        (gen.PY_TARGET, gen.generate_py(contract)),
    ):
        current = path.read_text(encoding="utf-8") if path.exists() else ""
        if current != content:
            raise ContractError(f"stale generated binding: {path.relative_to(ROOT)} (run python contracts/scripts/generate_bindings.py)")
    return ["generated TypeScript and Python bindings match the contract"]


def _jsonschema():
    try:
        import jsonschema  # type: ignore
    except ImportError:  # pragma: no cover - optional in a minimal environment
        return None
    return jsonschema


def check_schema(contract: dict) -> list[str]:
    jsonschema = _jsonschema()
    schema = load(SCHEMA_PATH)
    xr_schema = load(XR_SCHEMA_PATH)
    notes: list[str] = []
    if jsonschema is None:
        notes.append("jsonschema not installed: schema examples were not validated")
        return notes
    validator_cls = jsonschema.Draft202012Validator
    validator_cls.check_schema(schema)
    validator_cls.check_schema(xr_schema)
    validator = validator_cls(schema)
    for path in sorted(EXAMPLES.glob("*.json")):
        errors = sorted(validator.iter_errors(load(path)), key=lambda e: list(e.path))
        if errors:
            raise ContractError(f"{path.relative_to(ROOT)}: {errors[0].message}")
    vector = load(XR_VECTOR_PATH)
    envelope = {
        "document": "envelope",
        "headers": vector["headers"],
        "body_sha256": vector["body_sha256"],
        "signing_input": vector["signing_input"],
    }
    errors = sorted(validator_cls(xr_schema).iter_errors(envelope), key=lambda e: list(e.path))
    if errors:
        raise ContractError(f"xr-internal-v1 vector envelope: {errors[0].message}")
    notes.append(f"schemas and {len(list(EXAMPLES.glob('*.json')))} examples validated")
    return notes


def check_xr_vector() -> list[str]:
    vector = load(XR_VECTOR_PATH)
    body = vector["body"]
    body_hash = hashlib.sha256(body.encode("utf-8")).hexdigest()
    if body_hash != vector["body_sha256"]:
        raise ContractError("XR vector body_sha256 does not match the body")
    expected_input = "\n".join([
        vector["protocol"], vector["caller"], str(vector["timestamp"]), vector["request_id"], body_hash,
    ])
    if expected_input != vector["signing_input"]:
        raise ContractError("XR vector signing_input is not the canonical five-field input")
    signature = hmac.new(vector["secret_utf8"].encode("utf-8"), expected_input.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, vector["signature_hmac_sha256"]):
        raise ContractError("XR vector signature does not reproduce")
    if vector["headers"]["x-xr-internal-request-id"] != vector["request_id"]:
        raise ContractError("XR vector request ID is not carried in the authenticated header")
    return ["XR vector reproduces from the five-field signing input"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify committed state (default)")
    parser.parse_args(argv)
    contract = load(CONTRACT_PATH)
    notes: list[str] = []
    for check in (check_invariants, check_engine_versions, check_generated, check_schema):
        notes.extend(check(contract))
    notes.extend(check_xr_vector())
    for note in notes:
        print(f"ok: {note}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ContractError as exc:
        print(f"CONTRACT ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
