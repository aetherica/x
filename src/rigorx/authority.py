"""Thin transport client for the authoritative RIGOR-X engine.

The TypeScript engine in ``deploy/cloudflare-ts/src/engine.ts`` is the sole
authority for run lifecycle, requirements, evidence, verification, readiness,
delivery, approvals and persistent state. This module deliberately contains no
stage order, gate, readiness or delivery decision logic: it only transports
protocol-v2 operations, negotiates the shared contract and verifies that every
response came from the same contract major.

Use ``AuthoritativeEngine`` in any Python front end that must run real work.
``HostEngine`` remains a local compatibility shell for the documented
standalone MCP/CLI surface and reports protocol-v2 operations it cannot serve
as explicitly unsupported instead of pretending parity.
"""
from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

from .contracts_generated import (
    CONTRACT_MAXIMUM_EXCLUSIVE,
    CONTRACT_MINIMUM_VERSION,
    CONTRACT_OPERATIONS,
    CONTRACT_PROTOCOL_VERSION,
    CONTRACT_VERSION,
)

AUTHORITATIVE_ENGINE = "deploy/cloudflare-ts/src/engine.ts"

Transport = Callable[[str, str, str], Awaitable[str]]
"""``transport(owner_id, operation, payload_json) -> response_json``."""

#: Operations that only the authoritative engine may decide. A local engine
#: must not answer these with a parallel implementation.
AUTHORITATIVE_OPERATIONS = frozenset({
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
    "contract_negotiate",
})


class AuthorityError(RuntimeError):
    """Base error for a failure to use the authoritative engine."""

    code = "AUTHORITY_UNAVAILABLE"


class AuthorityUnavailable(AuthorityError):
    code = "AUTHORITY_UNAVAILABLE"


class ContractIncompatible(AuthorityError):
    code = "CONTRACT_INCOMPATIBLE"


class AuthorityRejected(AuthorityError):
    """A structured error returned by the authoritative TypeScript engine."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class AuthoritativeEngine:
    """Delegating client for the TypeScript engine; it never decides anything."""

    def __init__(
        self,
        transport: Transport,
        *,
        requested_contract: str | None = None,
        expected_contract: str = CONTRACT_VERSION,
    ) -> None:
        self._transport = transport
        self._requested = requested_contract
        self._expected = expected_contract
        self._negotiated = False

    @property
    def authority(self) -> str:
        return AUTHORITATIVE_ENGINE

    @property
    def contract_version(self) -> str:
        return self._expected

    async def _envelope(self, owner_id: str, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        raw = await self._transport(owner_id, operation, json.dumps(payload, ensure_ascii=False))
        try:
            response = json.loads(raw)
        except (TypeError, ValueError) as exc:
            raise AuthorityUnavailable("The authoritative engine returned malformed JSON") from exc
        if not isinstance(response, dict):
            raise AuthorityUnavailable("The authoritative engine returned a non-object envelope")
        if not response.get("ok"):
            raise AuthorityRejected(str(response.get("code") or "ENGINE_ERROR"), str(response.get("message") or "Engine error"))
        if response.get("contract_version") != self._expected:
            raise ContractIncompatible(
                f"The authoritative engine answered contract {response.get('contract_version')!r}; "
                f"this adapter speaks {self._expected!r}"
            )
        if response.get("protocol_version") != CONTRACT_PROTOCOL_VERSION:
            raise ContractIncompatible(
                f"The authoritative engine answered protocol {response.get('protocol_version')!r}; "
                f"this adapter speaks {CONTRACT_PROTOCOL_VERSION!r}"
            )
        result = response.get("result")
        return result if isinstance(result, dict) else {"value": result}

    async def negotiate(self, owner_id: str) -> dict[str, Any]:
        """Negotiate before any run operation, so a version mismatch fails closed."""
        result = await self._envelope(owner_id, "contract_negotiate", {"contract_version": self._requested or CONTRACT_VERSION})
        if result.get("accepted") is not True:
            raise ContractIncompatible(
                f"Contract {self._requested!r} was refused; supported range is "
                f">={CONTRACT_MINIMUM_VERSION} <{CONTRACT_MAXIMUM_EXCLUSIVE}"
            )
        self._negotiated = True
        return result

    async def call(self, owner_id: str, operation: str, **payload: Any) -> dict[str, Any]:
        if operation not in AUTHORITATIVE_OPERATIONS:
            raise AuthorityUnavailable(f"{operation!r} is not an authoritative protocol-v2 operation")
        if not self._negotiated:
            await self.negotiate(owner_id)
        return await self._envelope(owner_id, operation, payload)

    async def start_run(self, owner_id: str, task: str) -> dict[str, Any]:
        return await self.call(owner_id, "start_run", task=task)

    async def get_run(self, owner_id: str, run_id: str) -> dict[str, Any]:
        return await self.call(owner_id, "get_run", run_id=run_id)

    async def submit_stage(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "submit_stage", run_id=run_id, **kwargs)

    async def record_evidence(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "record_evidence", run_id=run_id, **kwargs)

    async def report_action(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "report_action", run_id=run_id, **kwargs)

    async def verify(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "verify", run_id=run_id, **kwargs)

    async def deliver_run(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "deliver_run", run_id=run_id, **kwargs)

    async def readiness(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "readiness", run_id=run_id, **kwargs)

    async def recover_run(self, owner_id: str, run_id: str) -> dict[str, Any]:
        return await self.call(owner_id, "recover_run", run_id=run_id)

    async def reenter(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "reenter", run_id=run_id, **kwargs)

    async def cancel_run(self, owner_id: str, run_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "cancel_run", run_id=run_id, **kwargs)

    async def delete_run(self, owner_id: str, run_id: str) -> dict[str, Any]:
        return await self.call(owner_id, "delete_run", run_id=run_id)

    async def list_runs(self, owner_id: str, **kwargs: Any) -> dict[str, Any]:
        return await self.call(owner_id, "list_runs", **kwargs)


def protocol_operations() -> frozenset[str]:
    """The shared operation names from the generated contract."""
    return frozenset(CONTRACT_OPERATIONS)
