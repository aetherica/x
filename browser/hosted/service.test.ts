import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHostedBrowserService } from "./service.ts";
import { SqliteBrowserSessionStore } from "../sessions/sqlite-store.ts";

const EGRESS={AETHERICA_BROWSER_PROVIDER_EGRESS:"restricted-public-only",
  AETHERICA_BROWSER_PROVIDER_ORDER:"hyperbrowser",
  HYPERBROWSER_PROXY_SERVER:"https://egress.example:8443"};

test("hosted service composes registry and durable store without starting provider sessions",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-browser-"));
  const service=await createHostedBrowserService({dataDir:dir,env:EGRESS});
  try {
    assert.equal(service.registry.list().length,11);
    assert.deepEqual(service.providers.health().map(x=>x.status),["missing_credentials"]);
    assert.deepEqual(await service.store.listByOwner("owner-a"),[]);
  } finally {
    service.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test("hosted service composes the local Firefox/Tor provider without external browser fallbacks",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-gecko-"));
  const service=await createHostedBrowserService({dataDir:dir,env:{
    AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver",
    TOR_SOCKS_URL:"socks5h://127.0.0.1:9050",
    AETHERICA_GECKODRIVER_URL:"http://127.0.0.1:4444"
  }});
  try {
    assert.deepEqual(service.providers.health().map(x=>x.provider),["geckodriver"]);
    assert.deepEqual(service.providers.health().map(x=>x.status),["configured"]);
    assert.equal(service.registry.list().length,11);
  } finally { service.close(); await rm(dir,{recursive:true,force:true}); }
});

test("hosted service refuses a local Firefox provider without an explicit Tor or managed-proxy boundary",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-gecko-gate-"));
  try {
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver"}}),/AETHERICA_BROWSER_EGRESS_MODE/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver",AETHERICA_BROWSER_EGRESS_MODE:"tor"}}),/TOR_SOCKS_URL/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver",AETHERICA_BROWSER_EGRESS_MODE:"unknown"}}),/AETHERICA_BROWSER_EGRESS_MODE/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver,hyperbrowser",TOR_SOCKS_URL:"socks5h://127.0.0.1:9050"}}),/only Browser MCP provider/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("hosted service starts the enforceable loopback egress proxy for local Firefox clearnet mode",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-gecko-proxy-"));
  const service=await createHostedBrowserService({dataDir:dir,env:{
    AETHERICA_BROWSER_PROVIDER_ORDER:"geckodriver",
    AETHERICA_BROWSER_EGRESS_MODE:"managed-proxy",
    AETHERICA_GECKODRIVER_URL:"http://127.0.0.1:4444"
  }});
  try {
    assert.match(service.egressProxyUrl??"",/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(service.providers.health().map(x=>x.provider),["geckodriver"]);
    assert.deepEqual(service.providers.health().map(x=>x.status),["configured"]);
    assert.equal(service.registry.list().length,11);
  } finally {
    service.close();
    await new Promise(resolve=>setTimeout(resolve,50));
    await rm(dir,{recursive:true,force:true});
  }
});

test("hosted service rejects invalid provider order and concurrency limits",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-browser-config-"));
  try {
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,AETHERICA_BROWSER_PROVIDER_ORDER:"steel,unknown"}}),/AETHERICA_BROWSER_PROVIDER_ORDER/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER:"0"}}),/AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("hosted service fails closed without the provider egress attestation or with multiple replicas",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-browser-gate-"));
  try {
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{}}),/AETHERICA_BROWSER_PROVIDER_EGRESS/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{AETHERICA_BROWSER_PROVIDER_EGRESS:"unverified"}}),/AETHERICA_BROWSER_PROVIDER_EGRESS/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:EGRESS,replicas:2}),/exactly one process\/replica/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,AETHERICA_BROWSER_SESSION_TTL_SECONDS:"1"}}),/AETHERICA_BROWSER_SESSION_TTL_SECONDS/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,AETHERICA_BROWSER_ACTION_TIMEOUT_MS:"999999"}}),/AETHERICA_BROWSER_ACTION_TIMEOUT_MS/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,HYPERBROWSER_PROXY_SERVER:""}}),/HYPERBROWSER_PROXY_SERVER is required/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,HYPERBROWSER_PROXY_SERVER:"ftp://proxy.example"}}),/must use http, https or socks5/);
    await assert.rejects(()=>createHostedBrowserService({dataDir:dir,env:{...EGRESS,AETHERICA_BROWSER_PROVIDER_ORDER:"steel,hyperbrowser"}}),/Steel and Browserbase sessions have no provider-side egress control/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("hosted service recovers a durable expired session at startup without creating a provider session",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-hosted-browser-recovery-"));
  try {
    const store=new SqliteBrowserSessionStore(join(dir,"browser-sessions.sqlite"));
    assert.equal(await store.reserve("owner-a",1),true);
    await store.put({handle:"00000000-0000-4000-8000-000000000009",ownerId:"owner-a",provider:"steel",providerSessionId:"remote-expired",createdAt:"2026-11-27T00:00:00.000Z",expiresAt:"2026-11-27T00:15:00.000Z"});
    store.close();
    const service=await createHostedBrowserService({dataDir:dir,env:EGRESS});
    try {
      assert.deepEqual(await service.store.listAll(),[]);
      assert.deepEqual(await service.reconcile(),{checked:0,expired:0,orphaned:0,unreconciled:0});
    } finally {
      service.close();
      service.close(); // idempotent: shutdown must not throw
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});
