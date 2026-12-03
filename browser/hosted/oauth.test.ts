import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserTokenVerifier, assertDistinctFromRigorXSecret, encodeBrowserJwtPart } from "./oauth.ts";

const secret = new Uint8Array(32).fill(7);
const issuer = "https://auth.example.test";
const audience = "https://browser.example.test/browser-mcp";
const now = Math.floor(Date.now()/1000);
async function jwt(claims:Record<string,unknown>, header:Record<string,unknown>={alg:"HS256",typ:"at+jwt",kid:"k1"}) {
  const h=encodeBrowserJwtPart(header), p=encodeBrowserJwtPart(claims);
  const key=await crypto.subtle.importKey("raw",secret,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(h+"."+p)));
  const s=btoa(String.fromCharCode(...sig)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
  return h+"."+p+"."+s;
}
const verifier=()=>createBrowserTokenVerifier({issuer,audience,rejectedAudiences:["https://rigorx.example/mcp"],keys:[{kid:"k1",alg:"HS256",secret}],requiredScope:"browser",maxLifetimeSeconds:3600});
const valid={iss:issuer,aud:audience,sub:"owner-123",iat:now,exp:now+600,scope:"browser"};

test("accepts a valid audience-bound access token and derives owner from sub",async()=>{
  const token=await jwt(valid);
  assert.deepEqual(await verifier()(token,audience),{ownerId:"owner-123",audience,expiresAt:now+600,scopes:["browser"]});
});
test("rejects RIGOR-X audience even if browser audience is also present",async()=>{
  const token=await jwt({...valid,aud:[audience,"https://rigorx.example/mcp"]});
  assert.equal(await verifier()(token,audience),null);
});
test("rejects wrong issuer, audience, scope and expired token",async()=>{
  for(const claims of [{...valid,iss:"https://evil.test"},{...valid,aud:"https://other.test"},{...valid,scope:"other"},{...valid,exp:now-60}]) {
    assert.equal(await verifier()(await jwt(claims),audience),null);
  }
});
test("rejects invalid signature, algorithm and missing kid",async()=>{
  const token=await jwt(valid,{alg:"none",typ:"at+jwt",kid:"k1"});
  assert.equal(await verifier()(token,audience),null);
  const token2=await jwt(valid,{alg:"HS256",typ:"JWT",kid:"k1"});
  assert.equal(await verifier()(token2,audience),null);
  const token3=await jwt(valid,{alg:"HS256",typ:"at+jwt"});
  assert.equal(await verifier()(token3,audience),null);
});
test("secret separation assertion rejects reused and weak secrets",()=>{
  assert.throws(()=>assertDistinctFromRigorXSecret(secret,secret));
  assert.throws(()=>assertDistinctFromRigorXSecret(new Uint8Array(8),secret));
  assert.doesNotThrow(()=>assertDistinctFromRigorXSecret(secret,new Uint8Array(32).fill(8)));
});

test("accepts ES256 with a resource-specific public verification key", async () => {
  const pair = await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
  const h=encodeBrowserJwtPart({alg:"ES256",typ:"at+jwt",kid:"ec"});
  const p=encodeBrowserJwtPart(valid);
  const input=new TextEncoder().encode(h+"."+p);
  const sig=new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},pair.privateKey,input));
  const encoded=btoa(String.fromCharCode(...sig)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
  const check=createBrowserTokenVerifier({issuer,audience,keys:[{kid:"ec",alg:"ES256",publicKey:pair.publicKey}],requiredScope:"browser"});
  assert.equal((await check(h+"."+p+"."+encoded,audience))?.ownerId,"owner-123");
});
