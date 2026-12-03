import { randomUUID } from "node:crypto";
import { BrowserProviderError, type BrowserProviderId, type ProviderSession, type ProviderSessionOptions } from "../providers/contract.ts";
import { ProviderRouter } from "../routing/provider-router.ts";

export interface BrowserSessionRecord {
  handle: string;
  ownerId: string;
  provider: BrowserProviderId;
  providerSessionId: string;
  createdAt: string;
  /** ISO time after which the session is closed and its provider session is stopped. */
  expiresAt: string;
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

export class BrowserSessionManager {
  private readonly router: ProviderRouter;
  private readonly store: BrowserSessionStore;
  private readonly maxConcurrentPerOwner: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(router: ProviderRouter, store: BrowserSessionStore, maxConcurrentPerOwner = 3, options: { ttlMs?: number; now?: () => number } = {}) {
    this.router = router;
    this.store = store;
    this.maxConcurrentPerOwner = maxConcurrentPerOwner;
    this.ttlMs = Math.max(60_000, Math.min(options.ttlMs ?? DEFAULT_SESSION_TTL_MS, 24 * 60 * 60_000));
    this.now = options.now ?? Date.now;
  }

  async create(ownerId: string, options: ProviderSessionOptions = {}): Promise<PublicSessionHandle> {
    this.assertOwner(ownerId);
    // Reservation is atomic in the store, so concurrent create calls cannot exceed the owner limit.
    if (!(await this.store.reserve(ownerId, this.maxConcurrentPerOwner))) {
      throw new BrowserProviderError("steel", "Per-owner browser concurrency limit reached.", 429);
    }

    let reservationHeld = true;
    try {
      const routed = await this.router.createSession(options);
      const createdAt = new Date(this.now()).toISOString();
      const record: BrowserSessionRecord = {
        handle: randomUUID(),
        ownerId,
        provider: routed.session.provider,
        providerSessionId: routed.session.id,
        createdAt,
        expiresAt: new Date(this.now() + this.ttlMs).toISOString(),
      };
      try {
        // put() atomically converts the reserved slot into an active session row.
        await this.store.put(record);
        reservationHeld = false;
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
      // Provider creation or persistence failed before the reservation was committed.
      if (reservationHeld) await this.store.releaseReservation(ownerId);
    }
  }

  async resolve(ownerId: string, handle: string): Promise<ProviderSession> {
    this.assertOwner(ownerId);
    const record = await this.requireOwned(ownerId, handle);
    if (this.isExpired(record)) {
      // The caller is refused either way; a failed provider stop keeps the record for the next pass.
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
        await this.store.delete(record.handle);
        throw new BrowserProviderError(record.provider, "Browser session not found.", 404);
      }
      // Fail closed: a session whose provider state cannot be established is not used.
      throw new BrowserProviderError(record.provider, "Browser session status could not be reconciled; retry later.", 503);
    }
    if (remote.status !== "running" && remote.status !== "starting") {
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
        // Count a session as expired only once its provider session is really stopped; otherwise it
        // stays tracked and is retried, so a provider outage cannot silently orphan a billable session.
        if (await this.reap(record)) summary.expired++;
        else summary.unreconciled++;
        continue;
      }
      const provider = this.router.getProvider(record.provider);
      if (!provider) {
        await this.store.delete(record.handle);
        summary.orphaned++;
        continue;
      }
      try {
        const remote = await provider.getSession(record.providerSessionId);
        if (remote.status === "stopped" || remote.status === "failed") {
          await this.store.delete(record.handle);
          summary.orphaned++;
        } else if (remote.status === "unknown") {
          summary.unreconciled++;
        }
      } catch (error) {
        if (isProviderNotFound(error)) {
          await this.store.delete(record.handle);
          summary.orphaned++;
        } else {
          summary.unreconciled++;
        }
      }
    }
    return summary;
  }

  /** Records the manager still tracks; the runtime uses this to release engines for removed sessions. */
  async listActive(): Promise<BrowserSessionRecord[]> {
    return this.store.listAll();
  }

  private isExpired(record: BrowserSessionRecord): boolean {
    const expiresAt = Date.parse(record.expiresAt);
    // A record without a parsable expiry (for example one written before expiry existed) is stale.
    return !Number.isFinite(expiresAt) || expiresAt <= this.now();
  }

  /** @returns true when the provider session is stopped (or already gone) and the record was removed. */
  private async reap(record: BrowserSessionRecord): Promise<boolean> {
    const provider = this.router.getProvider(record.provider);
    if (provider) {
      try {
        await provider.stopSession(record.providerSessionId);
      } catch (error) {
        // Deleting the record here would orphan a billable provider session with nothing tracking it.
        if (!isProviderNotFound(error)) return false;
      }
    }
    await this.store.delete(record.handle);
    return true;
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
