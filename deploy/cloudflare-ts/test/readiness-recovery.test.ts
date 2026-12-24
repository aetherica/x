// Adversarial recovery-branch tests: evidence-linked readiness, requirement-level corroboration,
// the safe DELIVERED_WITH_LIMITATIONS path, idempotent repeats, event/snapshot recovery and tenant
// isolation. Expectations are written from the contract text, not from the implementation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, HostEngine } from "../src/engine.ts";
import { DurableObjectRunStore } from "../src/store.ts";
import { memorySql } from "./sqlite-fake.ts";

type Env = { ok: true; result: any; contract_version: string } | { ok: false; code: string; message: string; contract_version: string };
const OWNER = "google:recovery";
const OTHER = "google:other";

function harness(now?: () => Date) {
        const sql = memorySql();
        const store = new DurableObjectRunStore(sql);
        const engine = new HostEngine(store, { limits: { burstPerMinute: 100_000 }, transaction: sql.transaction, ...(now ? { now } : {}) });
        const call = (op: string, args: Record<string, unknown> = {}, owner = OWNER): Env => JSON.parse(dispatch(engine, owner, op, JSON.stringify(args)));
        const ok = (op: string, args: Record<string, unknown> = {}) => {
                const r = call(op, args);
                if (!r.ok) throw new Error(`${op} failed: ${r.code} ${r.message}`);
                return r.result;
        };
        const revision = (runId: string) => Number(sql.exec("SELECT revision FROM host_runs WHERE run_id = ?", runId).toArray()[0]!.revision);
        const events = (runId: string) => Number(sql.exec("SELECT json_array_length(snapshot_json, '$.events') AS n FROM host_runs WHERE run_id = ?", runId).toArray()[0]!.n);
        return { sql, store, engine, call, ok, revision, events };
}

let n = 0;
const summary = (stage: string) => `${stage}: the work for this stage was done and checked, step ${++n}.`;

function runner(h: ReturnType<typeof harness>, task = "Prepare the list of options for the team") {
        const start = h.ok("start_run", { task });
        const id = start.run_id as string;
        const must = (stage: string, data: Record<string, unknown> = {}) => {
                const r = h.call("submit_stage", { run_id: id, stage, outcome: "completed", summary: summary(stage), data });
                if (!r.ok) throw new Error(`${stage}: ${r.code} ${r.message}`);
                return r.result;
        };
        const evidence = (ref: string, extra: Record<string, unknown> = {}) => h.ok("record_evidence", { run_id: id, source_ref: ref, claim: `The source ${ref} supports this recorded point`, ...extra }).evidence_id as string;
        const verify = (requirements: unknown[]) => h.call("verify", { run_id: id, requirements });
        const get = () => h.ok("get_run", { run_id: id });
        return { id, start, must, evidence, verify, get };
}

function checked(h: ReturnType<typeof harness>, runId: string, evidenceId: string, host: string) {
        const url = `https://${host}/doc`;
        return h.ok("record_source_check", { run_id: runId, evidence_id: evidenceId, check: {
                ok: true, requested: url, resolved_url: url, final_url: url, redirects: [], status: 200, content_type: "text/html",
                bytes: 512, truncated: false, sha256: "f".repeat(64), metadata: { title: "fixture" }, injection_signals: [],
                checked_at: new Date().toISOString(), error: null,
        } });
}

function toValidate(h: ReturnType<typeof harness>, level: string, requirements: unknown[], corroboration?: string) {
        const r = runner(h);
        r.must("QUERY");
        r.must("CLASSIFY", {
                objective: "Answer the question the user actually asked here", deliverable: "A short written answer with sources",
                level, stakes: "low", requirements: requirements.map((x) => ({ ...(x as object), ...(corroboration ? { corroboration } : {}) })),
        });
        const stages: string[] = level === "L06_HYPER_RIGOROUS"
                ? ["SELECT_METHODS", "ASSESS_COMPLEXITY", "IDENTIFY_CAPABILITIES", "PLAN", "EXECUTE", "EVALUATE_EVIDENCE"]
                : ["PLAN", "EXECUTE"];
        if (stages.includes("SELECT_METHODS")) r.must("SELECT_METHODS", { methods: [{ name: "source review", reason: "the answer rests on recorded sources" }] });
        if (stages.includes("ASSESS_COMPLEXITY")) r.must("ASSESS_COMPLEXITY");
        if (stages.includes("IDENTIFY_CAPABILITIES")) r.must("IDENTIFY_CAPABILITIES", { available: ["web_search"], missing: [] });
        const ev = [r.evidence("https://origin-one.example.org/doc")];
        r.must("PLAN", { operations: [{ id: "op1", capability: "web_search", depends_on: [], completion_condition: "The source is recorded", requirement_ids: ["R1"], tier: "A1" }] });
        r.must("EXECUTE", { operations: [{ id: "op1", status: "done", evidence_ids: [ev[0]] }] });
        if (stages.includes("EVALUATE_EVIDENCE")) r.must("EVALUATE_EVIDENCE", { claims: [{ id: "C1", text: "The recorded source supports the requirement", status: "SUPPORTED", evidence_ids: [ev[0]], requirement_ids: ["R1"] }], contradictions: [], assumptions: [] });
        assert.equal(r.get().current_stage, "VALIDATE");
        return { ...r, ev };
}

const requirement = (id: string, extra: Record<string, unknown> = {}) => ({ id, text: `Requirement ${id} must hold for the delivered result`, ...extra });

test("readiness is evidence-linked, deterministic and a true dry run", () => {
        const h = harness();
        const r = toValidate(h, "L02_STANDARD", [requirement("R1")]);
        const before = { revision: h.revision(r.id), events: h.events(r.id) };
        const dry = h.ok("readiness", { run_id: r.id });
        assert.equal(dry.readiness.dry_run, true);
        assert.equal(dry.readiness.evidence_linked, true);
        assert.equal(dry.readiness.requirements[0].status, "NEEDS_EVIDENCE");
        const review = h.ok("readiness", { run_id: r.id, requirements: [{ id: "R1", met: true, evidence_ids: [r.ev[0]] }] });
        assert.equal(review.readiness.would_pass, true);
        assert.equal(review.verified, false);
        assert.deepEqual({ revision: h.revision(r.id), events: h.events(r.id) }, before);
        const missing = h.ok("readiness", { run_id: r.id, requirements: [{ id: "R1", met: true, evidence_ids: [] }] });
        assert.equal(missing.readiness.would_pass, false);
        assert.ok(missing.readiness.blockers.some((b: string) => b.includes("cites no evidence")));
});

test("requirement-level corroboration: single_origin passes structurally and must be disclosed", () => {
        const h = harness();
        const r = toValidate(h, "L06_HYPER_RIGOROUS", [requirement("R1")], "single_origin");
        checked(h, r.id, r.ev[0]!, "origin-one.example.org");
        const v = (r.verify([{ id: "R1", met: true, evidence_ids: [r.ev[0]] }]) as any).result;
        assert.equal(v.passed, true);
        assert.deepEqual(v.corroboration_limitations, ["R1"]);
        assert.equal(v.semantic_assurance, "NOT_INDEPENDENTLY_REVIEWED");
        const missing = h.call("deliver_run", { run_id: r.id, unmet_requirements: [], missing_capabilities: [], unverified_assumptions: [], broken_scenarios: [], unknown_values: [] });
        assert.equal(missing.ok, false);
        assert.match((missing as any).message, /single_origin_requirements/);
        const delivered = h.ok("deliver_run", { run_id: r.id, unmet_requirements: [], missing_capabilities: [], unverified_assumptions: [], broken_scenarios: [], unknown_values: [], single_origin_requirements: ["R1"] });
        assert.equal(delivered.status, "DELIVERED_WITH_LIMITATIONS");
        assert.match(delivered.disclosure_text, /Delivered with limitations/);
        assert.equal(delivered.delivery.disclosures.single_origin_requirements[0], "R1");
});

test("independent_origins is still enforced per requirement; a safe limited delivery remains possible", () => {
        const h = harness();
        const r = toValidate(h, "L06_HYPER_RIGOROUS", [requirement("R1")], "independent_origins");
        checked(h, r.id, r.ev[0]!, "origin-one.example.org");
        const failed = (r.verify([{ id: "R1", met: true, evidence_ids: [r.ev[0]] }]) as any).result;
        assert.equal(failed.passed, false);
        assert.ok(failed.checks.find((c: any) => c.check === "independent_sources" && c.passed === false));
        assert.equal(failed.status, "VALIDATION_FAILED");
        const delivered = h.ok("deliver_run", { run_id: r.id, unmet_requirements: ["R1"], missing_capabilities: [], unverified_assumptions: [], broken_scenarios: [], unknown_values: [], single_origin_requirements: [] });
        assert.equal(delivered.status, "DELIVERED_WITH_LIMITATIONS");
        assert.equal(delivered.delivery.validation, "failed");
        assert.match(delivered.disclosure_text, /does not establish semantic support or real-world truth/);
        assert.notEqual(delivered.status, "COMPLETED");
        // A terminal delivery is not cancelled or re-delivered.
        assert.equal((h.call("cancel_run", { run_id: r.id, reason: "changed my mind after delivery" }) as any).ok, false);
});

test("delivery refuses hidden gaps and never reports a failed run as COMPLETED", () => {
        const h = harness();
        const r = toValidate(h, "L02_STANDARD", [requirement("R1")]);
        const failed = (r.verify([{ id: "R1", met: false, evidence_ids: [] }]) as any).result;
        assert.equal(failed.passed, false);
        const bare = h.call("deliver_run", { run_id: r.id });
        assert.equal(bare.ok, false);
        assert.match((bare as any).message, /unmet_requirements/);
        const delivered = h.ok("deliver_run", { run_id: r.id, unmet_requirements: ["R1"] });
        assert.equal(delivered.status, "DELIVERED_WITH_LIMITATIONS");
        assert.equal(delivered.delivery.validation, "failed");
        assert.match(delivered.delivery.disclosure_text, /Delivered with limitations/);
});

test("repeated evidence and EXECUTE reports are idempotent, not duplicate work", () => {
        const h = harness();
        const r = runner(h);
        r.must("QUERY");
        r.must("CLASSIFY", { objective: "Answer the question the user actually asked here", deliverable: "A short written answer with sources", level: "L02_STANDARD", stakes: "low", requirements: [requirement("R1")] });
        const first = h.ok("record_evidence", { run_id: r.id, source_ref: "https://origin-one.example.org/doc", claim: "The source supports this recorded point", as_of: "2026-12-01" });
        const count = h.events(r.id);
        const again = h.ok("record_evidence", { run_id: r.id, source_ref: "https://origin-one.example.org/doc", claim: "The source supports this recorded point", as_of: "2026-12-01" });
        assert.equal(again.evidence_id, first.evidence_id);
        assert.equal(again.duplicate, true);
        assert.equal(h.events(r.id), count);
        r.must("PLAN", { operations: [{ id: "op1", capability: "web_search", depends_on: [], completion_condition: "The source is recorded", requirement_ids: ["R1"] }] });
        r.must("EXECUTE", { operations: [{ id: "op1", status: "done", evidence_ids: [first.evidence_id] }] });
        const afterExecute = h.events(r.id);
        const replay = h.call("submit_stage", { run_id: r.id, stage: "EXECUTE", outcome: "completed", summary: "EXECUTE: the work for this stage was done and checked, step 999.", data: { operations: [{ id: "op1", status: "done", evidence_ids: [first.evidence_id] }] } });
        assert.equal(replay.ok, true);
        assert.equal((replay as any).result.idempotent_replay, true);
        assert.equal(h.events(r.id), afterExecute);
});

test("recovery repairs derived state, records it, and refuses a corrupted log", () => {
        const h = harness();
        const r = toValidate(h, "L02_STANDARD", [requirement("R1")]);
        const stored = h.store.load(OWNER, r.id);
        const damaged = JSON.parse(JSON.stringify(stored.snapshot));
        damaged.stage_status.VALIDATE = "NOT_STARTED";
        h.store.save(OWNER, r.id, damaged, stored.meta, stored.revision);
        const report = h.ok("recover_run", { run_id: r.id });
        assert.equal(report.status, "RECOVERED");
        assert.ok(report.repairs.some((x: string) => x.includes("IN_PROGRESS restored on VALIDATE")));
        assert.ok(h.ok("get_run", { run_id: r.id }).stage_status.VALIDATE === "IN_PROGRESS");
        assert.equal(h.ok("recover_run", { run_id: r.id }).status, "CONSISTENT");

        // A duplicated/out-of-order event sequence is irreparable and is not silently rewritten.
        const current = h.store.load(OWNER, r.id);
        const broken = JSON.parse(JSON.stringify(current.snapshot));
        broken.events[1].sequence = 99;
        h.sql.exec("UPDATE host_runs SET snapshot_json = ? WHERE run_id = ?", JSON.stringify(broken), r.id);
        const bad = h.ok("recover_run", { run_id: r.id });
        assert.equal(bad.status, "IRREPARABLE");
        assert.ok(bad.repairs.some((x: string) => x.includes("not contiguous") || x.includes("sequence")));
});

test("terminal state is authoritative and tenant isolation holds", () => {
        const h = harness();
        const r = runner(h, "What is gravity?");
        r.must("QUERY");
        r.must("CLASSIFY", { objective: "Explain what gravity is in plain words", deliverable: "Two sentences in plain English", level: "L01_BASIC" });
        r.must("EXECUTE");
        const delivered = r.must("DELIVER", {});
        assert.equal(delivered.status, "DELIVERED_UNVERIFIED");
        assert.match(delivered.disclosure_text, /Delivered unverified/);
        assert.equal(h.ok("recover_run", { run_id: r.id }).status, "CONSISTENT");
        assert.equal((h.call("get_run", { run_id: r.id }, OTHER) as any).code, "RUN_NOT_FOUND");
        assert.deepEqual((h.call("list_runs", {}, OTHER) as any).result.runs, []);
});

test("idempotency keys make duplicate operation requests safe across retries", () => {
        const h = harness();
        const args = { task: "Explain why the sky is blue to a child", idempotency_key: "0f8fad5b-d9cb-469f-a165-70867728950e" };
        const first = h.ok("start_run", args);
        const second = h.ok("start_run", args);
        assert.equal(second.run_id, first.run_id);
        assert.equal(second.idempotent_replay, true);
        const different = h.call("start_run", { ...args, task: "Explain why the sky is green instead" });
        assert.equal(different.ok, false);
        assert.match((different as any).message, /idempotency_key/);
});
