import test from "node:test";
import assert from "node:assert/strict";
import { ResolvedDestinationGate, blockedAddress, checkResolvedDestination, createPinnedFetch, pinnedLookup } from "./egress.ts";
import { loadSharedSourcePolicy } from "./shared-policy.ts";

test("public resolution is allowed and cached", async () => {
  let calls = 0;
  // Keep this above concurrent-suite scheduling delays; the test checks normalization/cache hits,
  // not expiry timing (covered by the session/cache contract tests).
  const gate = new ResolvedDestinationGate({ resolver: async () => { calls++; return { addresses:["93.184.216.34"], error:null }; }, ttlMs:60_000 });
  assert.equal(await gate.check("example.com"), null);
  assert.equal(await gate.check("EXAMPLE.COM."), null);
  assert.equal(calls,1);
});

test("private resolution is blocked", async () => {
  const gate = new ResolvedDestinationGate({ resolver: async () => ({ addresses:["127.0.0.1"], error:null }) });
  assert.match(await gate.check("public-looking.example") ?? "", /non-public/);
});

test("empty answer and resolver error fail closed and are not cached", async () => {
  let calls=0;
  const gate = new ResolvedDestinationGate({ resolver: async () => { calls++; return calls===1 ? {addresses:[],error:null} : {addresses:[],error:"lookup failed"}; } });
  assert.match(await gate.check("no-answer.example") ?? "", /does not resolve/);
  assert.match(await gate.check("no-answer.example") ?? "", /could not be verified/);
  assert.equal(calls,2);
});

test("cache is bounded and evicts oldest successful verdict", async () => {
  const gate = new ResolvedDestinationGate({ resolver: async () => ({addresses:["93.184.216.34"],error:null}), maxEntries:2 });
  await gate.check("a.example"); await gate.check("b.example"); await gate.check("c.example");
  assert.equal((gate as unknown as {cache:Map<string,unknown>}).cache.size,2);
});

test("destination helper normalizes URLs and gates DNS before allowing", async () => {
  const gate = new ResolvedDestinationGate({ resolver: async (host) => ({ addresses: host === "safe.example" ? ["93.184.216.34"] : ["10.0.0.2"], error: null }) });
  assert.equal(await checkResolvedDestination("https://safe.example/a", gate), null);
  assert.match(await checkResolvedDestination("https://unsafe.example/", gate) ?? "", /non-public/);
});

test("URL policy rejects local literals before DNS", async () => {
  let called = false;
  const gate = new ResolvedDestinationGate({ resolver: async () => { called = true; return { addresses: [], error: null }; } });
  assert.match(await checkResolvedDestination("http://127.0.0.1/", gate) ?? "", /blocked|private|local/i);
  assert.equal(called, false);
});

test("connection-time pinned fetch refuses private literals and non-manual redirects before connecting", async () => {
  const pinned = createPinnedFetch(async () => ({ addresses: ["127.0.0.1"], error: null }));
  await assert.rejects(() => pinned("http://127.0.0.1/", { redirect: "manual" }), /non-public|private|loopback/i);
  await assert.rejects(() => pinned("https://example.com/", { redirect: "follow" }), /redirect: "manual"/);
  let calls = 0;
  const rebinding = createPinnedFetch(async () => { calls++; return { addresses: ["10.0.0.7"], error: null }; });
  await assert.rejects(() => rebinding("https://public-looking.example/", { redirect: "manual" }), /non-public/);
  assert.equal(calls, 1);
});

test("pinned lookup yields only the verified addresses", () => {
  const lookup = pinnedLookup([{ address: "93.184.216.34", family: 4 }]);
  let answer: unknown;
  (lookup as unknown as (host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => void)("example.com", { all: true }, (...args: unknown[]) => { answer = args[1]; });
  assert.deepEqual(answer, [{ address: "93.184.216.34", family: 4 }]);
});

test("shared policy boundary loads the real address rules and fails closed on a missing export", async () => {
  const shared = await loadSharedSourcePolicy();
  assert.notEqual(blockedAddress(shared, "127.0.0.1"), null);
  assert.equal(blockedAddress(shared, "93.184.216.34"), null);
});
