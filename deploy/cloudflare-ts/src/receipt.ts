// Deterministic verification receipt (2026-12-24). The receipt pins what was checked, by which gate
// and contract, over digests of the exact answers and evidence. It is reproducible from stored state
// and is never a truth certificate: semantic_assurance states what independent review exists.
import { CONTRACT_VERSION } from "./contracts.generated.ts";
import type { ContractSemanticAssurance } from "./contracts.generated.ts";
import { GATE_VERSION, type Answer } from "./gate.ts";
import { canonicalJson } from "./store.ts";
import { digest } from "./text.ts";
import type { EvidenceRecord, RunState } from "./run.ts";
import type { VerificationLevel } from "./protocol.ts";

export type VerificationReceipt = {
        receipt_version: "1";
        contract_version: string;
        gate_version: string;
        run_id: string;
        issued_at: string;
        passed: boolean;
        answers_sha256: string;
        evidence_sha256: string;
        epistemic_boundary_sha256: string;
        semantic_assurance: ContractSemanticAssurance;
        receipt_sha256: string;
};

export function buildVerificationReceipt(input: {
        run: RunState;
        answers: Answer[];
        passed: boolean;
        levels: Record<string, VerificationLevel>;
        epistemicBoundary: string[];
        semanticAssurance: ContractSemanticAssurance;
        at: Date;
}): VerificationReceipt {
        const evidence = input.run.evidence.map((e: EvidenceRecord) => [e.id, e.type, e.verification, e.claim_sha256, e.as_of]);
        const fields = {
                receipt_version: "1" as const,
                contract_version: CONTRACT_VERSION,
                gate_version: GATE_VERSION,
                run_id: input.run.run_id,
                issued_at: input.at.toISOString(),
                passed: input.passed,
                answers_sha256: digest(canonicalJson({ answers: input.answers, levels: input.levels })),
                evidence_sha256: digest(canonicalJson(evidence)),
                epistemic_boundary_sha256: digest(canonicalJson(input.epistemicBoundary)),
                semantic_assurance: input.semanticAssurance,
        };
        return { ...fields, receipt_sha256: digest(canonicalJson(fields)) };
}
