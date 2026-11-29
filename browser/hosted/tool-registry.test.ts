import test from "node:test";
import assert from "node:assert/strict";
import { BROWSER_TOOLS, BrowserInputError, BrowserScopeError, BrowserToolRegistry, requiredScope } from "./tool-registry.ts";

test("hosted registry advertises the complete browser action surface with safety annotations",()=>{
  const names=BROWSER_TOOLS.map(t=>t.name);
  for(const name of [
    "aetherica_browser_create_session","aetherica_browser_navigate","aetherica_browser_read",
    "aetherica_browser_scrape","aetherica_browser_write","aetherica_browser_click",
    "aetherica_browser_request_submit_approval","aetherica_browser_submit",
    "aetherica_browser_screenshot","aetherica_browser_fetch","aetherica_browser_close_session"
  ]) assert.ok(names.includes(name),name);
  assert.equal(names.length,11);
  assert.equal(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_submit")?.annotations.destructiveHint,true);
  assert.equal(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_request_submit_approval")?.annotations.destructiveHint,true);
  assert.equal(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_close_session")?.annotations.destructiveHint,true);
  assert.deepEqual(BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_submit")?.inputSchema.required,["session_id","confirm","approval_id"]);
  const readOnly=new Set(["aetherica_browser_read","aetherica_browser_scrape","aetherica_browser_screenshot","aetherica_browser_fetch"]);
  const idempotent=new Set(["aetherica_browser_read","aetherica_browser_scrape","aetherica_browser_screenshot"]);
  const destructive=new Set(["aetherica_browser_request_submit_approval","aetherica_browser_submit","aetherica_browser_close_session"]);
  for(const tool of BROWSER_TOOLS){
    assert.equal(typeof tool.annotations.readOnlyHint,"boolean",tool.name);
    assert.equal(typeof tool.annotations.destructiveHint,"boolean",tool.name);
    assert.equal(typeof tool.annotations.idempotentHint,"boolean",tool.name);
    assert.equal(typeof tool.annotations.openWorldHint,"boolean",tool.name);
    assert.equal(tool.annotations.readOnlyHint,readOnly.has(tool.name),tool.name);
    assert.equal(tool.annotations.destructiveHint,destructive.has(tool.name),tool.name);
    assert.equal(tool.annotations.idempotentHint,idempotent.has(tool.name),tool.name);
    assert.equal(tool.annotations.openWorldHint,true,tool.name);
    assert.equal(tool.inputSchema.additionalProperties,false,tool.name);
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
    const shot=await registry.call({ownerId:"owner",scopes:["browser:read"]},"aetherica_browser_screenshot",{session_id:"00000000-0000-4000-8000-000000000000"}) as any;
    assert.equal(shot.content[0].type,"image");
    assert.equal(shot.content[0].mimeType,"image/png");
    assert.equal(shot.content[0].data,Buffer.from("png-data").toString("base64"));
    assert.equal(JSON.stringify(shot).includes(screenshotPath),false);
    const fetched=await registry.call({ownerId:"owner",scopes:["browser:read"]},"aetherica_browser_fetch",{session_id:"00000000-0000-4000-8000-000000000000",url:"https://example.com/file.txt"}) as any;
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
    ["aetherica_browser_write",["browser:read"],"browser:write"],
    ["aetherica_browser_submit",["browser:write"],"browser:submit"],
  ] as const){
    await assert.rejects(()=>registry.call({ownerId:"owner",scopes:[...scopes]},tool,{session_id:"00000000-0000-4000-8000-000000000000",selector:"input",text:"x",confirm:true}),(error:unknown)=>{
      assert.ok(error instanceof BrowserScopeError);
      assert.equal(error.tool,tool);
      assert.equal(error.scope,scope);
      return true;
    });
  }
  assert.equal(called,0);
  await registry.call({ownerId:"owner",scopes:["browser:read"]},"aetherica_browser_read",{session_id:"00000000-0000-4000-8000-000000000000"});
  assert.equal(called,1);
  assert.equal(requiredScope("aetherica_browser_create_session"),"browser:write");
  assert.equal(requiredScope("aetherica_browser_close_session"),"browser:write");
  await assert.rejects(()=>registry.call({ownerId:"owner",scopes:["browser:read"]},"aetherica_browser_create_session",{}),(error:unknown)=>error instanceof BrowserScopeError);
  await assert.rejects(()=>registry.call({ownerId:"owner",scopes:["browser:read"]},"aetherica_browser_close_session",{session_id:"00000000-0000-4000-8000-000000000000"}),(error:unknown)=>error instanceof BrowserScopeError);
  await assert.rejects(()=>registry.call({ownerId:"owner",scopes:["browser:read"]},"not_a_tool",{}),/Unknown browser tool/);
});

test("submit requires an approval_id issued for the same session and selector",async()=>{
  const approvalId="11111111-1111-4111-8111-111111111111",sessionId="00000000-0000-4000-8000-000000000000";
  const submitted:any[]=[];
  const runtime={
    requestSubmitApproval:async(owner:string,session:string,selector:string)=>({approval_id:approvalId,action:"submit",session_id:session,selector,expires_at:"2026-11-29T12:01:00.000Z"}),
    submit:async(_owner:string,session:string,options:any)=>{submitted.push({session,options});return{status:"OK"};}
  };
  const registry=new BrowserToolRegistry(runtime as any);
  const context={ownerId:"owner",scopes:["browser:submit"]};
  const ticket=await registry.call(context,"aetherica_browser_request_submit_approval",{session_id:sessionId,selector:"form#pay"}) as any;
  assert.equal(ticket.approval_id,approvalId);
  assert.equal(ticket.selector,"form#pay");

  await assert.rejects(()=>registry.call(context,"aetherica_browser_submit",{session_id:sessionId,selector:"form#pay",confirm:true}),(error:unknown)=>error instanceof BrowserInputError);
  await assert.rejects(()=>registry.call(context,"aetherica_browser_submit",{session_id:sessionId,selector:"form#pay",confirm:true,approval_id:"not-a-uuid"}),(error:unknown)=>error instanceof BrowserInputError);
  assert.equal(submitted.length,0);

  await registry.call(context,"aetherica_browser_submit",{session_id:sessionId,selector:"form#pay",confirm:true,approval_id:approvalId});
  assert.equal(submitted.length,1);
  assert.equal(submitted[0].session,sessionId);
  assert.equal(submitted[0].options.approval_id,approvalId);
  assert.equal(submitted[0].options.selector,"form#pay");
  assert.equal(requiredScope("aetherica_browser_request_submit_approval"),"browser:submit");
});

test("registry validates MCP arguments server-side before runtime calls",async()=>{
  let called=0;
  const runtime={write:async()=>{called++;return{status:"OK"};},navigate:async()=>{called++;return{status:"OK"};}};
  const registry=new BrowserToolRegistry(runtime as any);
  const context={ownerId:"owner",scopes:["browser:write","browser:read"]};
  const session_id="00000000-0000-4000-8000-000000000000";
  await assert.rejects(()=>registry.call(context,"aetherica_browser_write",{session_id,selector:"input",text:"x".repeat(20_001)}),(error:unknown)=>error instanceof BrowserInputError);
  await assert.rejects(()=>registry.call(context,"aetherica_browser_write",{session_id:"not-a-uuid",selector:"input",text:"x"}),(error:unknown)=>error instanceof BrowserInputError);
  await assert.rejects(()=>registry.call(context,"aetherica_browser_navigate",{session_id,url:"https://example.com",timeout_ms:999}),(error:unknown)=>error instanceof BrowserInputError);
  await assert.rejects(()=>registry.call(context,"aetherica_browser_write",{session_id,selector:"input",text:"x",ownerId:"attacker"}),(error:unknown)=>error instanceof BrowserInputError);
  assert.equal(called,0);
});
