import { randomUUID } from "node:crypto";

export const SUBMIT_APPROVAL_TTL_MS = 60_000;
export const SUBMIT_APPROVAL_ACTION = "submit" as const;

export type SubmitApprovalFailure = "missing" | "unknown" | "expired" | "already_used" | "wrong_owner" | "wrong_action";

export interface SubmitApprovalTicket {
  approval_id: string;
  action: typeof SUBMIT_APPROVAL_ACTION;
  session_id: string;
  selector: string;
  expires_at: string;
}

interface ApprovalEntry {
  ownerId: string;
  sessionId: string;
  selector: string;
  expiresAt: number;
  usedAt: number | null;
}

export function approvalFailureMessage(reason: SubmitApprovalFailure): string {
  switch (reason) {
    case "missing": return "Form submission requires an approval_id from aetherica_browser_request_submit_approval.";
    case "unknown": return "Submit approval is unknown or no longer valid.";
    case "expired": return "Submit approval has expired; request a new one.";
    case "already_used": return "Submit approval was already used; request a new one.";
    case "wrong_owner": return "Submit approval belongs to a different owner.";
    case "wrong_action": return "Submit approval is bound to a different session or form selector.";
  }
}

/**
 * In-memory single-process store for submit approvals. An approval is unguessable, expires, is
 * bound to the verified owner, session and exact form selector, and is consumed once before the
 * engine is allowed to call requestSubmit(). Multi-replica hosting would require a shared store.
 */
export class SubmitApprovalRegistry {
  private readonly entries = new Map<string, ApprovalEntry>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1_000, Math.min(options.ttlMs ?? SUBMIT_APPROVAL_TTL_MS, 10 * 60_000));
    this.maxEntries = Math.max(1, Math.min(options.maxEntries ?? 1_024, 10_000));
  }

  issue(ownerId: string, sessionId: string, selector = "form"): SubmitApprovalTicket {
    this.assertBinding(ownerId, sessionId, selector);
    const now = this.now();
    this.prune(now);
    const approvalId = randomUUID();
    const expiresAt = now + this.ttlMs;
    this.entries.set(approvalId, {
      ownerId,
      sessionId,
      selector: selector.trim(),
      expiresAt,
      usedAt: null,
    });
    return {
      approval_id: approvalId,
      action: SUBMIT_APPROVAL_ACTION,
      session_id: sessionId,
      selector: selector.trim(),
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  /** Atomically validate and consume one approval. A failed check does not burn the approval. */
  verifyAndConsume(approvalId: string | undefined, ownerId: string, sessionId: string, selector = "form"):
    { ok: true; approvalId: string } | { ok: false; reason: SubmitApprovalFailure } {
    if (typeof approvalId !== "string" || approvalId.trim().length === 0) return { ok: false, reason: "missing" };
    const entry = this.entries.get(approvalId);
    if (!entry) return { ok: false, reason: "unknown" };
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.entries.delete(approvalId);
      return { ok: false, reason: "expired" };
    }
    if (entry.usedAt !== null) return { ok: false, reason: "already_used" };
    if (entry.ownerId !== ownerId) return { ok: false, reason: "wrong_owner" };
    if (entry.sessionId !== sessionId || entry.selector !== selector.trim()) return { ok: false, reason: "wrong_action" };
    entry.usedAt = now;
    return { ok: true, approvalId };
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private assertBinding(ownerId: string, sessionId: string, selector: string): void {
    if (typeof ownerId !== "string" || ownerId.trim().length === 0 || ownerId.length > 256) throw new RangeError("Approval owner identity is required.");
    if (typeof sessionId !== "string" || sessionId.length !== 36) throw new RangeError("Approval session handle is invalid.");
    if (typeof selector !== "string" || selector.trim().length === 0 || selector.length > 2048) throw new RangeError("Approval selector is invalid.");
  }
}
