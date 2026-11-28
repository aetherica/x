import test from "node:test";
import assert from "node:assert/strict";
import { ResolvedDestinationGate } from "./egress.ts";

test("public resolution is allowed and cached", async () => {
  let calls = 0;
  const gate = new ResolvedDestinationGate({ resolver: async () => { calls++; return { addresses:["93.184.216.34"], error:null }; }, ttlMs:1000 });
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
