import type { BrowserEngine, BrowserResult, OpenOptions, ReadOptions, ClickOptions, TypeOptions, SubmitOptions, ScreenshotOptions, DownloadOptions } from "../core/types.ts";
import { BrowserProviderError } from "../providers/contract.ts";
import { BrowserSessionManager, type PublicSessionHandle } from "../sessions/manager.ts";

export type BrowserEngineFactory = (cdpUrl: string) => BrowserEngine;

interface EngineEntry {
  ownerId: string;
  sessionId: string;
  engine: BrowserEngine;
}

/** A browser action exceeded its per-action time budget and the engine was closed. */
export class BrowserActionTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super("Browser action exceeded its time budget.");
    this.name = "BrowserActionTimeoutError";
    this.timeoutMs = timeoutMs;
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
  private readonly engines = new Map<string,EngineEntry>();
  private readonly queues = new Map<string,Promise<unknown>>();

  constructor(sessions: BrowserSessionManager, engineFactory?: BrowserEngineFactory, options: { actionTimeoutMs?: number } = {}) {
    this.sessions = sessions;
    this.engineFactory = engineFactory ?? null;
    this.actionTimeoutMs = Math.max(1_000, Math.min(options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS, 120_000));
  }

  /** Load Playwright only on first actual browser-session creation/action, not service startup. */
  private async makeEngine(cdpUrl: string): Promise<BrowserEngine> {
    if (this.engineFactory) return this.engineFactory(cdpUrl);
    if(cdpUrl.startsWith("webdriver://")){
      const { GeckoDriverEngine } = await import("../geckodriver/engine.ts");
      return new GeckoDriverEngine({endpoint:cdpUrl});
    }
    const { CdpBrowserEngine } = await import("./cdp-engine.ts");
    return new CdpBrowserEngine(cdpUrl);
  }

  async create(ownerId: string): Promise<PublicSessionHandle> {
    const handle = await this.sessions.create(ownerId);
    try {
      const remote = await this.sessions.resolve(ownerId,handle.sessionId);
      this.engines.set(this.key(ownerId,handle.sessionId),{ownerId,sessionId:handle.sessionId,engine:await this.makeEngine(remote.cdpUrl)});
      return handle;
    } catch (error) {
      await this.sessions.close(ownerId,handle.sessionId).catch(()=>{});
      throw error;
    }
  }

  navigate(ownerId:string,sessionId:string,options:OpenOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.open(options));
  }
  read(ownerId:string,sessionId:string,options:ReadOptions = {}):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.read(options));
  }
  scrape(ownerId:string,sessionId:string,options:ReadOptions = {}):Promise<BrowserResult> {
    return this.read(ownerId,sessionId,options);
  }
  click(ownerId:string,sessionId:string,options:ClickOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.click(options));
  }
  write(ownerId:string,sessionId:string,options:TypeOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.type(options));
  }
  type(ownerId:string,sessionId:string,options:TypeOptions):Promise<BrowserResult> {
    return this.write(ownerId,sessionId,options);
  }
  submit(ownerId:string,sessionId:string,options:SubmitOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.submit(options));
  }
  screenshot(ownerId:string,sessionId:string,options:ScreenshotOptions = {}):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.screenshot(options));
  }
  fetch(ownerId:string,sessionId:string,options:DownloadOptions):Promise<BrowserResult> {
    return this.run(ownerId,sessionId,engine=>engine.download(options));
  }
  close(ownerId:string,sessionId:string):Promise<void> {
    return this.enqueue(ownerId,sessionId,async()=>{
      const key=this.key(ownerId,sessionId);
      const entry=this.engines.get(key);
      this.engines.delete(key);
      try { await entry?.engine.close(); }
      finally { await this.sessions.close(ownerId,sessionId); }
    });
  }

  /**
   * Close engines whose session record reconciliation removed (expired or orphaned). Without this the
   * provider browser connection stays open after its session row is gone, because only close() knows
   * the owner-scoped key.
   */
  async reapEngines():Promise<void> {
    const live=new Set((await this.sessions.listActive()).map(record=>this.key(record.ownerId,record.handle)));
    for (const [key,entry] of [...this.engines]) {
      if (live.has(key)) continue;
      this.engines.delete(key);
      await entry.engine.close().catch(()=>{});
    }
  }

  private async run<T extends BrowserResult>(ownerId:string,sessionId:string,action:(engine:BrowserEngine)=>Promise<T>):Promise<T> {
    return this.enqueue(ownerId,sessionId,async()=>{
      // resolve() enforces owner/session isolation and fail-closed provider state before every operation.
      let remote;
      try {
        remote=await this.sessions.resolve(ownerId,sessionId);
      } catch (error) {
        // A session the manager has already removed must not keep a live engine behind.
        if (error instanceof BrowserProviderError && (error.statusCode===404 || error.statusCode===410)) await this.dropEngine(ownerId,sessionId);
        throw error;
      }
      const key=this.key(ownerId,sessionId);
      let entry=this.engines.get(key);
      if (!entry) {
        entry={ownerId,sessionId,engine:await this.makeEngine(remote.cdpUrl)};
        this.engines.set(key,entry);
      }
      return this.withBudget(key,()=>action(entry.engine));
    });
  }

  private async dropEngine(ownerId:string,sessionId:string):Promise<void> {
    const key=this.key(ownerId,sessionId);
    const entry=this.engines.get(key);
    if (!entry) return;
    this.engines.delete(key);
    await entry.engine.close().catch(()=>{});
  }

  /** Bound one action; on timeout the engine is closed so the next call reconnects cleanly. */
  private async withBudget<T>(key:string,action:()=>Promise<T>):Promise<T> {
    let timer:ReturnType<typeof setTimeout>|undefined;
    const pending=action();
    // The abandoned action may settle after the budget expired; swallow it so it cannot surface
    // as an unhandled rejection once the caller already received BrowserActionTimeoutError.
    pending.catch(()=>{});
    // The timer must stay referenced: with an unref'd timer an otherwise idle process can exit
    // before the budget fires, leaving the caller (and the test runner) waiting forever.
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new BrowserActionTimeoutError(this.actionTimeoutMs)),this.actionTimeoutMs);
    });
    try {
      return await Promise.race([pending,timeout]);
    } catch(error) {
      if (error instanceof BrowserActionTimeoutError) {
        const entry=this.engines.get(key);
        this.engines.delete(key);
        await entry?.engine.close().catch(()=>{});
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
