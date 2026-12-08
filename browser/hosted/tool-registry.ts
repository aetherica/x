import { readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { BrowserRuntime } from "../providers/runtime.ts";
import { BrowserActionTimeoutError } from "../providers/runtime.ts";
import {
  BROWSER_ACCESS_SCOPE,
  BROWSER_READ_SCOPE,
  BROWSER_SUBMIT_SCOPE,
  BROWSER_TOOLS,
  BROWSER_WRITE_SCOPE,
  requiredScope,
  type BrowserToolDefinition,
} from "./tool-definitions.ts";

export interface AuthenticatedBrowserContext {
  /** Must be derived from a verified Browser MCP OAuth token subject. */
  ownerId: string;
  /** Scopes of the verified token; the resource boundary always includes browser:access. */
  scopes?: readonly string[];
}

export {
  BROWSER_ACCESS_SCOPE,
  BROWSER_READ_SCOPE,
  BROWSER_SUBMIT_SCOPE,
  BROWSER_TOOLS,
  BROWSER_WRITE_SCOPE,
  requiredScope,
};
export type { BrowserToolDefinition };

export class BrowserScopeError extends Error {
  readonly tool: string;
  readonly scope: string;
  constructor(tool: string, scope: string) {
    super("Permission denied.");
    this.name = "BrowserScopeError";
    this.tool = tool;
    this.scope = scope;
  }
}


export class BrowserToolRegistry {
  private readonly runtime:BrowserRuntime;
  constructor(runtime:BrowserRuntime){this.runtime=runtime;}
  list():BrowserToolDefinition[]{return BROWSER_TOOLS;}
  async call(context:AuthenticatedBrowserContext,name:string,args:Record<string,unknown> = {}):Promise<unknown>{
    if(!context.ownerId || context.ownerId.length>256) throw new Error("Verified OAuth owner identity is required.");
    const scope=requiredScope(name);
    if(!scope) throw new Error("Unknown browser tool.");
    const granted=context.scopes ?? [];
    // Admission and operation scopes are both required. The public resource server already enforces
    // browser:access; repeating it here keeps the in-process same-plugin bridge equally strict.
    if(!granted.includes(BROWSER_ACCESS_SCOPE)) throw new BrowserScopeError(name,BROWSER_ACCESS_SCOPE);
    if(!granted.includes(scope)) throw new BrowserScopeError(name,scope);
    const sessionId=typeof args.session_id==="string"?args.session_id:"";
    switch(name){
      case "aetherica_browser_open": {
        const created=await this.runtime.create(context.ownerId);
        const handle=created.sessionId;
        try {
          const navigated=await this.runtime.navigate(context.ownerId,handle,{url:String(args.url??""),...(args.wait_until==="load"?{wait_until:"load" as const}:{}),...(typeof args.timeout_ms==="number"?{timeout_ms:args.timeout_ms}:{})});
          if(navigated.status!=="OK"){
            await this.runtime.close(context.ownerId,handle).catch(()=>{});
            return navigated;
          }
          const page=navigated.data as {url?:string;title?:string}|undefined;
          const summary={session_id:handle,url:page?.url ?? String(args.url??""),title:page?.title ?? ""};
          if(args.screenshot===false) return {content:[{type:"text",text:JSON.stringify(summary)}],isError:false};
          const shot=await this.runtime.screenshot(context.ownerId,handle,{full_page:args.full_page===true});
          if(shot.status!=="OK"){
            await this.runtime.close(context.ownerId,handle).catch(()=>{});
            return shot;
          }
          const artifact=shot.data as {path?:string}|undefined;
          if(!artifact?.path){
            await this.runtime.close(context.ownerId,handle).catch(()=>{});
            return {status:"ERROR",message:"Screenshot artifact was not produced."};
          }
          try {
            const bytes=await readFile(artifact.path);
            if(bytes.byteLength>8*1024*1024){
              await this.runtime.close(context.ownerId,handle).catch(()=>{});
              return {status:"BLOCKED",message:"Screenshot exceeds the 8 MiB MCP artifact limit."};
            }
            return {content:[
              {type:"text",text:JSON.stringify(summary)},
              {type:"image",data:bytes.toString("base64"),mimeType:"image/png"},
            ],isError:false};
          } finally {
            await unlink(artifact.path).catch(()=>{});
          }
        } catch(error) {
          await this.runtime.close(context.ownerId,handle).catch(()=>{});
          throw error;
        }
      }
      case "aetherica_browser_create_session":
        return this.runtime.create(context.ownerId);
      case "aetherica_browser_navigate":
        return this.runtime.navigate(context.ownerId,sessionId,{url:String(args.url??""),...(args.wait_until==="load"?{wait_until:"load" as const}:{}),...(typeof args.timeout_ms==="number"?{timeout_ms:args.timeout_ms}:{})});
      case "aetherica_browser_read":
        return this.runtime.read(context.ownerId,sessionId,{...(typeof args.selector==="string"?{selector:args.selector}:{}),...(typeof args.max_chars==="number"?{max_chars:args.max_chars}:{})});
      case "aetherica_browser_scrape":
        return this.runtime.scrape(context.ownerId,sessionId,{...(typeof args.selector==="string"?{selector:args.selector}:{}),...(typeof args.max_chars==="number"?{max_chars:args.max_chars}:{})});
      case "aetherica_browser_write":
        return this.runtime.write(context.ownerId,sessionId,{selector:String(args.selector??""),text:String(args.text??"")});
      case "aetherica_browser_click":
        return this.runtime.click(context.ownerId,sessionId,{selector:String(args.selector??"")});
      case "aetherica_browser_submit":
        return this.runtime.submit(context.ownerId,sessionId,{...(typeof args.selector==="string"?{selector:args.selector}:{}),confirm:args.confirm===true});
      case "aetherica_browser_screenshot": {
        const result = await this.runtime.screenshot(context.ownerId,sessionId,{full_page:args.full_page===true});
        if (result.status !== "OK") return result;
        const artifact = result.data as {path?:string}|undefined;
        if (!artifact?.path) return {status:"ERROR",message:"Screenshot artifact was not produced."};
        try {
          const bytes = await readFile(artifact.path);
          if (bytes.byteLength > 8 * 1024 * 1024) return {status:"BLOCKED",message:"Screenshot exceeds the 8 MiB MCP artifact limit."};
          return {content:[{type:"image",data:bytes.toString("base64"),mimeType:"image/png"}],isError:false};
        } finally {
          await unlink(artifact.path).catch(()=>{});
        }
      }
      case "aetherica_browser_fetch": {
        const result = await this.runtime.fetch(context.ownerId,sessionId,{url:String(args.url??""),...(typeof args.filename==="string"?{filename:args.filename}:{})});
        if (result.status !== "OK") return result;
        const artifact = result.data as {path?:string;content_type?:string;size?:number}|undefined;
        if (!artifact?.path) return {status:"ERROR",message:"Fetched artifact was not produced."};
        try {
          const bytes = await readFile(artifact.path);
          if (bytes.byteLength > 10 * 1024 * 1024) return {status:"BLOCKED",message:"Fetched artifact exceeds the 10 MiB MCP artifact limit."};
          return {content:[{type:"resource",resource:{uri:"aetherica-browser://artifact/"+randomUUID(),mimeType:artifact.content_type ?? "application/octet-stream",blob:bytes.toString("base64")}}],isError:false};
        } finally {
          await unlink(artifact.path).catch(()=>{});
        }
      }
      case "aetherica_browser_close_session":
        await this.runtime.close(context.ownerId,sessionId);
        return {status:"OK",closed:true};
      default:
        throw new Error("Unknown browser tool.");
    }
  }
}
