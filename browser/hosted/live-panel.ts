import { BROWSER_PANEL_URI } from "./tool-definitions.ts";

export { BROWSER_PANEL_URI };

export const BROWSER_PANEL_MIME = "text/html;profile=mcp-app";

export const BROWSER_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Aetherica Browser</title>
<style>
:root{color-scheme:light dark;--bg:var(--color-background-primary,Canvas);--fg:var(--color-text-primary,CanvasText);--muted:var(--color-text-secondary,#777);--line:var(--color-border-primary,#8885);font:14px system-ui,-apple-system,"Segoe UI",sans-serif}
*{box-sizing:border-box}body{margin:0;background:transparent;color:var(--fg)}.panel{border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--bg)}
.bar{display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid var(--line);flex-wrap:wrap}.address{display:flex;flex:1;min-width:180px;gap:6px}.address input{min-width:0;flex:1}.controls{display:flex;gap:6px;flex-wrap:wrap}
input,button{font:inherit;color:var(--fg);border:1px solid var(--line);border-radius:8px;background:transparent;padding:8px 10px}button{cursor:pointer}button:disabled{opacity:.55;cursor:default}button.primary{background:var(--fg);color:var(--bg)}
.viewport{position:relative;min-height:260px;aspect-ratio:16/10;background:#151719;display:grid;place-items:center}.live{border:0;width:100%;height:100%;min-height:320px;background:#151719}.placeholder{color:#c5c7ca;text-align:center;padding:24px;max-width:480px;line-height:1.5}.shot{max-width:100%;max-height:70vh;object-fit:contain}.status{padding:8px 12px;color:var(--muted);font-size:12px;min-height:34px}.hidden{display:none!important}.note{font-size:11px;color:var(--muted);padding:0 12px 10px;margin:0}
@media(max-width:520px){.viewport{min-height:220px}.live{min-height:260px}.bar{align-items:stretch}.address{flex-basis:100%}}
</style>
</head>
<body><main class="panel" aria-label="Interactive browser panel">
<div class="bar"><form class="address" id="nav"><input id="url" type="url" autocomplete="url" inputmode="url" placeholder="https://example.com" aria-label="Website address"><button class="primary" id="go" type="submit">Go</button></form>
<div class="controls"><button id="refresh" type="button" disabled>Refresh</button><button id="full" type="button">Fullscreen</button><button id="pip" type="button">Picture-in-picture</button><button id="close" type="button" disabled>Close browser</button></div></div>
<div class="viewport" id="viewport"><div class="placeholder" id="placeholder">Starting your private browser session…</div></div>
<div class="status" id="status" role="status" aria-live="polite">Connecting to Browser MCP…</div>
<p class="note">You control this remote browser directly. Page content is untrusted; review a page and any form details before submitting.</p>
</main>
<script>
(()=>{"use strict";
const $=id=>document.getElementById(id);let nextId=1,sessionId="",liveUrl="",busy=false;const pending=new Map();
function send(message){window.parent.postMessage(message,"*")}
function request(method,params){const id=nextId++;send({jsonrpc:"2.0",id,method,params});return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});setTimeout(()=>{if(pending.delete(id))reject(new Error("The app host did not respond."))},90000)})}
function status(text){$("status").textContent=text||""}
function setBusy(value){busy=value;for(const id of ["go","refresh","close"])$(id).disabled=value||(!sessionId&&id!=="go")}
function safeLiveUrl(raw){try{const u=new URL(String(raw));return u.protocol==="https:"&&u.hostname==="app.hyperbrowser.ai"&&u.pathname==="/live"?u.href:null}catch{return null}}
function setLiveView(raw){const valid=safeLiveUrl(raw);if(!valid)return false;liveUrl=valid;const frame=document.createElement("iframe");frame.className="live";frame.title="Interactive remote browser";frame.referrerPolicy="no-referrer";frame.allow="clipboard-read; clipboard-write";frame.src=valid;frame.addEventListener("load",()=>status("Live browser connected. Use the embedded view to interact with the page."),{once:true});$("viewport").replaceChildren(frame);return true}
function showScreenshot(result){const image=(result&&Array.isArray(result.content)?result.content:[]).find(x=>x&&x.type==="image"&&typeof x.data==="string"&&["image/png","image/jpeg","image/webp"].includes(x.mimeType));if(!image)return false;const img=document.createElement("img");img.className="shot";img.alt="Current remote browser screenshot";img.src="data:"+image.mimeType+";base64,"+image.data;$("viewport").replaceChildren(img);return true}
function parseStructured(result){if(result&&result.structuredContent&&typeof result.structuredContent==="object")return result.structuredContent;const text=result&&result.content&&result.content.find(x=>x&&x.type==="text")?.text;if(typeof text==="string"){try{return JSON.parse(text)}catch{}}return null}
function resultError(result){if(!result)return "The browser action returned no result.";if(result.isError){const t=result.content?.find(x=>x&&x.type==="text")?.text;return typeof t==="string"?t:"Browser action failed."}return ""}
async function call(name,args){const result=await request("tools/call",{name,arguments:args});const error=resultError(result);if(error)throw new Error(error);return result}
async function navigate(url){if(!sessionId)return;let target;try{target=new URL(url)}catch{throw new Error("Enter a valid web address.")}if(!["http:","https:"].includes(target.protocol))throw new Error("Only HTTP and HTTPS pages can be opened.");$("url").value=target.href;setBusy(true);status("Opening page…");try{await call("aetherica_browser_navigate",{session_id:sessionId,url:target.href});status("Page loaded. Updating live view…");await refresh()}finally{setBusy(false)}}
async function refresh(){if(!sessionId)return;setBusy(true);status("Refreshing browser view…");try{const result=await call("aetherica_browser_screenshot",{session_id:sessionId});if(!showScreenshot(result)&&!liveUrl)status("Browser is ready. Enter a URL to begin.");else if(liveUrl)status("Live browser is open. Use its controls to interact; Refresh updates the preview.");}finally{setBusy(false)}}
function renderToolResult(result){const data=parseStructured(result);const meta=result&&result._meta&&typeof result._meta==="object"?result._meta:{};if(data&&typeof data.sessionId==="string"){sessionId=data.sessionId;$("close").disabled=false;$("refresh").disabled=false;const url=safeLiveUrl(meta.liveViewUrl);if(url){setLiveView(url);status("Interactive browser ready.")}else{$("placeholder").textContent="Live view is unavailable for this session. You can still use the screenshot preview and browser controls.";status("Session created; provider did not return an embeddable live view.")}return}if(result&&Array.isArray(result.content)&&showScreenshot(result)){status("Screenshot refreshed.");return}const error=resultError(result);if(error)status(error)}
window.addEventListener("message",event=>{if(event.source!==window.parent)return;const m=event.data;if(!m||m.jsonrpc!=="2.0")return;if(m.id!==undefined&&pending.has(m.id)&&!m.method){const p=pending.get(m.id);pending.delete(m.id);if(m.error)p.reject(new Error(m.error.message||"The app host rejected the request."));else p.resolve(m.result);return}if(m.method==="ui/notifications/tool-input"){const a=m.params&&m.params.arguments;if(a&&typeof a.session_id==="string")sessionId=a.session_id}else if(m.method==="ui/notifications/tool-result")renderToolResult(m.params);else if(m.method==="ui/notifications/tool-cancelled")status("Browser action cancelled.");else if(m.method==="ui/notifications/host-context-changed"){const vars=m.params&&m.params.styles&&m.params.styles.variables;if(vars&&typeof vars==="object")for(const[k,v]of Object.entries(vars))if(/^--[a-z0-9-]+$/i.test(k)&&typeof v==="string")document.documentElement.style.setProperty(k,v);if(m.params?.theme==="dark"||m.params?.theme==="light")document.documentElement.style.colorScheme=m.params.theme}else if(m.method==="ui/resource-teardown"&&m.id!==undefined)send({jsonrpc:"2.0",id:m.id,result:{}});else if(m.method==="ping"&&m.id!==undefined)send({jsonrpc:"2.0",id:m.id,result:{}})});
$("nav").addEventListener("submit",event=>{event.preventDefault();navigate($("url").value).catch(e=>status(e.message))});$("refresh").addEventListener("click",()=>refresh().catch(e=>{setBusy(false);status(e.message)}));
$("close").addEventListener("click",async()=>{if(!sessionId)return;const id=sessionId;setBusy(true);status("Closing browser session…");try{await call("aetherica_browser_close_session",{session_id:id});sessionId="";liveUrl="";$("viewport").replaceChildren(Object.assign(document.createElement("div"),{className:"placeholder",textContent:"Browser session closed."}));status("Browser session closed and provider resources released.")}catch(e){status(e.message)}finally{setBusy(false);$("refresh").disabled=!sessionId;$("close").disabled=!sessionId}});
async function displayMode(mode){const api=window.openai;if(api&&typeof api.requestDisplayMode==="function"){try{await api.requestDisplayMode({mode});return}catch(e){status("Could not change panel mode: "+(e instanceof Error?e.message:"request rejected"));return}}status("This ChatGPT host does not expose display-mode controls.")}
$("full").addEventListener("click",()=>displayMode("fullscreen"));$("pip").addEventListener("click",()=>displayMode("pip"));
if(typeof ResizeObserver==="function")new ResizeObserver(()=>{const r=document.documentElement.getBoundingClientRect();send({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{width:Math.ceil(r.width),height:Math.ceil(r.height)}})}).observe(document.body);
request("ui/initialize",{appInfo:{name:"aetherica-browser-panel",version:"1.0.0"},appCapabilities:{availableDisplayModes:["inline","fullscreen","pip"]},protocolVersion:"2026-01-26"}).then(res=>{if(res?.hostContext?.theme==="dark"||res?.hostContext?.theme==="light")document.documentElement.style.colorScheme=res.hostContext.theme;send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}})}).catch(()=>send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}}));
})();
</script></body></html>`;
