// Evidence-linked readiness (2026-12-24 architecture recovery). Readiness is a deterministic,
// read-only projection of the run's ledger and evidence. It is NOT a second gate and never changes
// state: a dry-run asks "what is missing before VALIDATE could pass?" and says so by requirement.
import { levelRank } from "./protocol.ts";
import { SUPPORTING_STATUSES } from "./protocol.ts";
import type { Claim, Requirement } from "./ledger.ts";
import type { EvidenceRecord, RunState } from "./run.ts";
import { COMPUTE, ENGINE_TYPES, SEMANTIC_REVIEW, USER_APPROVAL } from "./gate.ts";
import { independenceGroups, sourceIdentity } from "./sources.ts";
import type { Answer } from "./gate.ts";
import type { ContractSemanticAssurance } from "./contracts.generated.ts";

export type RequirementReadinessStatus =
        | "READY" | "AWAITING_VALIDATION" | "NEEDS_PRIOR_STAGES" | "NEEDS_EVIDENCE" | "NEEDS_CLAIM_SUPPORT"
        | "NEEDS_OPERATION_COMPLETION" | "NEEDS_CORROBORATION" | "UNMET" | "VALIDATION_FAILED" | "CLOSED" | "UNASSESSED";

export interface RequirementReadiness {
        id: string;
        importance: "must" | "should";
        status: RequirementReadinessStatus;
        corroboration: Requirement["corroboration"];
        evidence_ids: string[];
        independent_origins: number;
        reasons: string[];
        semantic_assurance: ContractSemanticAssurance;
}

export interface Readiness {
        run_id: string;
        status: "READY_TO_VALIDATE" | "NOT_READY" | "VALIDATION_FAILED" | "CLOSED";
        dry_run: boolean;
        requirements: RequirementReadiness[];
        blockers: string[];
        evidence_linked: boolean;
        semantic_assurance: ContractSemanticAssurance;
        would_pass: boolean | null;
}

const isSource = (e: EvidenceRecord) => !ENGINE_TYPES.has(e.type) && e.type !== USER_APPROVAL && e.type !== SEMANTIC_REVIEW;

/** The cited evidence a requirement rests on, from an explicit answer or the last validation. */
function cited(set: Answer | undefined, requirementId: string, claims: Claim[]): string[] {
        if (set) return [...new Set([...set.evidence_ids, ...set.items.flatMap((i) => i.evidence_ids)])];
        return [...new Set(claims.filter((c) => c.requirement_ids.includes(requirementId)).flatMap((c) => c.evidence_ids))];
}

function assurance(claims: Claim[]): ContractSemanticAssurance {
        if (!claims.some((c) => SUPPORTING_STATUSES.has(c.status))) return "NOT_APPLICABLE";
        return "NOT_INDEPENDENTLY_REVIEWED";
}

/**
 * Compute readiness. When `answers` are supplied this is a dry run of the gate's requirement checks;
 * no event, revision or verification is written. `wouldPass` is set by the caller only when it ran
 * the real gate in dry-run mode.
 */
export function computeReadiness(run: RunState, answers: Answer[] | null = null, at: Date = new Date()): Readiness {
        const requirements = run.ledger.classify?.requirements ?? [];
        const claims = run.ledger.evaluation?.claims ?? [];
        const evidence = new Map(run.evidence.map((e) => [e.id, e]));
        const answerMap = new Map((answers ?? []).map((a) => [a.id, a]));
        const last = run.verifications[run.verifications.length - 1];
        const prior = ["QUERY", "CLASSIFY", "SELECT_METHODS", "ASSESS_COMPLEXITY", "IDENTIFY_CAPABILITIES", "PLAN", "EXECUTE", "EVALUATE_EVIDENCE"]
                .filter((s) => !["COMPLETED", "AUTO_SKIPPED"].includes(run.stage_status[s as keyof typeof run.stage_status]));
        const terminal = ["COMPLETED", "DELIVERED_WITH_LIMITATIONS", "DELIVERED_UNVERIFIED", "CANCELLED"].includes(run.status);
        const rank = levelRank(run.level);

        const per = requirements.map((r): RequirementReadiness => {
                const answer = answerMap.get(r.id);
                const effective = answer ?? (run.stage_status.VALIDATE === "COMPLETED" && last
                        ? (last.answers as unknown as Answer[]).find((a) => a.id === r.id) : undefined);
                const ids = cited(effective, r.id, claims);
                const linkedClaims = claims.filter((c) => c.requirement_ids.includes(r.id) || c.evidence_ids.some((id) => ids.includes(id)));
                const sources = ids.map((id) => evidence.get(id)).filter((e): e is EvidenceRecord => !!e && isSource(e));
                const groups = independenceGroups(sources.map((e) => sourceIdentity(e, undefined)));
                const base = { id: r.id, importance: r.importance, corroboration: r.corroboration, evidence_ids: ids, independent_origins: groups.length, semantic_assurance: assurance(linkedClaims) };
                const reasons: string[] = [];
                if (terminal) return { ...base, status: "CLOSED", reasons: ["the run is terminal"] };
                if (run.status === "VALIDATION_FAILED") return { ...base, status: "VALIDATION_FAILED", reasons: ["the last validation failed; re-enter an earlier stage or deliver with limitations"] };
                if (prior.length) return { ...base, status: "NEEDS_PRIOR_STAGES", reasons: [`open stages: ${prior.join(", ")}`] };
                if (effective && effective.met !== true) return { ...base, status: "UNMET", reasons: [`${r.id} is ${effective.met === "partial" ? "partially met" : "not met"}`] };
                if (!effective) {
                        if (!ids.length) return { ...base, status: "NEEDS_EVIDENCE", reasons: [`${r.id} cites no evidence yet`] };
                        return { ...base, status: "AWAITING_VALIDATION", reasons: [`${r.id} has evidence but no answer from rigorx_verify`] };
                }
                if (!ids.length) reasons.push(`${r.id} cites no evidence`);
                for (const id of ids) {
                        const e = evidence.get(id);
                        if (!e) { reasons.push(`${id} does not exist in this run`); continue; }
                        if ((e.type === COMPUTE || e.type === "SOURCE_CHECK") && (e.verification !== "ENGINE_VERIFIED" || e.details.ok !== true)) reasons.push(`${id} is a failed engine receipt`);
                }
                if (r.corroboration === "independent_origins" && groups.length < 2) reasons.push(`${r.id} declares independent_origins but cites ${groups.length} independent origin${groups.length === 1 ? "" : "s"}`);
                if (rank >= 3) {
                        const statused = new Set(claims.flatMap((c) => c.evidence_ids));
                        for (const id of ids) {
                                const e = evidence.get(id);
                                if (e && !ENGINE_TYPES.has(e.type) && e.type !== USER_APPROVAL && !statused.has(id)) reasons.push(`${id} has no claim status`);
                        }
                        if (!linkedClaims.some((c) => SUPPORTING_STATUSES.has(c.status))) reasons.push(`${r.id} has no ESTABLISHED, VERIFIED or SUPPORTED claim resting on its evidence`);
                }
                const planned = (run.ledger.plan?.operations ?? []).filter((o) => o.requirement_ids.includes(r.id));
                const reports = new Map((run.ledger.execution?.operations ?? []).map((o) => [o.id, o.status]));
                const undone = planned.filter((o) => reports.get(o.id) !== "done").map((o) => o.id);
                if (undone.length) reasons.push(`planned operations not done: ${undone.join(", ")}`);
                const status: RequirementReadinessStatus = !ids.length ? "NEEDS_EVIDENCE"
                        : undone.length ? "NEEDS_OPERATION_COMPLETION"
                        : r.corroboration === "independent_origins" && groups.length < 2 ? "NEEDS_CORROBORATION"
                        : rank >= 3 && !linkedClaims.some((c) => SUPPORTING_STATUSES.has(c.status)) ? "NEEDS_CLAIM_SUPPORT"
                        : reasons.length ? "UNMET" : "READY";
                return { ...base, status, reasons };
        });

        const allMust = per.filter((p) => p.importance === "must");
        const blockers = per.flatMap((p) => p.importance === "must" ? p.reasons : []);
        const status: Readiness["status"] = terminal ? "CLOSED"
                : run.status === "VALIDATION_FAILED" ? "VALIDATION_FAILED"
                : blockers.length || !requirements.length ? "NOT_READY" : "READY_TO_VALIDATE";
        const linked = requirements.every((r) => {
                const p = per.find((x) => x.id === r.id)!;
                return p.status !== "READY" || p.evidence_ids.length > 0;
        });
        return {
                run_id: run.run_id, status, dry_run: answers === null, requirements: per,
                blockers: [...new Set(blockers)], evidence_linked: linked,
                semantic_assurance: assurance(claims), would_pass: null,
        };
}

