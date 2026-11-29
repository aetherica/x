import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BrowserProviderError, type BrowserProvider, type BrowserProviderId, type ProviderSession } from "../providers/contract.ts";
import { ProviderRouter } from "../routing/provider-router.ts";
import { BrowserSessionManager, type BrowserSessionRecord, type BrowserSessionStore } from "./manager.ts";
import { SqliteBrowserMinuteBudget } from "./minute-budget.ts";

class MemoryStore implements BrowserSessionStore {
  records = new Map<string, BrowserSessionRecord>();
  reservations = new Map<string, number>();
  async get(handle: string) { return this.records.get(handle); }
  async listByOwner(ownerId: string) { return [...this.records.values()].filter((r) => r.ownerId === ownerId); }
  async listAll() { return [...this.records.values()]; }
  async put(record: BrowserSessionRecord) {
    this.records.set(record.handle, record);
    const next=(this.reservations.get(record.ownerId)??0)-1;
    if(next>0)this.reservations.set(record.ownerId,next);else this.reservations.delete(record.ownerId);
  }
  async delete(handle: string) { this.records.delete(handle); }
  async reserve(ownerId: string, maximum: number) {
    const pending=this.reservations.get(ownerId) ?? 0;
    const active=[...this.records.values()].filter(r=>r.ownerId===ownerId).length;
    if(active+pending>=maximum)return false;
    this.reservations.set(ownerId,pending+1);return true;
  }
  async releaseReservation(ownerId: string) {
    const next=(this.reservations.get(ownerId)??0)-1;
    if(next>0)this.reservations.set(ownerId,next);else this.reservations.delete(ownerId);
  }
}

function makeProvider(delayMs=0): BrowserProvider {
  const sessions = new Map<string, ProviderSession>();
  let sequence=0;
  return {
    id: "steel" as BrowserProviderId,
    health: () => ({provider:"steel",configured:true,status:"configured"}),
    createSession: async () => {
      if(delayMs)await new Promise(resolve=>setTimeout(resolve,delayMs));
      const session={provider:"steel" as const,id:"remote-"+(++sequence),status:"running" as const,cdpUrl:"wss://provider.example/cdp"};
      sessions.set(session.id,session);return session;
    },
    getSession: async (id) => {
      const session=sessions.get(id);if(!session)throw new BrowserProviderError("steel","missing",404);return session;
    },
    stopSession: async (id) => {sessions.delete(id);},
  };
}

test("session handles are owner-scoped and never expose provider CDP URLs", async () => {
  const store=new MemoryStore();
  const manager=new BrowserSessionManager(new ProviderRouter([makeProvider()]),store);
  const handle=await manager.create("owner-a");
  assert.equal(handle.provider,"steel");
  assert.equal("cdpUrl" in handle,false);
  await assert.rejects(()=>manager.resolve("owner-b",handle.sessionId),/not found/);
  const resolved=await manager.resolve("owner-a",handle.sessionId);
  assert.equal(resolved.cdpUrl,"wss://provider.example/cdp");
  await manager.close("owner-a",handle.sessionId);
  assert.equal(store.records.size,0);
});

test("session creation is denied at per-owner concurrency limit", async () => {
  const store=new MemoryStore();
  const manager=new BrowserSessionManager(new ProviderRouter([makeProvider()]),store,1);
  await manager.create("owner-a");
  await assert.rejects(()=>manager.create("owner-a"),(error:unknown)=>{
    assert.ok(error instanceof BrowserProviderError);
    assert.equal(error.statusCode,429);return true;
  });
  assert.equal(store.records.size,1);
});

test("concurrent creates cannot race past the per-owner limit", async () => {
  const store=new MemoryStore();
  const manager=new BrowserSessionManager(new ProviderRouter([makeProvider(15)]),store,1);
  const results=await Promise.allSettled([manager.create("owner-a"),manager.create("owner-a")]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.filter(r=>r.status==="rejected").length,1);
  assert.equal(store.records.size,1);
  assert.equal(store.reservations.size,0);
});

test("ownership storage failure triggers provider session cleanup and releases reservation", async () => {
  let stopped=false,released=false;
  const provider:BrowserProvider={...makeProvider(),stopSession:async()=>{stopped=true;}};
  const store:BrowserSessionStore={
    get:async()=>undefined,listByOwner:async()=>[],listAll:async()=>[],put:async()=>{throw new Error("storage down");},delete:async()=>{},
    reserve:async()=>true,releaseReservation:async()=>{released=true;}
  };
  const manager=new BrowserSessionManager(new ProviderRouter([provider]),store);
  await assert.rejects(()=>manager.create("owner-a"),/persist session ownership/);
  assert.equal(stopped,true);
  assert.equal(released,true);
});

test("an expired session is stopped at the provider, removed and refused", async () => {
  const store=new MemoryStore();
  let stopped=0;
  const provider:BrowserProvider={...makeProvider(),stopSession:async()=>{stopped++;}};
  let clock=Date.parse("2026-11-28T00:00:00.000Z");
  const manager=new BrowserSessionManager(new ProviderRouter([provider]),store,3,{ttlMs:60_000,now:()=>clock});
  const made=await manager.create("owner-a");
  assert.equal(store.records.size,1);
  clock+=60_001;
  await assert.rejects(()=>manager.resolve("owner-a",made.sessionId),(error:unknown)=>{
    assert.ok(error instanceof BrowserProviderError);
    assert.equal(error.statusCode,410);return true;
  });
  assert.equal(stopped,1);
  assert.equal(store.records.size,0);
});

test("reconciliation reaps expired and orphaned sessions and keeps unreconcilable ones fail-closed", async () => {
  const store=new MemoryStore();
  const remoteStatus=new Map<string,"running"|"stopped"|"unknown">();
  let unreachable=false,stopped=0;
  const provider:BrowserProvider={
    id:"steel" as BrowserProviderId,
    health:()=>({provider:"steel",configured:true,status:"configured"}),
    createSession:async()=>{const s={provider:"steel" as const,id:"remote-"+(remoteStatus.size+1),status:"running" as const,cdpUrl:"wss://provider.example/cdp"};remoteStatus.set(s.id,"running");return s;},
    getSession:async(id)=>{if(unreachable)throw new BrowserProviderError("steel","provider unavailable",503);const status=remoteStatus.get(id);if(!status)throw new BrowserProviderError("steel","missing",404);return{provider:"steel" as const,id,status,cdpUrl:"wss://provider.example/cdp"};},
    stopSession:async(id)=>{stopped++;remoteStatus.delete(id);},
  };
  let clock=Date.parse("2026-11-28T00:00:00.000Z");
  const manager=new BrowserSessionManager(new ProviderRouter([provider]),store,10,{ttlMs:60_000,now:()=>clock});
  const expired=await manager.create("owner-a");
  const orphan=await manager.create("owner-b");
  const unknown=await manager.create("owner-c");
  // The provider lost the orphan, reports an unknown state for another session, and one record is due.
  remoteStatus.delete("remote-2");
  remoteStatus.set("remote-3","unknown");
  store.records.get(expired.sessionId)!.expiresAt=new Date(clock-1).toISOString();
  clock+=30_000;
  const summary=await manager.reconcile();
  assert.deepEqual(summary,{checked:3,expired:1,orphaned:1,unreconciled:1});
  assert.equal(store.records.size,1);
  assert.equal(store.records.has(expired.sessionId),false);
  assert.equal(store.records.has(orphan.sessionId),false);
  assert.equal(stopped,1); // only the expired session's provider session was stopped

  // A provider outage leaves the record but resolve() refuses it: never a guessed healthy session.
  unreachable=true;
  const duringOutage=await manager.reconcile();
  assert.equal(duringOutage.unreconciled,1);
  await assert.rejects(()=>manager.resolve("owner-c",unknown.sessionId),(error:unknown)=>{
    assert.ok(error instanceof BrowserProviderError);
    assert.equal(error.statusCode,503);return true;
  });
});

test("session creation reserves the daily budget and close charges the elapsed minutes", async () => {
  const dir=await mkdtemp(join(tmpdir(),"aetherica-manager-budget-"));
  let now=Date.parse("2026-11-29T12:00:00.000Z");
  const budget=new SqliteBrowserMinuteBudget(join(dir,"budget.sqlite"),{now:()=>now});
  try {
    const store=new MemoryStore();
    const manager=new BrowserSessionManager(new ProviderRouter([makeProvider()]),store,3,{
      ttlMs:15*60_000,now:()=>now,budget,dailyBudgetMinutes:10,budgetReservationMinutes:10,
    });
    const session=await manager.create("owner-a");
    assert.ok(store.records.get(session.sessionId)?.budgetReservationId);
    assert.equal((await budget.snapshot("owner-a",10)).reservedMinutes,10);
    await assert.rejects(()=>manager.create("owner-a"),/Daily browser-minute budget exhausted/);
    now+=2*60_000;
    await manager.close("owner-a",session.sessionId);
    assert.deepEqual(await budget.snapshot("owner-a",10),{utcDay:"2026-11-29",usedMinutes:2,reservedMinutes:0,remainingMinutes:8});

    // A partly used day still admits a session, holding only the remaining minutes.
    const second=await manager.create("owner-a");
    assert.equal((await budget.snapshot("owner-a",10)).reservedMinutes,8);
    now+=60_000;
    await manager.close("owner-a",second.sessionId);
    assert.deepEqual(await budget.snapshot("owner-a",10),{utcDay:"2026-11-29",usedMinutes:3,reservedMinutes:0,remainingMinutes:7});
  } finally {
    budget.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test("restart recovery uses the durable record and does not create a provider session", async () => {
  const store=new MemoryStore();
  let created=0;
  const provider:BrowserProvider={...makeProvider(),createSession:async()=>{created++;return{provider:"steel" as const,id:"remote",status:"running" as const,cdpUrl:"wss://provider.example/cdp"};}};
  const manager=new BrowserSessionManager(new ProviderRouter([provider]),store);
  const made=await manager.create("owner-a");
  assert.equal(created,1);
  store.records.set(made.sessionId,{...store.records.get(made.sessionId)!,expiresAt:"not-a-date"});
  const recovered=await manager.reconcile();
  assert.deepEqual(recovered,{checked:1,expired:1,orphaned:0,unreconciled:0});
  assert.equal(created,1);
  assert.equal(store.records.size,0);
});
