import test from "node:test";
import assert from "node:assert/strict";
import { BackendPool, DispatcherEngine, openMany, type Backend, type HostKind } from "./dispatcher.ts";
import type { BrowserEngine, BrowserResult, BrowserStatus } from "./types.ts";

type Script = (url: string) => BrowserStatus | Error;

function fakeBackend(id: string, host: HostKind, max: number, script: Script, log: string[] = []): Backend & { created: number; closed: number } {
 const b = {
  id, host, maxConcurrent: max, created: 0, closed: 0,
  async create(): Promise<BrowserEngine> {
   b.created++;
   let current = "";
   const ok = (data?: unknown): BrowserResult<any> => ({ status: "OK", data });
   return {
    name: "fake",
    async open({ url }) {
     log.push(`${id}:open:${url}`);
     const r = script(url);
     if (r instanceof Error) throw r;
     current = url;
     return { status: r, message: r === "OK" ? undefined : `${id} said ${r}`, evidence: { requested_url: url, final_url: url, redirects: [], fetched_at: "t", status: null, content_type: null, sha256: null, title: null, layer: "DL01", via_tor: false, engine: "fake" } };
    },
    async read() { log.push(`${id}:read:${current}`); return ok({ text: `text of ${current}`, title: "", url: current }); },
    async click() { log.push(`${id}:click`); return ok(); },
    async type() { return ok(); },
    async submit() { return ok(); },
    async screenshot() { return ok({ path: "x" }); },
    async download() { return ok({ path: "x", size: 0, content_type: "text/plain" }); },
    async close() { b.closed++; },
   };
  },
 };
 return b;
}

const clock = () => {
 let t = 1_000_000;
 const slept: number[] = [];
 return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, advance: (ms: number) => { t += ms; }, slept };
};

test("a session stays on the backend that opened it", async () => {
 const log: string[] = [];
 const a = fakeBackend("cf", "cloudflare", 2, () => "OK", log);
 const b = fakeBackend("render", "render", 2, () => "OK", log);
 const c = clock();
 const pool = new BackendPool([a, b], { now: c.now, sleep: c.sleep });
 const s = new DispatcherEngine(pool);
 const opened = await s.open({ url: "https://example.com/a" });
 assert.equal(opened.status, "OK");
 const home = s.backendId;
 assert.ok(opened.evidence?.engine.endsWith(`@${home}`));
 await s.click({ selector: "a" });
 await s.read();
 assert.deepEqual(log.map((l) => l.split(":")[0]), [home, home, home]);
 await s.close();
 assert.equal(a.closed + b.closed, 1);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("infrastructure failure moves to the next backend and cools the failed one down", async () => {
 const a = fakeBackend("cf", "cloudflare", 1, () => new Error("rendering quota exceeded"));
 const b = fakeBackend("vercel", "vercel", 1, () => "OK");
 const c = clock();
 const pool = new BackendPool([a, b], { now: c.now, sleep: c.sleep, cooldownMs: 1000, hostIntervalMs: 0 });
 const s = new DispatcherEngine(pool);
 assert.equal((await s.open({ url: "https://example.com/" })).status, "OK");
 assert.equal(s.backendId, "vercel");
 assert.equal(a.closed, 1, "the failed engine is closed");
 const cf = pool.snapshot().find((x) => x.id === "cf")!;
 assert.equal(cf.cooling, true);
 assert.equal(cf.active, 0);
 c.advance(1001);
 assert.equal(pool.snapshot().find((x) => x.id === "cf")!.cooling, false);
 await s.close();
});

test("an ERROR result (not only a throw) also fails over", async () => {
 const a = fakeBackend("render", "render", 1, () => "ERROR");
 const b = fakeBackend("cf", "cloudflare", 1, () => "OK");
 const pool = new BackendPool([a, b], { cooldownMs: 1000, hostIntervalMs: 0 });
 const s = new DispatcherEngine(pool);
 assert.equal((await s.open({ url: "https://example.com/" })).status, "OK");
 assert.equal(s.backendId, "cf");
 assert.equal(a.closed, 1, "the failed engine is closed");
 await s.close();
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("BLOCKED and NEEDS_HUMAN are never retried on another host", async () => {
 for (const outcome of ["BLOCKED", "NEEDS_HUMAN"] as const) {
  const log: string[] = [];
  const a = fakeBackend("a", "cloudflare", 1, () => outcome, log);
  const b = fakeBackend("b", "render", 1, () => "OK", log);
  const pool = new BackendPool([a, b], { hostIntervalMs: 0 });
  const s = new DispatcherEngine(pool);
  const r = await s.open({ url: "https://example.com/login" });
  assert.equal(r.status, outcome);
  assert.equal(log.length, 1, `${outcome}: exactly one backend was asked`);
  assert.equal(pool.snapshot().every((x) => x.failures === 0), true, "a policy outcome is not a backend failure");
  await s.close();
 }
});

test("a policy outcome thrown by a backend is not retried on another host", async () => {
 const log: string[] = [];
 const a: Backend = {
  id: "a", host: "cloudflare", maxConcurrent: 1,
  async create() {
   const inner = await fakeBackend("a", "cloudflare", 1, () => "OK").create();
   return { ...inner, async open() { throw Object.assign(new Error("robots"), { result: { status: "BLOCKED", message: "robots.txt disallows this path." } }); } };
  },
 };
 const b = fakeBackend("b", "render", 1, () => "OK", log);
 const pool = new BackendPool([a, b], { hostIntervalMs: 0 });
 const s = new DispatcherEngine(pool);
 const r = await s.open({ url: "https://example.com/private" });
 assert.equal(r.status, "BLOCKED");
 assert.match(r.message ?? "", /robots/);
 assert.equal(log.length, 0, "the other backend was not asked");
 assert.equal(s.backendId, null);
 assert.equal(pool.snapshot().every((x) => x.failures === 0), true, "a policy outcome is not a backend failure");
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("all backends failing returns the last error, and nothing stays acquired", async () => {
 const a = fakeBackend("a", "cloudflare", 1, () => new Error("down"));
 const b = fakeBackend("b", "render", 1, () => new Error("down too"));
 const pool = new BackendPool([a, b], { hostIntervalMs: 0 });
 const s = new DispatcherEngine(pool);
 const r = await s.open({ url: "https://example.com/" });
 assert.equal(r.status, "ERROR");
 assert.match(r.message ?? "", /b: down too/);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
 assert.equal((await s.read()).status, "ERROR");
});

test("openMany spreads URLs over every backend, in parallel, within each backend's limit", async () => {
 let running = 0;
 let peak = 0;
 const perBackendPeak = new Map<string, number>();
 const active = new Map<string, number>();
 const mk = (id: string, host: HostKind, max: number): Backend => {
  const inner = fakeBackend(id, host, max, () => "OK");
  return {
   id, host, maxConcurrent: max,
   async create() {
    const e = await inner.create();
    return { ...e, async open(o) {
     running++; peak = Math.max(peak, running);
     active.set(id, (active.get(id) ?? 0) + 1);
     perBackendPeak.set(id, Math.max(perBackendPeak.get(id) ?? 0, active.get(id)!));
     await new Promise((r) => setTimeout(r, 5));
     running--; active.set(id, active.get(id)! - 1);
     return e.open(o);
    } };
   },
  };
 };
 const pool = new BackendPool([mk("cf", "cloudflare", 2), mk("render", "render", 1), mk("vercel", "vercel", 1)], { hostIntervalMs: 0 });
 const urls = Array.from({ length: 12 }, (_, i) => `https://site${i}.example/`);
 const results = await openMany(pool, urls);
 assert.deepEqual(results.map((r) => r.url), urls, "input order kept");
 assert.equal(results.every((r) => r.open.status === "OK" && r.read?.data?.text === `text of ${r.url}`), true);
 assert.equal(new Set(results.map((r) => r.backend)).size, 3, "every host took work");
 assert.ok(peak > 1, "ran in parallel");
 assert.ok(peak <= 4, "never above total capacity");
 for (const [id, max] of [["cf", 2], ["render", 1], ["vercel", 1]] as const) assert.ok((perBackendPeak.get(id) ?? 0) <= max, `${id} within its limit`);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("pacing per target host is shared across backends", async () => {
 const slept: number[] = [];
 const t = 1_000_000; // a frozen clock: all opens start at once, as they do in parallel
 const pool = new BackendPool([fakeBackend("a", "cloudflare", 5, () => "OK"), fakeBackend("b", "render", 5, () => "OK")], { now: () => t, sleep: async (ms) => { slept.push(ms); }, hostIntervalMs: 1000 });
 await openMany(pool, ["https://same.example/1", "https://same.example/2", "https://same.example/3", "https://other.example/1"]);
 // three opens of one host need two one-second waits however many backends there are; the other host waits for nothing
 assert.equal(slept.length, 2);
 assert.equal(slept.reduce((a, b) => a + b, 0), 2000);
});

test("pacing is measured from the actual request, not from the call", async () => {
 const c = clock();
 const times: number[] = [];
 const mk = (id: string, createDelay: number): Backend => ({
  id, host: "cloudflare", maxConcurrent: 1,
  async create() {
   c.advance(createDelay);
   const inner = await fakeBackend(id, "cloudflare", 1, () => "OK").create();
   return { ...inner, async open(o) { times.push(c.now()); return inner.open(o); } };
  },
 });
 const pool = new BackendPool([mk("slow", 900), mk("fast", 0)], { now: c.now, sleep: c.sleep, hostIntervalMs: 1000 });
 const a = new DispatcherEngine(pool), b = new DispatcherEngine(pool);
 await Promise.all([a.open({ url: "https://same.example/1" }), b.open({ url: "https://same.example/2" })]);
 assert.equal(times.length, 2);
 assert.ok(Math.abs(times[1]! - times[0]!) >= 1000, `opens at ${times[0]} and ${times[1]} are too close`);
 await Promise.all([a.close(), b.close()]);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("failover waits for the target host's turn", async () => {
 const c = clock();
 const times: number[] = [];
 const mk = (id: string, fail: boolean): Backend => ({
  id, host: "cloudflare", maxConcurrent: 1,
  async create() {
   const inner = await fakeBackend(id, "cloudflare", 1, () => (fail ? new Error("down") : "OK")).create();
   return { ...inner, async open(o) { times.push(c.now()); return inner.open(o); } };
  },
 });
 const pool = new BackendPool([mk("a", true), mk("b", false)], { now: c.now, sleep: c.sleep, hostIntervalMs: 1000 });
 const s = new DispatcherEngine(pool);
 assert.equal((await s.open({ url: "https://same.example/" })).status, "OK");
 assert.equal(times.length, 2);
 assert.ok(times[1]! - times[0]! >= 1000, `attempts at ${times[0]} and ${times[1]} are too close`);
 await s.close();
});

test("one target host is paced the same with and without a trailing dot", async () => {
 const slept: number[] = [];
 const pool = new BackendPool([fakeBackend("a", "local", 1, () => "OK")], { now: () => 1_000_000, sleep: async (ms) => { slept.push(ms); }, hostIntervalMs: 1000 });
 await pool.runPaced("https://example.com/a", async () => undefined);
 await pool.runPaced("https://example.com./b", async () => undefined);
 assert.deepEqual(slept, [1000]);
});

test("openMany sizes workers from free slots, not raw backend capacity", async () => {
 const a = fakeBackend("a", "cloudflare", 1, () => "OK");
 const b = fakeBackend("b", "render", 1, () => "OK");
 const pool = new BackendPool([a, b], { hostIntervalMs: 0 });
 const held = new DispatcherEngine(pool);
 assert.equal((await held.open({ url: "https://held.example/" })).status, "OK");
 const results = await openMany(pool, ["https://one.example/", "https://two.example/"]);
 assert.equal(results.length, 2);
 assert.equal(results.every((r) => r.open.status === "OK"), true);
 assert.equal(results.every((r) => r.backend !== null), true);
 assert.equal(pool.snapshot().filter((x) => x.active === 1).length, 1, "the held session is still counted");
 await held.close();
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("openMany ignores cooling backends when sizing workers", async () => {
 const a = fakeBackend("a", "cloudflare", 1, () => "OK");
 const b = fakeBackend("b", "render", 1, () => "OK");
 const c = clock();
 const pool = new BackendPool([a, b], { now: c.now, sleep: c.sleep, hostIntervalMs: 0, cooldownMs: 1000 });
 pool.failed(pool.candidates().find((x) => x.backend.id === "a")!);
 const results = await openMany(pool, ["https://one.example/", "https://two.example/"]);
 assert.equal(results.every((r) => r.open.status === "OK"), true);
 assert.equal(results.every((r) => r.backend === "b"), true);
 assert.equal(a.created, 0);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("openMany closes a backend after a policy refusal", async () => {
 const a = fakeBackend("a", "cloudflare", 1, () => "BLOCKED");
 const pool = new BackendPool([a], { hostIntervalMs: 0 });
 const results = await openMany(pool, ["https://example.com/blocked"]);
 assert.equal(results[0]!.open.status, "BLOCKED");
 assert.equal(results[0]!.backend, "a");
 assert.equal(a.created, 1);
 assert.equal(a.closed, 1);
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("one read failure does not discard the other openMany results", async () => {
 let reads = 0;
 const base = fakeBackend("a", "local", 1, () => "OK");
 const flaky: Backend = {
  id: "a", host: "local", maxConcurrent: 1,
  async create() {
   const inner = await base.create();
   return { ...inner, async read(o) { if (reads++ === 0) throw new Error("read exploded"); return inner.read(o); } };
  },
 };
 const pool = new BackendPool([flaky], { hostIntervalMs: 0 });
 const results = await openMany(pool, ["https://one.example/", "https://two.example/"]);
 assert.equal(results.length, 2);
 assert.equal(results[0]!.open.status, "OK");
 assert.equal(results[0]!.read?.status, "ERROR");
 assert.match(results[0]!.read?.message ?? "", /read exploded/);
 assert.equal(results[1]!.open.status, "OK");
 assert.equal(results[1]!.read?.status, "OK");
 assert.equal(results[1]!.read?.data?.text, "text of https://two.example/");
 assert.equal(pool.snapshot().every((x) => x.active === 0), true);
});

test("configuration is checked", () => {
 assert.throws(() => new BackendPool([]), /at least one/);
 const a = fakeBackend("a", "local", 1, () => "OK");
 assert.throws(() => new BackendPool([a, a]), /unique/);
 assert.throws(() => new BackendPool([fakeBackend("z", "local", 0, () => "OK")]), /maxConcurrent/);
});
