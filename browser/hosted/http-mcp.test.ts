import test from "node:test";
import assert from "node:assert/strict";
import { BrowserMcpHttpTransport } from "./http-mcp.ts";
import { BrowserScopeError } from "./tool-registry.ts";
import { BROWSER_PANEL_URI, BROWSER_TOOLS } from "./tool-definitions.ts";

const resource="https://browser.example.com/browser-mcp";
const now=Math.floor(Date.now()/1000);
const calls:Array<{owner:string;name:string;args:Record<string,unknown>}>= [];
const registry={
  list:()=>[{name:"aetherica_browser_read",inputSchema:{type:"object",properties:{}},securitySchemes:[{type:"oauth2",scopes:["browser:access","browser:read"]}]}],
  call:async(ctx:{ownerId:string;scopes?:readonly string[]},name:string,args:Record<string,unknown>)=>{calls.push({owner:ctx.ownerId,name,args});return {status:"OK",data:{text:"hello"},scopes:ctx.scopes};}
};
const transport=new BrowserMcpHttpTransport({
  registry:registry as any,
  resourceUri:resource,
  verifyToken:async(token,audience)=>token==="good"?{ownerId:"verified-owner",audience,expiresAt:now+60}:token==="wrong-aud"?{ownerId:"verified-owner",audience:"https://rigorx.example/mcp",expiresAt:now+60}:token==="expired"?{ownerId:"verified-owner",audience,expiresAt:now-1}:null
});
function request(method:string,body?:unknown,token="good",extra:Record<string,string>={}){
  return new Request(resource,{method,headers:{
    ...(method==="POST"?{"content-type":"application/json","accept":"application/json, text/event-stream","mcp-protocol-version":"2025-11-25"}:{}),
    ...(token?{authorization:"Bearer "+token}:{}),...extra
  },...(body===undefined?{}:{body:JSON.stringify(body)})});
}

test("unauthenticated and wrong-audience tokens are rejected with resource metadata",async()=>{
  const missing=await transport.fetch(request("POST",{jsonrpc:"2.0",id:1,method:"tools/list"},""));
  assert.equal(missing.status,401);
  assert.match(missing.headers.get("www-authenticate")??"",/oauth-protected-resource\/browser-mcp/);
  assert.equal((await transport.fetch(request("POST",{jsonrpc:"2.0",id:1,method:"tools/list"},"wrong-aud"))).status,401);
  assert.equal((await transport.fetch(request("POST",{jsonrpc:"2.0",id:1,method:"tools/list"},"expired"))).status,401);
});

test("initialize and tools/list implement stateless MCP JSON-RPC",async()=>{
  const init=await transport.fetch(request("POST",{jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25"}}));
  assert.equal(init.status,200);
  const initialized=await init.json() as any;
  assert.equal(initialized.result.protocolVersion,"2025-11-25");
  assert.equal(initialized.result.serverInfo.name,"Aetherica Browser");
  const list=await transport.fetch(request("POST",{jsonrpc:"2.0",id:2,method:"tools/list"}));
  const listed=(await list.json() as any).result.tools[0];
  assert.equal(listed.name,"aetherica_browser_read");
  assert.deepEqual(listed.securitySchemes,[{type:"oauth2",scopes:["browser:access","browser:read"]}]);
  const createTool=BROWSER_TOOLS.find(t=>t.name==="aetherica_browser_create_session");
  assert.equal(createTool?._meta?.ui && (createTool._meta.ui as any).resourceUri,BROWSER_PANEL_URI);
  assert.deepEqual((createTool?._meta?.ui as any)?.visibility,["model","app"]);
  assert.equal(createTool?._meta?.["openai/outputTemplate"],BROWSER_PANEL_URI);
  assert.equal(createTool?._meta?.["openai/widgetAccessible"],true);
  assert.deepEqual(createTool?.outputSchema?.required,["sessionId","provider","status","createdAt"]);
});

test("Browser MCP publishes the interactive panel resource and display modes",async()=>{
  const init=await transport.fetch(request("POST",{jsonrpc:"2.0",id:10,method:"initialize",params:{protocolVersion:"2025-11-25"}}));
  assert.equal((await init.json() as any).result.capabilities.resources.listChanged,false);
  const listed=await transport.fetch(request("POST",{jsonrpc:"2.0",id:11,method:"resources/list"}));
  assert.equal((await listed.json() as any).result.resources[0].uri,BROWSER_PANEL_URI);
  const read=await transport.fetch(request("POST",{jsonrpc:"2.0",id:12,method:"resources/read",params:{uri:BROWSER_PANEL_URI}}));
  const resource=(await read.json() as any).result.contents[0];
  assert.equal(resource.mimeType,"text/html;profile=mcp-app");
  assert.match(resource.text,/Interactive browser panel/);
  for(const id of ["read","click","write","submit"]) assert.match(resource.text,new RegExp('id="'+id+'"'));
  for(const name of ["aetherica_browser_read","aetherica_browser_click","aetherica_browser_write","aetherica_browser_submit"]) assert.match(resource.text,new RegExp(name));
  const script=resource.text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script,"browser panel script exists");
  assert.doesNotThrow(()=>new Function(script));
  assert.deepEqual(resource._meta["openai/ui"].availableDisplayModes,["inline","fullscreen","pip"]);
  assert.deepEqual(resource._meta.ui.csp.frameDomains,["https://app.hyperbrowser.ai"]);
  assert.equal(resource._meta["openai/widgetDomain"],"https://x-8xah.onrender.com");
  assert.deepEqual(resource._meta["openai/widgetCSP"],{frame_domains:["https://app.hyperbrowser.ai"]});
});

test("tool result keeps provider live-view capability out of model-visible content",async()=>{
  const protectedTransport=new BrowserMcpHttpTransport({
    registry:{
      list:()=>[],
      call:async()=>({sessionId:"session-1",provider:"hyperbrowser",status:"running",_meta:{liveViewUrl:"https://app.hyperbrowser.ai/live?token=private-session-token"}}),
    } as any,
    resourceUri:resource,
    verifyToken:async()=>null,
  });
  const response=await protectedTransport.fetchAuthenticated(request("POST",{jsonrpc:"2.0",id:13,method:"tools/call",params:{name:"aetherica_browser_create_session",arguments:{}}}),"owner",["browser:access","browser:read"]);
  const payload=await response.json() as any;
  const result=payload.result;
  assert.equal(result.structuredContent.sessionId,"session-1");
  assert.equal(JSON.stringify(result.content).includes("private-session-token"),false);
  assert.equal(result._meta.liveViewUrl,"https://app.hyperbrowser.ai/live?token=private-session-token");
});

test("tools/call uses the verified token subject, never a client-supplied owner",async()=>{
  const result=await transport.fetch(request("POST",{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"aetherica_browser_read",arguments:{ownerId:"attacker",session_id:"fake"}}}));
  const payload=await result.json() as any;
  assert.equal(payload.result.content[0].type,"text");
  assert.equal(calls.at(-1)?.owner,"verified-owner");
  assert.equal(calls.at(-1)?.args.ownerId,"attacker");
});

test("rejects wrong method, content type, Accept and oversized body",async()=>{
  assert.equal((await transport.fetch(request("GET"))).status,405);
  const wrongType=await transport.fetch(new Request(resource,{method:"POST",headers:{authorization:"Bearer good","content-type":"text/plain","accept":"application/json, text/event-stream"},body:"{}"}));
  assert.equal(wrongType.status,415);
  const wrongAccept=await transport.fetch(new Request(resource,{method:"POST",headers:{authorization:"Bearer good","content-type":"application/json","accept":"application/json"},body:"{}"}));
  assert.equal(wrongAccept.status,406);
  const huge=await transport.fetch(request("POST",{jsonrpc:"2.0",id:4,method:"ping",padding:"x".repeat(1_050_000)}));
  assert.equal(huge.status,413);
});

test("notifications receive 202 and unknown methods return JSON-RPC method-not-found",async()=>{
  assert.equal((await transport.fetch(request("POST",{jsonrpc:"2.0",method:"notifications/initialized"}))).status,202);
  const unknown=await transport.fetch(request("POST",{jsonrpc:"2.0",id:5,method:"browser/unknown"}));
  assert.equal((await unknown.json() as any).error.code,-32601);
});

test("transport refuses a resource path other than the dedicated browser audience",()=>{
  assert.throws(()=>new BrowserMcpHttpTransport({
    registry:registry as any,
    resourceUri:"https://browser.example.com/mcp",
    verifyToken:async()=>null
  }),/path must be \/browser-mcp/);
});

test("transport does not expose raw internal exception messages or local paths",async()=>{
  const unsafe=new BrowserMcpHttpTransport({
    registry:{list:()=>[],call:async()=>{throw new Error("ENOENT /tmp/aetherica-browser/private-cdp-token");}} as any,
    resourceUri:resource,
    verifyToken:async(_token,audience)=>({ownerId:"verified-owner",audience,expiresAt:now+60})
  });
  const response=await unsafe.fetch(request("POST",{jsonrpc:"2.0",id:6,method:"tools/call",params:{name:"aetherica_browser_read",arguments:{}}}));
  const body=await response.text();
  assert.equal(body.includes("/tmp/aetherica-browser"),false);
  assert.match(body,/Browser action failed/);
});

test("the authenticated handoff carries token scopes and refuses missing operation scopes",async()=>{
  const scoped:Array<readonly string[]|undefined>=[];
  const scopedTransport=new BrowserMcpHttpTransport({
    registry:{
      list:()=>[],
      call:async(ctx:{ownerId:string;scopes?:readonly string[]},name:string)=>{
        scoped.push(ctx.scopes);
        if(name==="needs-write" && !ctx.scopes?.includes("browser:write")) throw new BrowserScopeError(name,"browser:write");
        return {status:"OK"};
      }
    } as any,
    resourceUri:resource,
    verifyToken:async()=>null
  });
  const body=(method:string,params:Record<string,unknown>={})=>JSON.stringify({jsonrpc:"2.0",id:1,method,params});
  const headers={"content-type":"application/json",accept:"application/json, text/event-stream","mcp-protocol-version":"2025-11-25"};
  const ok=await scopedTransport.fetchAuthenticated(new Request(resource,{method:"POST",headers,body:body("tools/call",{name:"aetherica_browser_read",arguments:{}})}),"verified-owner",["browser:access","browser:read"]);
  assert.equal(ok.status,200);
  assert.deepEqual(scoped.at(-1),["browser:access","browser:read"]);
  const denied=await scopedTransport.fetchAuthenticated(new Request(resource,{method:"POST",headers,body:body("tools/call",{name:"needs-write",arguments:{}})}),"verified-owner",["browser:access","browser:read"]);
  const payload=await denied.json() as any;
  assert.equal(payload.result.isError,true);
  assert.match(payload.result.content[0].text,/browser:write/);
  const challenge=payload.result._meta["mcp/www_authenticate"][0];
  assert.match(challenge,/error="insufficient_scope"/);
  assert.match(challenge,/scope="browser:access browser:write"/);
  assert.match(challenge,/oauth-protected-resource\/browser-mcp/);
});
