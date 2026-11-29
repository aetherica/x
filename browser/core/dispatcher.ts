// Multi-host dispatcher: one BrowserEngine that spreads work over several backends (Cloudflare Browser
// Rendering, Render, Vercel, local GeckoDriver ...) and moves to another backend when one fails.
//
// Rules:
//   - A session (open -> read/click/type/submit/screenshot -> close) stays on the backend that opened it:
//     page state lives in that browser, so a session is never split.
//   - Independent URLs (openMany) are spread over all healthy backends in parallel.
//   - Failover happens only on infrastructure failure (status ERROR or a thrown error that is not a
//     policy result). BLOCKED and NEEDS_HUMAN are policy outcomes (robots, private address, CAPTCHA,
//     login, paywall): retrying them on another host would be a way round the policy, so they are
//     returned as they are, whether a backend returns or throws them.
//   - Pacing is per target host and shared by all backends: spreading over hosts must not raise the
//     request rate any one site sees (README: one-second host pacing).
import type { BrowserEngine, BrowserResult, ClickOptions, DownloadOptions, OpenOptions, ReadOptions, ScreenshotOptions, SubmitOptions, TypeOptions } from "./types.ts";

export type HostKind = "cloudflare" | "render" | "vercel" | "local" | "other";

export interface Backend {
 readonly id: string;
 readonly host: HostKind;
 /** Sessions this backend may run at once (its plan or budget limit). */
 readonly maxConcurrent: number;
 /** A fresh, isolated engine for one session. */
 create(): Promise<BrowserEngine>;
}

export interface DispatcherOptions {
 /** Minimum milliseconds between two page opens on one target host, across all backends. */
 hostIntervalMs?: number;
 /** After a failure a backend is skipped for this long, doubling per consecutive failure. */
 cooldownMs?: number;
 maxCooldownMs?: number;
 now?: () => number;
 sleep?: (ms: number) => Promise<void>;
}

interface BackendState { backend: Backend; active: number; failures: number; skipUntil: number; latencyMs: number }

const INFRA_FAILURE = (r: BrowserResult) => r.status === "ERROR";

/** Normalizes the pacing key: one site is one hostname, with or without the root dot. */
function paceHost(url: string): string | null {
 try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return null; }
}

export class BackendPool {
 private readonly states: BackendState[];
 private readonly hostTail = new Map<string, Promise<void>>();
 private readonly hostLast = new Map<string, number>();
 readonly hostIntervalMs: number;
 private readonly cooldownMs: number;
 private readonly maxCooldownMs: number;
 readonly now: () => number;
 readonly sleep: (ms: number) => Promise<void>;

 constructor(backends: Backend[], options: DispatcherOptions = {}) {
  if (backends.length === 0) throw new Error("at least one backend is required");
  const ids = new Set(backends.map((b) => b.id));
  if (ids.size !== backends.length) throw new Error("backend ids must be unique");
  for (const b of backends) if (!Number.isInteger(b.maxConcurrent) || b.maxConcurrent < 1) throw new Error(`backend ${b.id}: maxConcurrent must be a positive integer`);
  this.states = backends.map((backend) => ({ backend, active: 0, failures: 0, skipUntil: 0, latencyMs: 0 }));
  this.hostIntervalMs = options.hostIntervalMs ?? 1000;
  this.cooldownMs = options.cooldownMs ?? 30_000;
  this.maxCooldownMs = options.maxCooldownMs ?? 600_000;
  this.now = options.now ?? Date.now;
  this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
 }

 /** Healthy backends with a free slot, best first: fewest failures, most free capacity, then lowest latency. */
 candidates(exclude: ReadonlySet<string> = new Set()): BackendState[] {
  const t = this.now();
  return this.states
   .filter((s) => !exclude.has(s.backend.id) && s.skipUntil <= t && s.active < s.backend.maxConcurrent)
   .sort((a, b) => a.failures - b.failures || (b.backend.maxConcurrent - b.active) / b.backend.maxConcurrent - (a.backend.maxConcurrent - a.active) / a.backend.maxConcurrent || a.latencyMs - b.latencyMs);
 }

 acquire(s: BackendState): void { s.active++; }
 release(s: BackendState): void { s.active = Math.max(0, s.active - 1); }

 succeeded(s: BackendState, ms: number): void {
  s.failures = 0;
  s.skipUntil = 0;
  s.latencyMs = s.latencyMs === 0 ? ms : Math.round(s.latencyMs * 0.7 + ms * 0.3);
 }

 failed(s: BackendState): void {
  s.failures++;
  s.skipUntil = this.now() + Math.min(this.maxCooldownMs, this.cooldownMs * 2 ** (s.failures - 1));
 }

 /** Runs `request` after this target host's turn. Turns are serialized per host and shared by all
  * backends. The turn is released as soon as the request starts, so the interval is measured from the
  * previous request rather than from when the call was made; slow backend creation and failover
  * retries cannot make two requests to one site closer than hostIntervalMs. */
 async runPaced<T>(url: string, request: () => Promise<T>): Promise<T> {
  const host = paceHost(url);
  if (host === null) return request(); // the engine's own URL check rejects it
  const previous = this.hostTail.get(host) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const tail = previous.then(() => gate, () => gate);
  this.hostTail.set(host, tail);
  const done = () => { release(); if (this.hostTail.get(host) === tail) this.hostTail.delete(host); };
  try {
   await previous.catch(() => {});
   const last = this.hostLast.get(host);
   if (last !== undefined) {
    const wait = this.hostIntervalMs - (this.now() - last);
    if (wait > 0) await this.sleep(wait);
   }
   this.hostLast.set(host, this.now());
  } catch (e) {
   done();
   throw e;
  }
  let result: Promise<T>;
  try { result = request(); } catch (e) { done(); throw e; }
  done();
  return result;
 }

 /** Free session slots on healthy (not cooling) backends. */
 freeCapacity(): number {
  const t = this.now();
  return this.states.reduce((n, s) => n + (s.skipUntil <= t ? Math.max(0, s.backend.maxConcurrent - s.active) : 0), 0);
 }

 snapshot(): { id: string; host: HostKind; active: number; max: number; failures: number; cooling: boolean; latency_ms: number }[] {
  const t = this.now();
  return this.states.map((s) => ({ id: s.backend.id, host: s.backend.host, active: s.active, max: s.backend.maxConcurrent, failures: s.failures, cooling: s.skipUntil > t, latency_ms: s.latencyMs }));
 }
}

type Bound = { state: BackendState; engine: BrowserEngine };

/** Opens a URL on the best backend, moving to the next one on infrastructure failure. */
async function openOnPool(pool: BackendPool, options: OpenOptions): Promise<{ result: BrowserResult; bound: Bound | null }> {
 const tried = new Set<string>();
 let last: BrowserResult = { status: "ERROR", message: "no backend available: all are busy or cooling down after failures" };
 for (;;) {
  const state = pool.candidates(tried)[0];
  if (!state) return { result: last, bound: null };
  tried.add(state.backend.id);
  pool.acquire(state);
  let engine: BrowserEngine | null = null;
  try {
   const created = await state.backend.create();
   engine = created;
   // Pace immediately before the request: failover retries and slow backend creation must not let
   // two requests to the same target host land closer than hostIntervalMs.
   let started = pool.now();
   const result = await pool.runPaced(options.url, () => { started = pool.now(); return created.open(options); });
   if (INFRA_FAILURE(result)) throw Object.assign(new Error(result.message ?? "backend error"), { result });
   pool.succeeded(state, pool.now() - started);
   return { result: withBackend(result, state), bound: { state, engine } };
  } catch (e) {
   const thrown = e as { result?: BrowserResult };
   // A backend that signals a policy outcome by throwing must not be retried elsewhere.
   if (thrown.result?.status === "BLOCKED" || thrown.result?.status === "NEEDS_HUMAN") {
    pool.release(state);
    await engine?.close().catch(() => {});
    return { result: withBackend(thrown.result, state), bound: null };
   }
   pool.failed(state);
   pool.release(state);
   await engine?.close().catch(() => {});
   last = thrown.result?.status === "ERROR" ? thrown.result : { status: "ERROR", message: `${state.backend.id}: ${e instanceof Error ? e.message : String(e)}` };
  }
 }
}

function withBackend<T>(r: BrowserResult<T>, s: BackendState): BrowserResult<T> {
 return r.evidence ? { ...r, evidence: { ...r.evidence, engine: `${r.evidence.engine}@${s.backend.id}` } } : r;
}

/** A BrowserEngine over many hosts. One instance is one session; use openMany for independent URLs. */
export class DispatcherEngine implements BrowserEngine {
 readonly name = "dispatcher";
 private bound: Bound | null = null;
 private readonly pool: BackendPool;
 constructor(pool: BackendPool) { this.pool = pool; }

 /** Which backend holds this session, if any. */
 get backendId(): string | null { return this.bound?.state.backend.id ?? null; }

 async open(options: OpenOptions): Promise<BrowserResult> {
  const b = this.bound;
  if (b) return withBackend(await this.pool.runPaced(options.url, () => b.engine.open(options)), b.state); // same session: same browser
  const { result, bound } = await openOnPool(this.pool, options);
  this.bound = bound;
  return result;
 }

 private session(): Bound | BrowserResult<never> {
  return this.bound ?? { status: "ERROR", message: "no open page: call open first" };
 }
 private async on<T>(f: (e: BrowserEngine) => Promise<BrowserResult<T>>): Promise<BrowserResult<T>> {
  const s = this.session();
  if (!("engine" in s)) return s;
  return withBackend(await f(s.engine), s.state);
 }

 read(o?: ReadOptions) { return this.on((e) => e.read(o)); }
 click(o: ClickOptions) { return this.on((e) => e.click(o)); }
 type(o: TypeOptions) { return this.on((e) => e.type(o)); }
 submit(o: SubmitOptions) { return this.on((e) => e.submit(o)); }
 screenshot(o?: ScreenshotOptions) { return this.on((e) => e.screenshot(o)); }
 download(o: DownloadOptions) { return this.on((e) => e.download(o)); }

 async close(): Promise<void> {
  const b = this.bound;
  this.bound = null;
  if (!b) return;
  try { await b.engine.close(); } finally { this.pool.release(b.state); }
 }
}

export interface ManyResult { url: string; backend: string | null; open: BrowserResult; read?: BrowserResult<{ text: string; title: string; url: string }> }

/**
 * Opens and reads independent URLs on all backends at once. Each URL is its own isolated session, closed
 * when done. Results come back in input order. Concurrency is bounded by the free slots on healthy
 * backends; a failure on one URL is reported in its own result and does not discard the others.
 */
export async function openMany(pool: BackendPool, urls: string[], options: { read?: ReadOptions; open?: Omit<OpenOptions, "url"> } = {}): Promise<ManyResult[]> {
 const results: ManyResult[] = new Array(urls.length);
 let next = 0;
 const workers = urls.length === 0 ? 0 : Math.max(1, Math.min(pool.freeCapacity(), urls.length));
 const worker = async () => {
  for (;;) {
   const i = next++;
   if (i >= urls.length) return;
   const engine = new DispatcherEngine(pool);
   const r: ManyResult = { url: urls[i], backend: null, open: { status: "ERROR", message: "not attempted" } };
   try {
    r.open = await engine.open({ ...options.open, url: urls[i] });
    r.backend = engine.backendId;
    if (r.open.status === "OK") {
     try { r.read = await engine.read(options.read); }
     catch (e) { r.read = { status: "ERROR", message: e instanceof Error ? e.message : String(e) }; }
    }
   } catch (e) {
    r.open = { status: "ERROR", message: e instanceof Error ? e.message : String(e) };
    r.backend = engine.backendId;
   } finally {
    try { await engine.close(); } catch {}
    results[i] = r;
   }
  }
 };
 await Promise.all(Array.from({ length: workers }, worker));
 return results;
}
