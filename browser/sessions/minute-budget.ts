import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const MS_PER_MINUTE = 60_000;

/** UTC calendar day key used for the daily budget reset. */
export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function minutesToMs(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes < 0) throw new RangeError("Browser budget minutes must be a non-negative finite number.");
  return Math.round(minutes * MS_PER_MINUTE);
}

function msToMinutes(ms: number): number {
  return ms / MS_PER_MINUTE;
}

export interface BudgetReservation {
  reservationId: string;
  ownerId: string;
  utcDay: string;
  reservedMinutes: number;
  expiresAt: string;
}

export interface BudgetSnapshot {
  utcDay: string;
  /** Minutes already charged for this owner and UTC day. */
  usedMinutes: number;
  /** Minutes held by active reservations. */
  reservedMinutes: number;
  /** Minutes that can still be reserved without exceeding the daily limit. */
  remainingMinutes: number;
}

export interface BudgetCharge {
  chargedMinutes: number;
  releasedMinutes: number;
  /** True when the reservation was already charged or released; the second call is a no-op. */
  alreadySettled: boolean;
}

export interface ReserveBudgetOptions {
  dailyLimitMinutes: number;
  reservationMinutes: number;
  ttlMinutes: number;
  now?: number;
}

/**
 * Durable per-owner daily browser-minute budget for the single-process hosted runtime.
 *
 * A reservation is written before a billable provider session starts. Charging converts the
 * reservation into usage atomically; releasing refunds the unused part. Reservations that outlive
 * their TTL (for example after a process crash) are charged in full by recover(), because the
 * actual browser time cannot be reconstructed. That is deliberately fail-closed: a restart may
 * overcharge a crashed session, but it can never forget usage and overcommit the daily budget.
 */
export class SqliteBrowserMinuteBudget {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private closed = false;

  constructor(path: string, options: { now?: () => number } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS browser_budget_usage (
      owner_id TEXT NOT NULL,
      utc_day TEXT NOT NULL,
      charged_ms INTEGER NOT NULL DEFAULT 0 CHECK(charged_ms >= 0),
      reserved_ms INTEGER NOT NULL DEFAULT 0 CHECK(reserved_ms >= 0),
      PRIMARY KEY(owner_id, utc_day)
    ) WITHOUT ROWID`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS browser_budget_reservations (
      reservation_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      utc_day TEXT NOT NULL,
      reserved_ms INTEGER NOT NULL CHECK(reserved_ms > 0),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','charged','released')),
      charged_ms INTEGER,
      settled_at TEXT
    ) WITHOUT ROWID`);
    this.db.exec("CREATE INDEX IF NOT EXISTS browser_budget_reservations_state ON browser_budget_reservations(state, expires_at)");
    this.now = options.now ?? Date.now;
  }

  /** Atomically reserve budget. Returns null when the daily limit would be exceeded. */
  async reserve(ownerId: string, options: ReserveBudgetOptions): Promise<BudgetReservation | null> {
    this.assertOpen();
    this.assertOwner(ownerId);
    const dailyLimitMs = minutesToMs(options.dailyLimitMinutes);
    const reservedMs = minutesToMs(options.reservationMinutes);
    const ttlMs = minutesToMs(options.ttlMinutes);
    if (dailyLimitMs <= 0) throw new RangeError("Daily browser budget must be positive.");
    if (reservedMs <= 0) throw new RangeError("Browser budget reservation must be positive.");
    if (ttlMs <= 0) throw new RangeError("Browser budget reservation TTL must be positive.");
    const now = options.now ?? this.now();
    const day = utcDayKey(now);
    const reservationId = randomUUID();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ttlMs).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const usage = this.db.prepare("SELECT charged_ms, reserved_ms FROM browser_budget_usage WHERE owner_id = ? AND utc_day = ?").get(ownerId, day) as { charged_ms: number; reserved_ms: number } | undefined;
      const chargedMs = usage?.charged_ms ?? 0;
      const heldMs = usage?.reserved_ms ?? 0;
      if (chargedMs + heldMs + reservedMs > dailyLimitMs) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db.prepare("INSERT INTO browser_budget_reservations(reservation_id, owner_id, utc_day, reserved_ms, created_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, 'reserved')")
        .run(reservationId, ownerId, day, reservedMs, createdAt, expiresAt);
      this.db.prepare(`INSERT INTO browser_budget_usage(owner_id, utc_day, charged_ms, reserved_ms) VALUES (?, ?, 0, ?)
        ON CONFLICT(owner_id, utc_day) DO UPDATE SET reserved_ms = reserved_ms + excluded.reserved_ms`).run(ownerId, day, reservedMs);
      this.db.exec("COMMIT");
      return { reservationId, ownerId, utcDay: day, reservedMinutes: msToMinutes(reservedMs), expiresAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Convert a reservation into usage. The charge is capped at the reserved amount, so a caller
   * cannot overcharge the budget, and a repeated charge is an idempotent no-op.
   */
  async charge(reservationId: string, actualMinutes: number, now = this.now()): Promise<BudgetCharge> {
    this.assertOpen();
    const requestedMs = minutesToMs(actualMinutes);
    this.db.exec("BEGIN IMMEDIATE");
    let result: BudgetCharge;
    try {
      const reservation = this.db.prepare("SELECT owner_id, utc_day, reserved_ms, state, charged_ms FROM browser_budget_reservations WHERE reservation_id = ?").get(reservationId) as {
        owner_id: string; utc_day: string; reserved_ms: number; state: string; charged_ms: number | null;
      } | undefined;
      if (!reservation) throw new Error("Unknown browser budget reservation.");
      if (reservation.state !== "reserved") {
        result = { chargedMinutes: msToMinutes(reservation.charged_ms ?? 0), releasedMinutes: 0, alreadySettled: true };
      } else {
        const chargedMs = Math.min(requestedMs, reservation.reserved_ms);
        const releasedMs = reservation.reserved_ms - chargedMs;
        this.db.prepare("UPDATE browser_budget_usage SET charged_ms = charged_ms + ?, reserved_ms = reserved_ms - ? WHERE owner_id = ? AND utc_day = ?")
          .run(chargedMs, reservation.reserved_ms, reservation.owner_id, reservation.utc_day);
        this.db.prepare("UPDATE browser_budget_reservations SET state = 'charged', charged_ms = ?, settled_at = ? WHERE reservation_id = ?")
          .run(chargedMs, new Date(now).toISOString(), reservationId);
        result = { chargedMinutes: msToMinutes(chargedMs), releasedMinutes: msToMinutes(releasedMs), alreadySettled: false };
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return result;
  }

  /** Release an unused reservation. Idempotent. */
  async release(reservationId: string, now = this.now()): Promise<void> {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const reservation = this.db.prepare("SELECT owner_id, utc_day, reserved_ms, state FROM browser_budget_reservations WHERE reservation_id = ?").get(reservationId) as {
        owner_id: string; utc_day: string; reserved_ms: number; state: string;
      } | undefined;
      if (!reservation || reservation.state !== "reserved") {
        this.db.exec("COMMIT");
        return;
      }
      this.db.prepare("UPDATE browser_budget_usage SET reserved_ms = reserved_ms - ? WHERE owner_id = ? AND utc_day = ?")
        .run(reservation.reserved_ms, reservation.owner_id, reservation.utc_day);
      this.db.prepare("UPDATE browser_budget_reservations SET state = 'released', settled_at = ? WHERE reservation_id = ?")
        .run(new Date(now).toISOString(), reservationId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Crash/restart recovery. Expired reservations are charged in full because the actual session
   * duration is unknown; they are never silently forgotten.
   */
  async recover(now = this.now()): Promise<{ charged: number; released: number }> {
    this.assertOpen();
    const nowIso = new Date(now).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT reservation_id, owner_id, utc_day, reserved_ms FROM browser_budget_reservations WHERE state = 'reserved' AND expires_at <= ?").all(nowIso) as {
        reservation_id: string; owner_id: string; utc_day: string; reserved_ms: number;
      }[];
      for (const row of rows) {
        this.db.prepare("UPDATE browser_budget_usage SET charged_ms = charged_ms + ?, reserved_ms = reserved_ms - ? WHERE owner_id = ? AND utc_day = ?")
          .run(row.reserved_ms, row.reserved_ms, row.owner_id, row.utc_day);
        this.db.prepare("UPDATE browser_budget_reservations SET state = 'charged', charged_ms = ?, settled_at = ? WHERE reservation_id = ?")
          .run(row.reserved_ms, nowIso, row.reservation_id);
      }
      this.db.exec("COMMIT");
      return { charged: rows.length, released: 0 };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async snapshot(ownerId: string, dailyLimitMinutes: number, now = this.now()): Promise<BudgetSnapshot> {
    this.assertOpen();
    this.assertOwner(ownerId);
    const day = utcDayKey(now);
    const row = this.db.prepare("SELECT charged_ms, reserved_ms FROM browser_budget_usage WHERE owner_id = ? AND utc_day = ?").get(ownerId, day) as { charged_ms: number; reserved_ms: number } | undefined;
    const usedMs = row?.charged_ms ?? 0;
    const reservedMs = row?.reserved_ms ?? 0;
    const limitMs = minutesToMs(dailyLimitMinutes);
    return {
      utcDay: day,
      usedMinutes: msToMinutes(usedMs),
      reservedMinutes: msToMinutes(reservedMs),
      remainingMinutes: msToMinutes(Math.max(0, limitMs - usedMs - reservedMs)),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private assertOwner(ownerId: string): void {
    if (typeof ownerId !== "string" || ownerId.trim().length === 0 || ownerId.length > 256) throw new RangeError("Browser budget owner identity is required.");
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Browser budget store is closed.");
  }
}
