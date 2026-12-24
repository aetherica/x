// Contract drift and compatibility tests. The JSON contract is authoritative; the generated
// TypeScript and Python bindings must agree with it, and dispatch must refuse a different major.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dispatch, HostEngine, RUN_OPERATIONS } from "../src/engine.ts";
import { DurableObjectRunStore } from "../src/store.ts";
import { memorySql } from "./sqlite-fake.ts";
import {
        CONTRACT_VERSION, CONTRACT_PROTOCOL_VERSION as PROTOCOL_VERSION, CONTRACT_GATE_VERSION as GATE_VERSION,
        CONTRACT_STAGES as PROTOCOL_STAGES, CONTRACT_DELIVERY_STATUSES as DELIVERY_STATUSES, DELIVERY_DISCLOSURE_TEXT as DELIVERY_DISCLOSURES,
        SEMANTIC_ASSURANCE_STATUSES, XR_INTERNAL_CONTRACT, CONTRACT_FEATURES as FEATURES,
} from "../src/contracts.generated.ts";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const contract = JSON.parse(read("contracts/protocol-v2/contract.json"));
const python = read("src/rigorx/contracts_generated.py");

const call = (op: string, payload: Record<string, unknown>) => {
        const engine = new HostEngine(new DurableObjectRunStore(memorySql()), { limits: { burstPerMinute: 100_000 } });
        return JSON.parse(dispatch(engine, "google:contract", op, JSON.stringify(payload)));
};

test("the contract has exactly twelve distinct protocol-v2 lifecycle stages", () => {
        assert.equal(PROTOCOL_STAGES.length, 12);
        assert.equal(new Set(PROTOCOL_STAGES).size, 12);
        assert.deepEqual([...PROTOCOL_STAGES], contract.lifecycle.stages);
        assert.equal(contract.protocol_version, PROTOCOL_VERSION);
        assert.equal(contract.contract_version, CONTRACT_VERSION);
        assert.equal(contract.gate_version, GATE_VERSION);
});

test("delivery statuses and disclosure texts are complete and explicit", () => {
        assert.deepEqual([...DELIVERY_STATUSES], contract.lifecycle.delivery_statuses);
        assert.ok(DELIVERY_STATUSES.includes("DELIVERED_WITH_LIMITATIONS" as never));
        for (const status of DELIVERY_STATUSES) {
                const text = (DELIVERY_DISCLOSURES as Record<string, string>)[status];
                assert.ok(text && text.length > 20, `${status} needs explicit disclosure text`);
        }
        assert.match(DELIVERY_DISCLOSURES.DELIVERED_WITH_LIMITATIONS, /not establish semantic support or real-world truth/);
        assert.deepEqual([...SEMANTIC_ASSURANCE_STATUSES], contract.verification.semantic_assurance);
});

test("the generated TypeScript bindings match the authoritative JSON", () => {
        assert.deepEqual([...FEATURES], contract.compatibility.supported_features);
        assert.equal(XR_INTERNAL_CONTRACT.protocol, contract.xr_internal.protocol);
        assert.equal(XR_INTERNAL_CONTRACT.envelopeVersion, contract.xr_internal.envelope_version);
        assert.equal(XR_INTERNAL_CONTRACT.caller, contract.xr_internal.caller);
        assert.equal(XR_INTERNAL_CONTRACT.responseCaller, contract.xr_internal.response_caller);
        assert.deepEqual({ ...XR_INTERNAL_CONTRACT.headers }, contract.xr_internal.headers);
        assert.deepEqual([...XR_INTERNAL_CONTRACT.capabilities], contract.xr_internal.capabilities);
});

test("the generated Python bindings match the same versions and stages", () => {
        assert.match(python, new RegExp(`CONTRACT_VERSION = '${CONTRACT_VERSION.replace(/\./g, "\\.")}'`));
        assert.match(python, new RegExp(`CONTRACT_PROTOCOL_VERSION = '${PROTOCOL_VERSION.replace(/\./g, "\\.")}'`));
        assert.match(python, new RegExp(`CONTRACT_GATE_VERSION = '${GATE_VERSION.replace(/\./g, "\\.")}'`));
        for (const stage of PROTOCOL_STAGES) assert.match(python, new RegExp(`['"]${stage}['"]`));
});

test("negotiation accepts the same major and refuses a different one", () => {
        const ok = call("contract_negotiate", { contract_version: "2.0.0" });
        assert.equal(ok.ok, true);
        assert.equal(ok.contract_version, CONTRACT_VERSION);
        assert.equal(ok.result.accepted, true);
        const refused = call("contract_negotiate", { contract_version: "3.0.0" });
        assert.equal(refused.ok, false);
        assert.equal(refused.code, "CONTRACT_INCOMPATIBLE");
        const bad = call("contract_negotiate", { contract_version: 2 });
        assert.equal(bad.ok, false);
        assert.equal(bad.code, "CONTRACT_INCOMPATIBLE");
});

test("every successful and failed dispatch envelope carries the contract and protocol versions", () => {
        const good = call("contract_negotiate", {});
        assert.equal(good.contract_version, CONTRACT_VERSION);
        assert.equal(good.protocol_version, PROTOCOL_VERSION);
        const bad = call("contract_negotiate", { contract_version: "9.9.9" });
        assert.equal(bad.contract_version, CONTRACT_VERSION);
        assert.equal(bad.protocol_version, PROTOCOL_VERSION);
});

test("the operation allow-list includes the new recovery operations and no public XR route", () => {
        for (const op of ["deliver_run", "readiness", "recover_run", "contract_negotiate"]) assert.equal(RUN_OPERATIONS.has(op), true);
        assert.equal([...RUN_OPERATIONS].some((op) => /^xr_|vector_memory/i.test(op)), false);
});
