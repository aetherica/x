"""The Python bindings are generated from the same JSON contract the engine uses."""
from __future__ import annotations

import json
import unittest
from pathlib import Path

from rigorx import contracts_generated as generated

ROOT = Path(__file__).resolve().parents[1]


class GeneratedContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.contract = json.loads((ROOT / "contracts" / "protocol-v2" / "contract.json").read_text(encoding="utf-8"))

    def test_versions_match(self) -> None:
        self.assertEqual(generated.CONTRACT_VERSION, self.contract["contract_version"])
        self.assertEqual(generated.CONTRACT_PROTOCOL_VERSION, self.contract["protocol_version"])
        self.assertEqual(generated.CONTRACT_GATE_VERSION, self.contract["gate_version"])

    def test_twelve_distinct_stages_match(self) -> None:
        stages = self.contract["lifecycle"]["stages"]
        self.assertEqual(len(stages), 12)
        self.assertEqual(len(set(stages)), 12)
        self.assertEqual(tuple(stages), generated.CONTRACT_STAGES)

    def test_delivery_statuses_and_disclosures_match(self) -> None:
        self.assertEqual(tuple(self.contract["lifecycle"]["delivery_statuses"]), generated.CONTRACT_DELIVERY_STATUSES)
        self.assertIn("DELIVERED_WITH_LIMITATIONS", generated.CONTRACT_DELIVERY_STATUSES)
        self.assertEqual(self.contract["lifecycle"]["delivery_disclosure"], generated.DELIVERY_DISCLOSURE_TEXT)
        self.assertIn("does not establish semantic support or real-world truth", generated.DELIVERY_DISCLOSURE_TEXT["DELIVERED_WITH_LIMITATIONS"])

    def test_xr_internal_contract_matches(self) -> None:
        xr = self.contract["xr_internal"]
        self.assertEqual(xr["protocol"], generated.XR_INTERNAL_PROTOCOL)
        self.assertEqual(xr["envelope_version"], generated.XR_INTERNAL_ENVELOPE_VERSION)
        self.assertEqual(xr["caller"], generated.XR_INTERNAL_CALLER)
        self.assertEqual(xr["response_caller"], generated.XR_INTERNAL_RESPONSE_CALLER)
        self.assertEqual(tuple(xr["headers"].values()), tuple(generated.XR_INTERNAL_HEADERS.values()))
        self.assertEqual(tuple(xr["signing_input_fields"]), generated.XR_INTERNAL_SIGNING_INPUT_FIELDS)
        self.assertEqual(xr["timestamp_skew_seconds"], generated.XR_INTERNAL_TIMESTAMP_SKEW_SECONDS)

    def test_operation_set_matches(self) -> None:
        self.assertEqual(tuple(self.contract["dispatch"]["operations"]), generated.CONTRACT_OPERATIONS)
        for operation in ("deliver_run", "readiness", "recover_run", "contract_negotiate"):
            self.assertIn(operation, generated.CONTRACT_OPERATIONS)


if __name__ == "__main__":
    unittest.main()
