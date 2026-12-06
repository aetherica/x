"""Enforce the issue #17 zero-cost architecture: ownership, topology and ceilings.

These tests read repository configuration only. They never contact a provider and never
read a secret value. They fail closed if the production Worker topology, the free-tier
quota ceilings, the staging-only boundary, or the provenance-guarded release path change.
"""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

FREE_TIER_DAILY_REQUEST_CEILING = 100_000  # Cloudflare Workers Free, verified in docs/infra.
REQUIRED_APP_QUOTAS = (
    "RIGORX_CALLS_PER_DAY",
    "RIGORX_RUNS_PER_DAY",
    "RIGORX_STORED_RUNS",
    "RIGORX_BURST_PER_MINUTE",
    "RIGORX_FETCHES_PER_DAY",
)


def _strip_jsonc(text: str) -> str:
    """Remove // and /* */ comments without touching quoted strings."""
    out: list[str] = []
    index = 0
    in_string = False
    escaped = False
    while index < len(text):
        char = text[index]
        if in_string:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
            out.append(char)
            index += 1
            continue
        if char == "/" and index + 1 < len(text) and text[index + 1] == "/":
            while index < len(text) and text[index] != "\n":
                index += 1
            continue
        if char == "/" and index + 1 < len(text) and text[index + 1] == "*":
            index += 2
            while index + 1 < len(text) and not (text[index] == "*" and text[index + 1] == "/"):
                index += 1
            index += 2
            continue
        out.append(char)
        index += 1
    return "".join(out)


def _load_wrangler(relative_path: str) -> dict:
    return json.loads(_strip_jsonc((ROOT / relative_path).read_text(encoding="utf-8")))


def _text(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


class ServiceOwnershipTests(unittest.TestCase):
    def test_worker_names_and_production_bindings_are_preserved(self):
        worker = _load_wrangler("deploy/cloudflare-ts/wrangler.jsonc")
        self.assertEqual(worker["name"], "rigorx-mcp")

        durable = {item["name"]: item["class_name"] for item in worker["durable_objects"]["bindings"]}
        self.assertEqual(durable.get("OWNER_RUNS"), "OwnerRuns")
        self.assertIn("OAUTH_KV", {item["binding"] for item in worker["kv_namespaces"]})
        databases = {item["binding"]: item["database_name"] for item in worker["d1_databases"]}
        self.assertEqual(databases.get("ACCOUNTS_DB"), "aetherica-accounts")

        migrations = {item["tag"]: item for item in worker["migrations"]}
        self.assertIn("OwnerRuns", migrations["v1"]["new_sqlite_classes"])

        front_door = _load_wrangler("deploy/x-front/wrangler.jsonc")
        self.assertEqual(front_door["name"], "x")
        services = {item["binding"]: item["service"] for item in front_door["services"]}
        self.assertEqual(services.get("APP"), "rigorx-mcp")

    def test_app_quotas_stay_below_the_free_tier_ceiling(self):
        worker = _load_wrangler("deploy/cloudflare-ts/wrangler.jsonc")
        for name in REQUIRED_APP_QUOTAS:
            value = int(worker["vars"][name])
            self.assertGreater(value, 0, name)
            self.assertLessEqual(value, FREE_TIER_DAILY_REQUEST_CEILING, name)

    def test_no_mandatory_paid_inference_dependency(self):
        runtime_roots = ("deploy/cloudflare-ts/src", "deploy/node", "src/rigorx")
        for runtime_root in runtime_roots:
            for path in (ROOT / runtime_root).rglob("*"):
                if path.is_file() and path.suffix in {".py", ".ts", ".mjs"}:
                    self.assertNotIn("OPENAI_API_KEY", path.read_text(encoding="utf-8"), str(path))
        dependencies = _text("pyproject.toml").split("dependencies = ", 1)[1].splitlines()[0]
        for paid_sdk in ("openai", "anthropic", "google-generativeai"):
            self.assertNotIn(paid_sdk, dependencies)

    def test_node_runtime_is_documented_as_staging_only(self):
        readme = _text("deploy/node/README.md")
        self.assertIn("staging and backup only", readme)
        self.assertIn("Cloudflare Worker stays the production system of record", readme)


class ReleaseProvenanceTests(unittest.TestCase):
    def test_production_release_is_manual_and_requires_the_production_environment(self):
        workflow = _text(".github/workflows/cloudflare-production-release.yml")
        self.assertIn("workflow_dispatch:", workflow)
        self.assertIn("environment: production", workflow)
        self.assertIn("scripts/deploy.mjs", workflow)
        self.assertIn('test "$GITHUB_REF" = "refs/heads/main"', workflow)
        self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', workflow)

    def test_deploy_script_refuses_non_main_dirty_or_mismatched_checkouts(self):
        deploy = _text("deploy/cloudflare-ts/scripts/deploy.mjs")
        self.assertIn("sha !== head", deploy)
        self.assertIn('branch !== "main"', deploy)
        self.assertIn('git(["status", "--porcelain"])', deploy)

    def test_no_paid_platform_is_a_production_deploy_target(self):
        forbidden = re.compile(r"\bvercel\s+(?:--prod|deploy\s+--prod)|\brailway\s+(?:up|deploy)\b")
        for path in (ROOT / ".github/workflows").glob("*.yml"):
            self.assertIsNone(forbidden.search(path.read_text(encoding="utf-8")), path.name)


if __name__ == "__main__":
    unittest.main()
