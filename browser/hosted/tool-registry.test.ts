import test from "node:test";
import assert from "node:assert/strict";
import { BROWSER_TOOLS, BrowserScopeError, BrowserToolRegistry } from "./tool-registry.ts";
import { BrowserSessionManager } from "../sessions/manager.ts";
import { SqliteBrowserSessionStore } from "../sessions/sqlite-store.ts";
import { ProviderRouter } from "../routing/provider-router.ts";
import { BrowserRuntime } from "../providers/runtime.ts";

test("hosted registry advertises the complete browser action surface with safety annotations",()=>{
  const names=BROWSER_TOOLS.map(t=>t.name);
  for(const name of [
    "aetherica_browser_open","aetherica_browser_create_session","aetherica_browser_navigate","aetherica_browser_read",
    "aetherica_browser_scrape","aetherica_browser_write","aetherica_browser_click",
    "aetherica_browser_submit","aetherica_browser_screenshot","aetherica_browser_fetch",
    "aetherica_browser_close_session"
  ]) assert.ok(names.includes(name),name);
  assert.equal(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_submit")?.annotations.destructiveHint,true);
  assert.equal(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_close_session")?.annotations.destructiveHint,true);
  for(const tool of BROWSER_TOOLS){
    assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:[
      "browser:access",
      ["aetherica_browser_write","aetherica_browser_click"].includes(tool.name)?"browser:write":
      tool.name==="aetherica_browser_submit"?"browser:submit":"browser:read"
    ]}],tool.name);
  }
});

test("registry refuses calls without authenticated owner context",async()=>{
  const registry=new BrowserToolRegistry({} as any);
  await assert.rejects(()=>registry.call({ownerId:""},"aetherica_browser_create_session"),/Verified OAuth owner identity/);
});

import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("registry embeds screenshot and fetch artifacts without exposing local paths",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aetherica-artifact-test-"));
  const screenshotPath=join(dir,"shot.png"),fetchPath=join(dir,"file.txt");
  await writeFile(screenshotPath,Buffer.from("png-data"));
  await writeFile(fetchPath,Buffer.from("hello"));
  const runtime={
    screenshot:async()=>({status:"OK",data:{path:screenshotPath}}),
    fetch:async()=>({status:"OK",data:{path:fetchPath,size:5,content_type:"text/plain"}})
  };
  const registry=new BrowserToolRegistry(runtime as any);
  try {
    const shot=await registry.call({ownerId:"owner",scopes:["browser:access","browser:read"]},"aetherica_browser_screenshot",{session_id:"00000000-0000-4000-8000-000000000000"}) as any;
    assert.equal(shot.content[0].type,"image");
    assert.equal(shot.content[0].mimeType,"image/png");
    assert.equal(shot.content[0].data,Buffer.from("png-data").toString("base64"));
    assert.equal(JSON.stringify(shot).includes(screenshotPath),false);
    const fetched=await registry.call({ownerId:"owner",scopes:["browser:access","browser:read"]},"aetherica_browser_fetch",{session_id:"00000000-0000-4000-8000-000000000000",url:"https://example.com/file.txt"}) as any;
    assert.equal(fetched.content[0].type,"resource");
    assert.equal(fetched.content[0].resource.blob,Buffer.from("hello").toString("base64"));
    assert.equal(JSON.stringify(fetched).includes(fetchPath),false);
    await assert.rejects(()=>readFile(screenshotPath));
    await assert.rejects(()=>readFile(fetchPath));
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("browser tools require their operation scope before any browser work",async()=>{
  let called=0;
  const runtime={read:async()=>{called++;return{status:"OK",data:{text:"",title:"",url:""}};},write:async()=>{called++;return{status:"OK"};},submit:async()=>{called++;return{status:"OK"};}};
  const registry=new BrowserToolRegistry(runtime as any);
  for(const [tool,scopes,scope] of [
    ["aetherica_browser_read",["browser:access"],"browser:read"],
    ["aetherica_browser_write",["browser:access","browser:read"],"browser:write"],
    ["aetherica_browser_submit",["browser:access","browser:write"],"browser:submit"],
  ] as const){
    await assert.rejects(()=>registry.call({ownerId:"owner",scopes:[...scopes]},tool,{session_id:"00000000-0000-4000-8000-000000000000",selector:"input",text:"x",confirm:true}),(error:unknown)=>{
      assert.ok(error instanceof BrowserScopeError);
      assert.equal(error.tool,tool);
      assert.equal(error.scope,scope);
      return true;
    });
  }
  assert.equal(called,0);
  await registry.call({ownerId:"owner",scopes:["browser:access","browser:read"]},"aetherica_browser_read",{session_id:"00000000-0000-4000-8000-000000000000"});
  assert.equal(called,1);
  await assert.rejects(()=>registry.call({ownerId:"owner",scopes:["browser:access","browser:read"]},"not_a_tool",{}),/Unknown browser tool/);
});

test("open creates a session, navigates, and returns a screenshot image plus the session handle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-open-test-"));
  const shotPath = join(dir, "shot.png");
  await writeFile(shotPath, Buffer.from("png-data"));
  let closed = 0;
  const runtime = {
    create: async () => ({ sessionId: "11111111-1111-4111-8111-111111111111", provider: "hyperbrowser", status: "running", createdAt: new Date().toISOString() }),
    navigate: async (_owner: string, _session: string, options: { url: string }) => ({ status: "OK", data: { url: options.url, title: "Example" } }),
    screenshot: async () => ({ status: "OK", data: { path: shotPath } }),
    close: async () => { closed++; },
  };
  const registry = new BrowserToolRegistry(runtime as any);
  try {
    const result = await registry.call({ ownerId: "owner", scopes: ["browser:access", "browser:read"] }, "aetherica_browser_open", { url: "https://example.com" }) as any;
    assert.equal(result.content[0].type, "text");
    const summary = JSON.parse(result.content[0].text);
    assert.equal(summary.session_id, "11111111-1111-4111-8111-111111111111");
    assert.equal(summary.url, "https://example.com");
    assert.equal(result.content[1].type, "image");
    assert.equal(result.content[1].mimeType, "image/png");
    assert.equal(result.content[1].data, Buffer.from("png-data").toString("base64"));
    assert.equal(JSON.stringify(result).includes(shotPath), false);
    await assert.rejects(() => readFile(shotPath));
    assert.equal(closed, 0);
    const noShot = await registry.call({ ownerId: "owner", scopes: ["browser:access", "browser:read"] }, "aetherica_browser_open", { url: "https://example.com", screenshot: false }) as any;
    assert.equal(noShot.content.length, 1);
    assert.equal(closed, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("open closes the session when navigation is blocked and never takes a screenshot", async () => {
  let closed = 0;
  const runtime = {
    create: async () => ({ sessionId: "22222222-2222-4222-8222-222222222222" }),
    navigate: async () => ({ status: "BLOCKED", message: "URL is not allowed." }),
    screenshot: async () => { throw new Error("must not screenshot"); },
    close: async () => { closed++; },
  };
  const registry = new BrowserToolRegistry(runtime as any);
  const result = await registry.call({ ownerId: "owner", scopes: ["browser:access", "browser:read"] }, "aetherica_browser_open", { url: "http://127.0.0.1/" }) as any;
  assert.equal(result.status, "BLOCKED");
  assert.equal(closed, 1);
});

test("cross-owner browser session access is denied before any engine action", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-cross-owner-"));
  const store = new SqliteBrowserSessionStore(join(dir, "sessions.sqlite"));
  const sessions = new Map<string, { provider: "hyperbrowser"; id: string; status: "running"; cdpUrl: string }>();
  const provider = {
    id: "hyperbrowser" as const,
    health: () => ({ provider: "hyperbrowser" as const, configured: true, status: "configured" as const }),
    createSession: async () => {
      const session = { provider: "hyperbrowser" as const, id: "remote-1", status: "running" as const, cdpUrl: "wss://provider.example/cdp" };
      sessions.set(session.id, session);
      return session;
    },
    getSession: async (id: string) => {
      const session = sessions.get(id);
      if (!session) throw new Error("missing");
      return session;
    },
    stopSession: async (id: string) => { sessions.delete(id); },
  };
  const manager = new BrowserSessionManager(new ProviderRouter([provider as any]), store, 3);
  const engine = {
    open: async () => ({ status: "OK", data: {} }),
    read: async () => ({ status: "OK", data: {} }),
    close: async () => {},
  };
  const runtime = new BrowserRuntime(manager, (() => engine) as any);
  const registry = new BrowserToolRegistry(runtime);
  try {
    const handle = await runtime.create("owner-a");
    await assert.rejects(
      () => registry.call({ ownerId: "owner-b", scopes: ["browser:access", "browser:read"] }, "aetherica_browser_read", { session_id: handle.sessionId }),
      /not found/i,
    );
    await runtime.close("owner-a", handle.sessionId);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
