import test from "node:test";
import assert from "node:assert/strict";
import { approvalFailureMessage, SubmitApprovalRegistry } from "./approval.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
const OTHER_SESSION = "00000000-0000-4000-8000-000000000002";

function registry(ttlMs = 60_000) {
  let now = Date.parse("2026-11-29T12:00:00.000Z");
  return {
    approvals: new SubmitApprovalRegistry({ now: () => now, ttlMs }),
    advance: (ms: number) => { now += ms; },
  };
}

test("a submit approval is owner- and action-bound and single-use", () => {
  const { approvals } = registry();
  const ticket = approvals.issue("owner-a", SESSION, "form#checkout");
  assert.equal(ticket.action, "submit");
  assert.equal(ticket.selector, "form#checkout");
  assert.equal(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form#checkout").ok, true);
  const reused = approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form#checkout");
  assert.deepEqual(reused, { ok: false, reason: "already_used" });
  assert.match(approvalFailureMessage("already_used"), /already used/);
});

test("missing, unknown and expired approvals are refused", () => {
  const { approvals, advance } = registry(60_000);
  assert.deepEqual(approvals.verifyAndConsume(undefined, "owner-a", SESSION), { ok: false, reason: "missing" });
  assert.deepEqual(approvals.verifyAndConsume("", "owner-a", SESSION), { ok: false, reason: "missing" });
  assert.deepEqual(approvals.verifyAndConsume("00000000-0000-4000-8000-000000000099", "owner-a", SESSION), { ok: false, reason: "unknown" });
  const ticket = approvals.issue("owner-a", SESSION);
  advance(60_000);
  assert.deepEqual(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION), { ok: false, reason: "expired" });
});

test("wrong owner and wrong action do not consume the approval", () => {
  const { approvals } = registry();
  const ticket = approvals.issue("owner-a", SESSION, "form#pay");
  assert.deepEqual(approvals.verifyAndConsume(ticket.approval_id, "owner-b", SESSION, "form#pay"), { ok: false, reason: "wrong_owner" });
  assert.deepEqual(approvals.verifyAndConsume(ticket.approval_id, "owner-a", OTHER_SESSION, "form#pay"), { ok: false, reason: "wrong_action" });
  assert.deepEqual(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form#other"), { ok: false, reason: "wrong_action" });
  assert.equal(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form#pay").ok, true);
});

test("the default selector binds an omitted selector to the default form", () => {
  const { approvals } = registry();
  const ticket = approvals.issue("owner-a", SESSION);
  assert.equal(ticket.selector, "form");
  assert.deepEqual(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form#other"), { ok: false, reason: "wrong_action" });
  assert.equal(approvals.verifyAndConsume(ticket.approval_id, "owner-a", SESSION, "form").ok, true);
});
