"""Python is a transport adapter; the TypeScript engine decides every run fact."""
from __future__ import annotations

import asyncio
import json
import unittest

from rigorx.authority import (
    AUTHORITATIVE_ENGINE,
    AuthoritativeEngine,
    AuthorityUnavailable,
    ContractIncompatible,
    protocol_operations,
)
from rigorx.contracts_generated import (
    CONTRACT_OPERATIONS,
    CONTRACT_PROTOCOL_VERSION,
    CONTRACT_VERSION,
)
from rigorx.engine_rpc import RUN_OPERATIONS, RemoteEngine, dispatch
from rigorx.host_engine import HostEngine
from rigorx.run_store import SQLiteRunStore


class FakeAuthority:
    def __init__(self, *, contract: str = CONTRACT_VERSION, protocol: str = CONTRACT_PROTOCOL_VERSION, accepted: bool = True) -> None:
        self.calls: list[tuple[str, str, dict]] = []
        self.contract = contract
        self.protocol = protocol
        self.accepted = accepted

    async def __call__(self, owner_id: str, operation: str, payload_json: str) -> str:
        payload = json.loads(payload_json)
        self.calls.append((owner_id, operation, payload))
        result = {"operation": operation, "echo": payload}
        if operation == "contract_negotiate":
            result = {"accepted": self.accepted, "contract_version": self.contract, "protocol_version": self.protocol}
        return json.dumps({
            "ok": True,
            "result": result,
            "contract_version": self.contract,
            "protocol_version": self.protocol,
        })


class AuthoritativeEngineTests(unittest.TestCase):
    def test_every_run_operation_is_delegated_without_local_decision_logic(self) -> None:
        async def run() -> None:
            fake = FakeAuthority()
            engine = AuthoritativeEngine(fake)
            self.assertEqual(engine.authority, AUTHORITATIVE_ENGINE)
            await engine.start_run("google:owner", "task")
            await engine.submit_stage("google:owner", "rx_1", stage="QUERY", outcome="completed")
            await engine.verify("google:owner", "rx_1", requirements=[])
            await engine.deliver_run("google:owner", "rx_1", unmet_requirements=[])
            await engine.readiness("google:owner", "rx_1")
            await engine.recover_run("google:owner", "rx_1")
            self.assertEqual([call[1] for call in fake.calls], [
                "contract_negotiate", "start_run", "submit_stage", "verify", "deliver_run", "readiness", "recover_run",
            ])
            self.assertEqual(fake.calls[0][2], {"contract_version": CONTRACT_VERSION})
            self.assertEqual(fake.calls[1][2], {"task": "task"})
            self.assertEqual(fake.calls[2][0], "google:owner")
            self.assertEqual(fake.calls[0][0], "google:owner")

        asyncio.run(run())

    def test_remote_engine_uses_the_same_negotiating_authority_adapter(self) -> None:
        async def run() -> None:
            fake = FakeAuthority()
            store = SQLiteRunStore(":memory:")
            try:
                remote = RemoteEngine(fake, local=HostEngine(store))
                await remote.contract_negotiate("google:owner")
                await remote.start_run("google:owner", "task")
                self.assertEqual([call[1] for call in fake.calls], ["contract_negotiate", "start_run"])
            finally:
                store.close()

        asyncio.run(run())

    def test_a_different_contract_or_protocol_fails_closed(self) -> None:
        async def run() -> None:
            with self.assertRaises(ContractIncompatible):
                await AuthoritativeEngine(FakeAuthority(contract="3.0.0")).start_run("google:owner", "task")
            with self.assertRaises(ContractIncompatible):
                await AuthoritativeEngine(FakeAuthority(protocol="3.0.0")).start_run("google:owner", "task")
            with self.assertRaises(ContractIncompatible):
                await AuthoritativeEngine(FakeAuthority(accepted=False)).start_run("google:owner", "task")

        asyncio.run(run())

    def test_unknown_or_decision_operations_are_not_silently_forwarded(self) -> None:
        async def run() -> None:
            fake = FakeAuthority()
            engine = AuthoritativeEngine(fake)
            with self.assertRaises(AuthorityUnavailable):
                await engine.call("google:owner", "route")
            self.assertEqual(fake.calls, [])

        asyncio.run(run())

    def test_the_shared_operation_set_comes_from_the_generated_contract(self) -> None:
        self.assertEqual(protocol_operations(), frozenset(CONTRACT_OPERATIONS))
        for operation in ("deliver_run", "readiness", "recover_run", "contract_negotiate"):
            self.assertIn(operation, RUN_OPERATIONS)


class LocalCompatibilityTests(unittest.TestCase):
    def test_a_local_engine_refuses_protocol_v2_work_instead_of_faking_parity(self) -> None:
        store = SQLiteRunStore(":memory:")
        self.addCleanup(store.close)
        engine = HostEngine(store)
        cases = (
            ("start_run", {"task": "a sufficiently detailed task"}),
            ("submit_stage", {"run_id": "rx_1", "stage": "QUERY", "outcome": "completed", "summary": "A sufficiently detailed summary with six words"}),
            ("verify", {"run_id": "rx_1", "criteria": []}),
            ("deliver_run", {"run_id": "rx_1"}),
            ("readiness", {"run_id": "rx_1"}),
            ("recover_run", {"run_id": "rx_1"}),
            ("contract_negotiate", {}),
        )
        for operation, payload in cases:
            response = json.loads(dispatch(engine, "google:owner", operation, json.dumps(payload)))
            self.assertFalse(response["ok"], operation)
            self.assertEqual(response["code"], "UNSUPPORTED_BY_LOCAL_AUTHORITY", operation)
            self.assertIn("TypeScript engine", response["message"], operation)
            self.assertEqual(response["contract_version"], CONTRACT_VERSION)
            self.assertEqual(response["protocol_version"], CONTRACT_PROTOCOL_VERSION)


if __name__ == "__main__":
    unittest.main()
