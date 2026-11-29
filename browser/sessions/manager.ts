import { randomUUID } from "node:crypto";
import { BrowserProviderError, type BrowserProviderId, type ProviderSession, type ProviderSessionOptions } from "../providers/contract.ts";
import { ProviderRouter } from "../routing/provider-router.ts";
import type { BudgetReservation, SqliteBrowserMinuteBudget } from "./minute-budget.ts";

export interface BrowserSessionRecord {
  handle: string;
  ownerId: string;
  provider: BrowserProviderId;
  providerSessionId: string;
  createdAt: string;
  /** ISO time after which the session is closed and its provider session is stopped. */
  expiresAt: string;
  /** Durable daily-budget reservation charged when the session ends. */
  budgetReservationId?: string;
}

export interface BrowserSessionStore {
  get(handle: string): Promise<BrowserSessionRecord | undefined>;
  listByOwner(ownerId: string): Promise<BrowserSessionRecord[]>;
  /** Every session record, for expiry and orphan reconciliation (bounded by the active-session cap). */
  listAll(): Promise<BrowserSessionRecord[]>;
  /** Atomically persist a session and consume the reservation acquired by reserve(). */
  put(record: BrowserSessionRecord): Promise<void>;
  delete(handle: string): Promise<void>;
  /** Atomically reserve one of an owner's active-session slots before creating a billable provider session. */
  reserve(ownerId: string, maximum: number): Promise<boolean>;
  releaseReservation(ownerId: string): Promise<void>;
}

export interface ReconcileSummary {
  /** Records examined. */
  checked: number;
  /** Expired sessions stopped and removed. */
  expired: number;
  /** Records whose provider session is gone (stopped, failed or unknown to the provider) and were removed. */
  orphaned: number;
  /** Records whose provider state could not be established; they stay fail-closed and cannot be used. */
  unreconciled: number;
}

export const DEFAULT_SESSION_TTL_MS = 15 * 60_000;

export interface PublicSessionHandle {
  sessionId: string;
  provider: BrowserProviderId;
  status: "running";
  createdAt: string;
  liveViewUrl?: string;
}

export interface BrowserSessionManagerOptions {
  ttlMs?: number;
  now?: () => number;
  /** Durable daily browser-minute budget; when absent, only the concurrency cap applies. */
  budget?: SqliteBrowserMinuteBudget;
  dailyBudgetMinutes?: number;
  /** Minutes held per session. Defaults to the session TTL, capped by the daily limit. */
  budgetReservationMinutes?: number;
}

export class BrowserSessionManager {
  private readonly router: ProviderRouter;
  private readonly store: BrowserSessionStore;
  private readonly maxConcurrentPerOwner: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly budget: SqliteBrowserMinuteBudget | null;
  private readonly dailyBudgetMinutes: number;
  private readonly budgetReservationMinutes: number;

  constructor(router: ProviderRouter, store: BrowserSessionStore, maxConcurrentPerOwner = 3, options: BrowserSessionManagerOptions = {}) {
    this.router = router;
    this.store = store;
    this.maxConcurrentPerOwner = maxConcurrentPerOwner;
    this.ttlMs = Math.max(60_000, Math.min(options.ttlMs ?? DEFAULT_SESSION_TTL_MS, 24 * 60 * 60_000));
    this.now = options.now ?? Date.now;
    this.budget = options.budget ?? null;
    this.dailyBudgetMinutes = Math.max(1, options.dailyBudgetMinutes ?? 10);
    this.budgetReservationMinutes = Math.max(1 / 60, options.budgetReservationMinutes ?? this.ttlMs / 60_000);
  }

  async create(ownerId: string, options: ProviderSessionOptions = {}): Promise<PublicSessionHandle> {
    this.assertOwner(ownerId);
    let budgetReservation: BudgetReservation | null = null;
    if (this.budget) {
      const now = this.now();
      // Hold only what remains, so a partly used day still permits a shorter session.
      const remaining = (await this.budget.snapshot(ownerId, this.dailyBudgetMinutes, now)).remainingMinutes;
      const reservationMinutes = Math.min(this.budgetReservationMinutes, remaining);
      if (reservationMinutes < 1 / 60) {
        throw new BrowserProviderError("steel", "Daily browser-minute budget exhausted.", 429);
      }
      budgetReservation = await this.budget.reserve(ownerId, {
        dailyLimitMinutes: this.dailyBudgetMinutes,
        reservationMinutes,
        ttlMinutes: this.ttlMs / 60_000,
        now,
      });
      if (!budgetReservation) {
        throw new BrowserProviderError("steel", "Daily browser-minute budget exhausted.", 429);
      }
    }

    let budgetHeld = Boolean(budgetReservation);
    let reservationHeld = false;
    try {
      // Reservation is atomic in the store, so concurrent create calls cannot exceed the owner limit.
      if (!(await this.store.reserve(ownerId, this.maxConcurrentPerOwner))) {
        throw new BrowserProviderError("steel", "Per-owner browser concurrency limit reached.", 429);
      }
      reservationHeld = true;
      const routed = await this.router.createSession(options);
      const createdAt = new Date(this.now()).toISOString();
      const budgetTtlMs = budgetReservation ? budgetReservation.reservedMinutes * 60_000 : this.ttlMs;
      const record: BrowserSessionRecord = {
        handle: randomUUID(),
        ownerId,
        provider: routed.session.provider,
        providerSessionId: routed.session.id,
        createdAt,
        expiresAt: new Date(this.now() + Math.min(this.ttlMs, budgetTtlMs)).toISOString(),
        ...(budgetReservation ? { budgetReservationId: budgetReservation.reservationId } : {}),
      };
      try {
        // put() atomically converts the reserved slot into an active session row.
        await this.store.put(record);
        reservationHeld = false;
        budgetHeld = false;
      } catch {
        // Do not orphan a billable provider session if durable ownership storage fails.
        await this.router.getProvider(record.provider)?.stopSession(record.providerSessionId).catch(() => {});
        throw new BrowserProviderError(record.provider, "Could not persist session ownership; provider session was stopped.");
      }
      return {
        sessionId: record.handle,
        provider: record.provider,
        status: "running",
        createdAt: record.createdAt,
        ...(routed.session.liveViewUrl ? { liveViewUrl: routed.session.liveViewUrl } : {}),
      };
    } finally {
      // Provider creation or persistence failed before the reservations were committed.
      if (reservationHeld) await this.store.releaseReservation(ownerId);
      if (budgetHeld && budgetReservation) await this.budget?.release(budgetReservation.reservationId).catch(() => {});
    }
  }

  async resolve(ownerId: string, handle: string): Promise<ProviderSession> {
    this.assertOwner(ownerId);
    const record = await this.requireOwned(ownerId, handle);
    if (this.isExpired(record)) {
      await this.reap(record);
      throw new BrowserProviderError(record.provider, "Browser session expired.", 410);
    }
    const provider = this.router.getProvider(record.provider);
    if (!provider) throw new BrowserProviderError(record.provider, "Session provider is not configured.");
    let remote: ProviderSession;
    try {
      remote = await provider.getSession(record.providerSessionId);
    } catch (error) {
      if (isProviderNotFound(error)) {
        await this.settleBudget(record);
        await this.store.delete(record.handle);
        throw new BrowserProviderError(record.provider, "Browser session not found.", 404);
      }
      // Fail closed: a session whose provider state cannot be established is not used.
      throw new BrowserProviderError(record.provider, "Browser session status could not be reconciled; retry later.", 503);
    }
    if (remote.status !== "running" && remote.status !== "starting") {
      await this.settleBudget(record);
      await this.store.delete(record.handle);
      throw new BrowserProviderError(record.provider, "Browser session is no longer running.", 410);
    }
    return remote;
  }

  async close(ownerId: string, handle: string): Promise<void> {
    this.assertOwner(ownerId);
    const record = await this.requireOwned(ownerId, handle);
    const provider = this.router.getProvider(record.provider);
    if (!provider) throw new BrowserProviderError(record.provider, "Session provider is not configured.");
    await provider.stopSession(record.providerSessionId);
    await this.settleBudget(record);
    await this.store.delete(record.handle);
  }

  /**
   * Expiry and orphan reconciliation: stop expired provider sessions (they are billable) and drop
   * records whose provider session is gone. Records whose status cannot be established are counted
   * but kept; resolve() refuses them, so they cannot be used until a later reconciliation succeeds.
   */
  async reconcile(): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { checked: 0, expired: 0, orphaned: 0, unreconciled: 0 };
    for (const record of await this.store.listAll()) {
      summary.checked++;
      if (this.isExpired(record)) {
        await this.reap(record);
        summary.expired++;
        continue;
      }
      const provider = this.router.getProvider(record.provider);
      if (!provider) {
        await this.settleBudget(record);
        await this.store.delete(record.handle);
        summary.orphaned++;
        continue;
      }
      try {
        const remote = await provider.getSession(record.providerSessionId);
        if (remote.status === "stopped" || remote.status === "failed") {
          await this.settleBudget(record);
          await this.store.delete(record.handle);
          summary.orphaned++;
        } else if (remote.status === "unknown") {
          summary.unreconciled++;
        }
      } catch (error) {
        if (isProviderNotFound(error)) {
          await this.settleBudget(record);
          await this.store.delete(record.handle);
          summary.orphaned++;
        } else {
          summary.unreconciled++;
        }
      }
    }
    return summary;
  }

  private isExpired(record: BrowserSessionRecord): boolean {
    const expiresAt = Date.parse(record.expiresAt);
    // A record without a parsable expiry (for example one written before expiry existed) is stale.
    return !Number.isFinite(expiresAt) || expiresAt <= this.now();
  }

  private async reap(record: BrowserSessionRecord): Promise<void> {
    const provider = this.router.getProvider(record.provider);
    if (provider) await provider.stopSession(record.providerSessionId).catch(() => {});
    await this.settleBudget(record);
    await this.store.delete(record.handle);
  }

  /** Charge actual elapsed minutes and refund the unused hold. Failures leave the hold for recovery. */
  private async settleBudget(record: BrowserSessionRecord, now = this.now()): Promise<void> {
    if (!this.budget || !record.budgetReservationId) return;
    const createdAt = Date.parse(record.createdAt);
    const elapsedMinutes = Number.isFinite(createdAt) ? Math.max(0, now - createdAt) / 60_000 : this.ttlMs / 60_000;
    await this.budget.charge(record.budgetReservationId, elapsedMinutes, now);
  }

  private async requireOwned(ownerId: string, handle: string): Promise<BrowserSessionRecord> {
    if (!/^[0-9a-f-]{36}$/i.test(handle)) throw new BrowserProviderError("steel", "Invalid browser session handle.", 404);
    const record = await this.store.get(handle);
    if (!record || record.ownerId !== ownerId) {
      // Do not reveal whether a handle belongs to another account.
      throw new BrowserProviderError("steel", "Browser session not found.", 404);
    }
    return record;
  }

  private assertOwner(ownerId: string): void {
    if (typeof ownerId !== "string" || ownerId.trim().length === 0 || ownerId.length > 256) {
      throw new BrowserProviderError("steel", "Authenticated owner identity is required.", 401);
    }
  }
}

function isProviderNotFound(error: unknown): boolean {
  return error instanceof BrowserProviderError && error.statusCode === 404;
}
