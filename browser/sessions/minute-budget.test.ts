import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteBrowserMinuteBudget, utcDayKey } from "./minute-budget.ts";

const LIMIT = 10;

async function withBudget(run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-budget-"));
  try {
    await run(join(dir, "budget.sqlite"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("concurrent reservations cannot overcommit the daily budget", async () => {
  await withBudget(async (path) => {
    const budget = new SqliteBrowserMinuteBudget(path);
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => budget.reserve("owner-a", {
        dailyLimitMinutes: 5, reservationMinutes: 1, ttlMinutes: 15,
      })));
      assert.equal(results.filter(Boolean).length, 5);
      const snapshot = await budget.snapshot("owner-a", 5);
      assert.equal(snapshot.reservedMinutes, 5);
      assert.equal(snapshot.remainingMinutes, 0);
      assert.equal(await budget.reserve("owner-a", { dailyLimitMinutes: 5, reservationMinutes: 1, ttlMinutes: 15 }), null);
      const other = await budget.reserve("owner-b", { dailyLimitMinutes: 5, reservationMinutes: 5, ttlMinutes: 15 });
      assert.ok(other, "a different owner has an independent daily budget");
    } finally { budget.close(); }
  });
});

test("charging is capped at the reservation, idempotent and refunds the unused hold", async () => {
  await withBudget(async (path) => {
    const budget = new SqliteBrowserMinuteBudget(path);
    try {
      const first = await budget.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 5, ttlMinutes: 15 });
      assert.ok(first);
      const over = await budget.charge(first.reservationId, 8);
      assert.deepEqual(over, { chargedMinutes: 5, releasedMinutes: 0, alreadySettled: false });
      assert.deepEqual(await budget.charge(first.reservationId, 1), { chargedMinutes: 5, releasedMinutes: 0, alreadySettled: true });
      assert.equal((await budget.snapshot("owner-a", LIMIT)).usedMinutes, 5);

      const second = await budget.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 5, ttlMinutes: 15 });
      assert.ok(second);
      assert.deepEqual(await budget.charge(second.reservationId, 2), { chargedMinutes: 2, releasedMinutes: 3, alreadySettled: false });
      const snapshot = await budget.snapshot("owner-a", LIMIT);
      assert.equal(snapshot.usedMinutes, 7);
      assert.equal(snapshot.reservedMinutes, 0);
      assert.equal(snapshot.remainingMinutes, 3);
      await assert.rejects(() => budget.charge("00000000-0000-4000-8000-000000000000", 1), /Unknown browser budget reservation/);
    } finally { budget.close(); }
  });
});

test("the daily budget resets at 00:00 UTC and keeps prior days separate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-budget-reset-"));
  const path = join(dir, "budget.sqlite");
  let now = Date.parse("2026-11-29T23:59:00.000Z");
  const budget = new SqliteBrowserMinuteBudget(path, { now: () => now });
  try {
    assert.equal(utcDayKey(now), "2026-11-29");
    const before = await budget.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: LIMIT, ttlMinutes: 15 });
    assert.ok(before);
    assert.equal(await budget.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 1, ttlMinutes: 15 }), null);

    now = Date.parse("2026-11-30T00:00:01.000Z");
    assert.equal(utcDayKey(now), "2026-11-30");
    assert.deepEqual(await budget.snapshot("owner-a", LIMIT), { utcDay: "2026-11-30", usedMinutes: 0, reservedMinutes: 0, remainingMinutes: LIMIT });
    const after = await budget.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: LIMIT, ttlMinutes: 15 });
    assert.ok(after);

    // The previous day's hold still settles into the previous day's row.
    await budget.charge(before.reservationId, 3);
    assert.equal((await budget.snapshot("owner-a", LIMIT, Date.parse("2026-11-29T23:59:30.000Z"))).usedMinutes, 3);
    assert.equal((await budget.snapshot("owner-a", LIMIT)).usedMinutes, 0);
  } finally {
    budget.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("restart preserves active holds and charges expired holds in full", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-budget-recovery-"));
  const path = join(dir, "budget.sqlite");
  const t0 = Date.parse("2026-11-29T12:00:00.000Z");
  try {
    const first = new SqliteBrowserMinuteBudget(path, { now: () => t0 });
    const active = await first.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 4, ttlMinutes: 15 });
    const crashed = await first.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 3, ttlMinutes: 15 });
    assert.ok(active && crashed);
    first.close();

    const reopened = new SqliteBrowserMinuteBudget(path, { now: () => t0 + 60_000 });
    assert.equal((await reopened.snapshot("owner-a", LIMIT)).reservedMinutes, 7);
    assert.deepEqual(await reopened.recover(), { charged: 0, released: 0 });
    assert.equal(await reopened.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 4, ttlMinutes: 15 }), null);
    // The hold survived the restart, so the real elapsed time can still be charged.
    assert.deepEqual(await reopened.charge(active.reservationId, 1), { chargedMinutes: 1, releasedMinutes: 3, alreadySettled: false });
    reopened.close();

    const afterExpiry = new SqliteBrowserMinuteBudget(path, { now: () => t0 + 16 * 60_000 });
    assert.deepEqual(await afterExpiry.recover(), { charged: 1, released: 0 });
    const snapshot = await afterExpiry.snapshot("owner-a", LIMIT);
    assert.equal(snapshot.usedMinutes, 4);
    assert.equal(snapshot.reservedMinutes, 0);
    assert.equal(snapshot.remainingMinutes, 6);
    assert.ok(await afterExpiry.reserve("owner-a", { dailyLimitMinutes: LIMIT, reservationMinutes: 6, ttlMinutes: 15 }));
    afterExpiry.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
