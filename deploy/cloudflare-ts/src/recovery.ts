// Event/snapshot recovery for a stored run (2026-12-24 recovery directive).
//
// A run is a JSON snapshot plus an append-only event log. Recovery validates the log and repairs only
// *derived* state (for example a stage left NOT_STARTED by a crash between two durable writes). It
// never rewrites a terminal status, never fabricates evidence, and records every repair as an event.
import { STAGES, isStage } from "./protocol.ts";
import { TERMINAL, advance, event, isRunState, type RunState } from "./run.ts";
import { canonicalJson } from "./store.ts";
import { digest } from "./text.ts";

export type RecoveryStatus = "CONSISTENT" | "RECOVERED" | "IRREPARABLE";

export interface RecoveryReport {
        run_id: string;
        status: RecoveryStatus;
        repairs: string[];
        events: number;
        snapshot_sha256: string;
        event_log_sha256: string;
}

const DELIVERED = new Set(["COMPLETED", "DELIVERED_WITH_LIMITATIONS", "DELIVERED_UNVERIFIED"]);

function logProblems(run: RunState): string[] {
        const problems: string[] = [];
        if (!Array.isArray(run.events) || run.events.length === 0) return ["the event log is empty"];
        run.events.forEach((e, i) => {
                if (e.sequence !== i + 1) problems.push(`event ${i + 1} has sequence ${String(e.sequence)}: the log is not contiguous or is duplicated`);
                if (!isStage(e.stage)) problems.push(`event ${String(e.sequence)} names an unknown stage`);
                if (typeof e.type !== "string" || !e.type) problems.push(`event ${String(e.sequence)} has no type`);
                if (typeof e.timestamp !== "string" || Number.isNaN(Date.parse(e.timestamp))) problems.push(`event ${String(e.sequence)} has no valid timestamp`);
        });
        return problems;
}

/**
 * Validate and, where safe, repair derived state. Returns a report; it mutates `run` only when a
 * repair is applied (the caller persists it inside one transaction). An irreparable log returns
 * IRREPARABLE with no mutation, so the caller can surface it instead of guessing.
 */
export function recoverRunState(run: RunState, at: Date = new Date()): RecoveryReport {
        const snapshotSha = digest(canonicalJson(run as unknown as Record<string, unknown>));
        const logSha = digest(canonicalJson(run.events as unknown as Record<string, unknown>));
        const base = { run_id: run.run_id, events: run.events.length, snapshot_sha256: snapshotSha, event_log_sha256: logSha };
        if (!isRunState(run)) return { ...base, status: "IRREPARABLE", repairs: ["the snapshot is not a protocol-v2 run"] };
        const problems = logProblems(run);
        if (problems.length) return { ...base, status: "IRREPARABLE", repairs: problems };
        if (!STAGES.includes(run.current_stage)) return { ...base, status: "IRREPARABLE", repairs: [`current_stage ${String(run.current_stage)} is not a protocol stage`] };

        const repairs: string[] = [];
        if (TERMINAL.has(run.status)) {
                // Terminal state is authoritative. A missing terminal artefact is reported, never rewritten.
                if (DELIVERED.has(run.status) && run.stage_status.DELIVER !== "COMPLETED") {
                        return { ...base, status: "IRREPARABLE", repairs: [`${run.status} without a completed DELIVER stage`] };
                }
                if (run.status === "CANCELLED" && !run.events.some((e) => e.type === "RUN_CANCELLED")) {
                        return { ...base, status: "IRREPARABLE", repairs: ["CANCELLED without a RUN_CANCELLED event"] };
                }
                return { ...base, status: "CONSISTENT", repairs: [] };
        }

        const stage = run.stage_status[run.current_stage];
        if (run.status === "VALIDATION_FAILED") {
                if (stage !== "FAILED") { run.stage_status[run.current_stage] = "FAILED"; repairs.push(`VALIDATION_FAILED restored on ${run.current_stage}`); }
        } else if (run.status === "PARTIAL" || run.status === "BLOCKED") {
                if (stage !== run.status) { run.stage_status[run.current_stage] = run.status; repairs.push(`${run.status} restored on ${run.current_stage} (was ${stage})`); }
        } else if (run.status === "IN_PROGRESS") {
                if (stage === "NOT_STARTED") {
                        run.stage_status[run.current_stage] = "IN_PROGRESS";
                        repairs.push(`IN_PROGRESS restored on ${run.current_stage}`);
                } else if (stage === "COMPLETED" || stage === "AUTO_SKIPPED") {
                        const before = run.current_stage;
                        advance(run);
                        repairs.push(run.current_stage === before
                                ? "run is past its last stage but not terminal: left for validation/delivery"
                                : `advanced from ${before} to ${run.current_stage}`);
                } else if (stage === "FAILED") {
                        run.stage_status[run.current_stage] = "IN_PROGRESS";
                        repairs.push(`stale FAILED stage ${run.current_stage} restored to IN_PROGRESS`);
                }
        }
        if (repairs.length) {
                for (const repair of repairs) event(run, "RUN_RECOVERED", { repair, at: at.toISOString() });
                return { ...base, status: "RECOVERED", repairs };
        }
        return { ...base, status: "CONSISTENT", repairs: [] };
}
