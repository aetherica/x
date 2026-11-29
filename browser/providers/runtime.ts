import type { BrowserEngine, BrowserResult, OpenOptions, ReadOptions, ClickOptions, TypeOptions, SubmitOptions, ScreenshotOptions, DownloadOptions } from "../core/types.ts";
import { BrowserSessionManager, type PublicSessionHandle } from "../sessions/manager.ts";
import { approvalFailureMessage, SubmitApprovalRegistry, type SubmitApprovalTicket } from "../core/approval.ts";

export type BrowserEngineFactory = (cdpUrl: string) => BrowserEngine;

export type BrowserActionName = "navigate" | "read" | "scrape" | "write" | "type" | "click" | "submit" | "screenshot" | "fetch";

/** A browser action exceeded its per-action budget; mutating actions may have an unknown outcome. */
export class BrowserActionTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly actionName: BrowserActionName;
  readonly outcomeUnknown: boolean;
  constructor(timeoutMs: number, actionName: BrowserActionName) {
    const outcomeUnknown = ["navigate", "write", "type", "click", "submit"].includes(actionName);
    super(outcomeUnknown
      ? "Browser " + actionName + " exceeded " + timeoutMs + " ms; the page or external action outcome may be unknown. Inspect the current session before retrying."
      : "Browser " + actionName + " exceeded " + timeoutMs + " ms.");
    this.name = "BrowserActionTimeoutError";
    this.timeoutMs = timeoutMs;
    this.actionName = actionName;
    this.outcomeUnknown = outcomeUnknown;
  }
}

export const DEFAULT_ACTION_TIMEOUT_MS = 45_000;

/**
 * Owner-scoped orchestration between provider sessions and the Browser Core contract.
 * Authentication is intentionally supplied by the MCP gateway; callers must pass a verified owner
 * subject, never an email or client-provided identity.
 */
export class BrowserRuntime {
  private readonly sessions: BrowserSessionManager;
  private readonly engineFactory: BrowserEngineFactory | null;
  private readonly actionTimeoutMs: number;
  private readonly approvals: SubmitApprovalRegistry;
  private readonly engines = new Map<string,BrowserEngine>();
  private readonly queues = new Map<string,Promise<unknown>>();

  constructor(sessions: BrowserSessionManager, engineFactory?: BrowserEngineFactory, options: { actionTimeoutMs?: number; approvals?: SubmitApprovalRegistry } = {}) {
    this.sessions = sessions;
    this.engineFactory = engineFactory ?? null;
    this.actionTimeoutMs = Math.max(1_000, Math.min(options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS, 120_000));
    this.approvals = options.approvals ?? new SubmitApprovalRegistry();
  }

  /** Load Playwright only on first actual browser-session creation/action, not service startup. */
  private async makeEngine(cdpUrl: string): Promise<BrowserEngine> {
    if (this.engineFactory) return this.engineFactory(cdpUrl);
    const { CdpBrowserEngine } = await import("./cdp-engine.ts");
    return new CdpBrowserEngine(cdpUrl);
  }

  async create(ownerId: string): Promise<PublicSessionHandle> {
    const handle = await this.sessions.create(ownerId);
    try {
      const remote = await this.sessions.resolve(ownerId,handle.sessionId);
      this.engines.set(this.key(ownerId,handle.sessionId),await this.makeEngine(remote.cdpUrl));
      return handle;
    } catch (error) {
      await this.sessions.close(ownerId,handle.sessionId).catch(()=>{});
      throw error;
    }
  }

  navigate(ownerId:string,sessionId:string,options:OpenOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"navigate",engine=>engine.open(options));
  }
  read(ownerId:string,sessionId:string,options:ReadOptions = {}):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"read",engine=>engine.read(options));
  }
  scrape(ownerId:string,sessionId:string,options:ReadOptions = {}):Promise<BrowserResult> {
    return this.read(ownerId,sessionId,options);
  }
  click(ownerId:string,sessionId:string,options:ClickOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"click",engine=>engine.click(options));
  }
  write(ownerId:string,sessionId:string,options:TypeOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"write",engine=>engine.type(options));
  }
  type(ownerId:string,sessionId:string,options:TypeOptions):Promise<BrowserResult> {
    return this.write(ownerId,sessionId,options);
  }
  async requestSubmitApproval(ownerId:string,sessionId:string,selector="form"):Promise<SubmitApprovalTicket> {
    // Ownership and expiry are checked before an approval can be issued.
    await this.sessions.resolve(ownerId,sessionId);
    return this.approvals.issue(ownerId,sessionId,selector);
  }
  submit(ownerId:string,sessionId:string,options:SubmitOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"submit",engine=>engine.submit(options),()=>{
      if(options.confirm!==true) return {status:"BLOCKED",message:"Form submission requires confirm=true."};
      const approval=this.approvals.verifyAndConsume(options.approval_id,ownerId,sessionId,options.selector??"form");
      return approval.ok?null:{status:"BLOCKED",message:approvalFailureMessage(approval.reason)};
    });
  }
  screenshot(ownerId:string,sessionId:string,options:ScreenshotOptions = {}):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"screenshot",engine=>engine.screenshot(options));
  }
  fetch(ownerId:string,sessionId:string,options:DownloadOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,"fetch",engine=>engine.download(options));
  }
  close(ownerId:string,sessionId:string):Promise<void> {
    return this.enqueue(ownerId,sessionId,async()=>{
      const key=this.key(ownerId,sessionId);
      const engine=this.engines.get(key);
      this.engines.delete(key);
      try { await engine?.close(); }
      finally { await this.sessions.close(ownerId,sessionId); }
    });
  }

  private async run<T extends BrowserResult>(ownerId:string,sessionId:string,actionName:BrowserActionName,action:(engine:BrowserEngine)=>Promise<T>,preflight?:()=>BrowserResult|null):Promise<T> {
    return this.enqueue(ownerId,sessionId,async()=>{
      // resolve() enforces owner/session isolation and fail-closed provider state before every operation.
      const remote=await this.sessions.resolve(ownerId,sessionId);
      // Core checks run before an engine is built or any browser side effect starts.
      const denied=preflight?.();
      if (denied) return denied as T;
      const key=this.key(ownerId,sessionId);
      let engine=this.engines.get(key);
      if (!engine) {
        engine=await this.makeEngine(remote.cdpUrl);
        this.engines.set(key,engine);
      }
      return this.withBudget(key,actionName,()=>action(engine));
    });
  }

  /** Bound one action; on timeout the engine is closed so the next call reconnects cleanly. */
  private async withBudget<T>(key:string,actionName:BrowserActionName,action:()=>Promise<T>):Promise<T> {
    let timer:ReturnType<typeof setTimeout>|undefined;
    const pending=action();
    // The abandoned action may settle after the budget expired; swallow it so it cannot surface
    // as an unhandled rejection once the caller already received BrowserActionTimeoutError.
    pending.catch(()=>{});
    // The timer must stay referenced: with an unref'd timer an otherwise idle process can exit
    // before the budget fires, leaving the caller (and the test runner) waiting forever.
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new BrowserActionTimeoutError(this.actionTimeoutMs,actionName)),this.actionTimeoutMs);
    });
    try {
      return await Promise.race([pending,timeout]);
    } catch(error) {
      if (error instanceof BrowserActionTimeoutError) {
        const engine=this.engines.get(key);
        this.engines.delete(key);
        await engine?.close().catch(()=>{});
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private enqueue<T>(ownerId:string,sessionId:string,action:()=>Promise<T>):Promise<T> {
    const key=this.key(ownerId,sessionId);
    const previous=this.queues.get(key) ?? Promise.resolve();
    const current=previous.catch(()=>{}).then(action);
    this.queues.set(key,current);
    return current.finally(()=>{
      if (this.queues.get(key)===current) this.queues.delete(key);
    });
  }

  private key(ownerId:string,sessionId:string):string {
    return ownerId + ":" + sessionId;
  }
}
