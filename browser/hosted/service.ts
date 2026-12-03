import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { HyperbrowserProvider } from "../providers/hyperbrowser.ts";
import { GeckoDriverProvider } from "../providers/geckodriver.ts";
import { requireEgressProxy } from "../providers/egress-proxy.ts";
import { ManagedEgressProxy } from "../egress/managed-proxy.ts";
import { ProviderRouter } from "../routing/provider-router.ts";
import { BrowserSessionManager, type ReconcileSummary } from "../sessions/manager.ts";
import { SqliteBrowserSessionStore } from "../sessions/sqlite-store.ts";
import { BrowserRuntime } from "../providers/runtime.ts";
import { sweepArtifacts } from "../core/artifacts.ts";
import { BrowserToolRegistry } from "./tool-registry.ts";

export interface HostedBrowserEnvironment {
  HYPERBROWSER_API_KEY?: string;
  TOR_SOCKS_URL?: string;
  AETHERICA_GECKODRIVER_URL?: string;
  /** `tor` (SOCKS5h only) or `managed-proxy` (mandatory loopback egress proxy) for local Firefox. */
  AETHERICA_BROWSER_EGRESS_MODE?: string;
  /** Operator-run forward proxy; required. Hyperbrowser has no documented session-level network policy. */
  HYPERBROWSER_PROXY_SERVER?: string;
  HYPERBROWSER_PROXY_USERNAME?: string;
  HYPERBROWSER_PROXY_PASSWORD?: string;
  AETHERICA_BROWSER_PROVIDER_ORDER?: string;
  AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER?: string;
  AETHERICA_BROWSER_SESSION_TTL_SECONDS?: string;
  AETHERICA_BROWSER_ACTION_TIMEOUT_MS?: string;
  AETHERICA_BROWSER_RECONCILE_INTERVAL_MS?: string;
  AETHERICA_BROWSER_ARTIFACT_RETENTION_MS?: string;
  /** Acknowledges the proxy requirement; the proxy itself is the egress control. */
  AETHERICA_BROWSER_PROVIDER_EGRESS?: string;
}

export interface HostedBrowserService {
  registry: BrowserToolRegistry;
  runtime: BrowserRuntime;
  sessions: BrowserSessionManager;
  store: SqliteBrowserSessionStore;
  providers: ProviderRouter;
  /** Loopback URL of the in-process egress proxy when the local Firefox provider is in managed mode. */
  egressProxyUrl: string | null;
  /** Expiry/orphan reconciliation; the initial recovery pass has already run before construction returns. */
  reconcile(): Promise<ReconcileSummary>;
  close(): void;
}

const PROVIDERS = new Set(["steel", "hyperbrowser", "browserbase", "geckodriver"]);
const REQUIRED_EGRESS_ATTESTATION = "restricted-public-only";

function providerOrder(raw?: string): Array<"steel"|"hyperbrowser"|"browserbase"|"geckodriver"> {
  const values=raw ? raw.split(",").map(x=>x.trim()).filter(Boolean) : ["hyperbrowser"];
  if (!values.length || values.some(x=>!PROVIDERS.has(x)) || new Set(values).size!==values.length) {
    throw new Error("AETHERICA_BROWSER_PROVIDER_ORDER must be a unique list of steel,hyperbrowser,browserbase or geckodriver.");
  }
  return values as Array<"steel"|"hyperbrowser"|"browserbase"|"geckodriver">;
}

function ownerLimit(raw?:string):number {
  if(raw===undefined || raw==="")return 3;
  const n=Number(raw);
  if(!Number.isInteger(n)||n<1||n>10)throw new Error("AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER must be an integer from 1 to 10.");
  return n;
}

function bounded(raw:string|undefined,name:string,fallback:number,min:number,max:number):number {
  if(raw===undefined || raw==="")return fallback;
  const n=Number(raw);
  if(!Number.isInteger(n)||n<min||n>max)throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

/**
 * Build the hosted browser capability without starting a provider session.
 * This factory is deliberately side-effect free with respect to provider billing: credentials are
 * only checked for presence by health(); no remote API is called until a user creates a session.
 * The initial reconciliation only inspects provider state for sessions that already exist.
 */
export async function createHostedBrowserService(options:{
  dataDir:string;
  env:HostedBrowserEnvironment;
  engineFactory?:ConstructorParameters<typeof BrowserRuntime>[1];
  /** Replica count for this deployment. SQLite is single-process: anything but 1 is refused. */
  replicas?:number;
  now?:()=>number;
}):Promise<HostedBrowserService>{
  const dataDir=resolve(options.dataDir);
  await mkdir(dataDir,{recursive:true,mode:0o700});
  const env=options.env;
  if(options.replicas!==undefined && options.replicas!==1){
    throw new Error("Hosted Browser MCP requires exactly one process/replica: the session store is single-process SQLite. Use AETHERICA_BROWSER_REPLICAS=1 or leave it unset.");
  }
  const order=providerOrder(env.AETHERICA_BROWSER_PROVIDER_ORDER);
  const localFirefox=order.includes("geckodriver");
  if(localFirefox && order.length!==1){
    throw new Error("GeckoDriver/Tor must be the only Browser MCP provider; external browser providers are not allowed as fallbacks for onion-capable sessions.");
  }
  let providers: ProviderRouter;
  let egressProxy: ManagedEgressProxy | null = null;
  if(localFirefox){
    const socks=env.TOR_SOCKS_URL?.trim()??"";
    const mode=(env.AETHERICA_BROWSER_EGRESS_MODE?.trim() || (socks ? "tor" : ""));
    if(mode!=="tor" && mode!=="managed-proxy"){
      throw new Error("AETHERICA_BROWSER_EGRESS_MODE must be tor or managed-proxy for the geckodriver provider.");
    }
    if(mode==="tor" && !socks.toLowerCase().startsWith("socks5h://")){
      throw new Error("TOR_SOCKS_URL=socks5h://127.0.0.1:9050 is required for the geckodriver provider in tor mode.");
    }
    if(mode==="tor"){
      providers=new ProviderRouter([new GeckoDriverProvider({endpoint:env.AETHERICA_GECKODRIVER_URL,torSocksUrl:socks,egressProxyUrl:null})],{order:["geckodriver"]});
    }else{
      // The proxy is started here, not merely configured: Firefox is pointed at a listener that
      // applies the address policy to every navigation and subresource connection.
      egressProxy=await ManagedEgressProxy.start();
      providers=new ProviderRouter([new GeckoDriverProvider({endpoint:env.AETHERICA_GECKODRIVER_URL,torSocksUrl:null,egressProxyUrl:egressProxy.url})],{order:["geckodriver"]});
    }
  }else{
    if((env.AETHERICA_BROWSER_PROVIDER_EGRESS??"").trim()!==REQUIRED_EGRESS_ATTESTATION){
      throw new Error(`AETHERICA_BROWSER_PROVIDER_EGRESS must be ${REQUIRED_EGRESS_ATTESTATION}: the provider's browser egress and the host firewall must restrict connections to public internet addresses (no RFC1918, loopback, link-local/metadata or IPv6 ULA). Code cannot verify the provider network, so the service refuses to start without this attestation.`);
    }
    const unenforceable=order.filter(provider=>provider!=="hyperbrowser");
    if(unenforceable.length){
      throw new Error(`AETHERICA_BROWSER_PROVIDER_ORDER=${order.join(",")} is not accepted: Steel and Browserbase sessions have no provider-side egress control this repository can verify, so only hyperbrowser (through the required egress proxy) may run.`);
    }
    const egressProxy=requireEgressProxy(env);
    providers=new ProviderRouter([
      new HyperbrowserProvider({apiKey:env.HYPERBROWSER_API_KEY,egressProxy,requireEgressProxy:true}),
    ],{order:["hyperbrowser"]});
  }
  const maxSessions=ownerLimit(env.AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER);
  const ttlMs=bounded(env.AETHERICA_BROWSER_SESSION_TTL_SECONDS,"AETHERICA_BROWSER_SESSION_TTL_SECONDS",15*60,60,24*60*60)*1000;
  const actionTimeoutMs=bounded(env.AETHERICA_BROWSER_ACTION_TIMEOUT_MS,"AETHERICA_BROWSER_ACTION_TIMEOUT_MS",45_000,1_000,120_000);
  const reconcileIntervalMs=bounded(env.AETHERICA_BROWSER_RECONCILE_INTERVAL_MS,"AETHERICA_BROWSER_RECONCILE_INTERVAL_MS",60_000,5_000,60*60_000);
  const artifactRetentionMs=bounded(env.AETHERICA_BROWSER_ARTIFACT_RETENTION_MS,"AETHERICA_BROWSER_ARTIFACT_RETENTION_MS",15*60_000,60_000,24*60*60_000);
  const store=new SqliteBrowserSessionStore(join(dataDir,"browser-sessions.sqlite"));
  // A reservation only records an in-flight create() in this process; a restart cannot have one, and
  // a reservation persisted by a crashed process would otherwise consume the owner's capacity forever.
  await store.releaseStaleReservations();
  const sessions=new BrowserSessionManager(providers,store,maxSessions,{ttlMs,...(options.now?{now:options.now}:{})});
  const runtime=new BrowserRuntime(sessions,options.engineFactory,{actionTimeoutMs});
  const registry=new BrowserToolRegistry(runtime);
  const reconcile=async()=>{
    const summary=await sessions.reconcile();
    // Release engines for sessions reconciliation just removed; otherwise they stay open untracked.
    await runtime.reapEngines().catch(()=>{});
    return summary;
  };

  // Restart recovery: reconcile existing records and remove artifacts left by a crash.
  await reconcile().catch(()=>{ /* provider state stays fail-closed; resolve() refuses unreconciled sessions */ });
  await sweepArtifacts({maxAgeMs:artifactRetentionMs}).catch(()=>{});

  let closed=false;
  const timer=setInterval(()=>{
    void reconcile().catch(()=>{});
    void sweepArtifacts({maxAgeMs:artifactRetentionMs}).catch(()=>{});
  },reconcileIntervalMs);
  timer.unref?.();

  return {
    registry,runtime,sessions,store,providers,egressProxyUrl:egressProxy?.url ?? null,reconcile,
    close:()=>{
      if(closed)return;
      closed=true;
      clearInterval(timer);
      store.close();
      void egressProxy?.close().catch(()=>{});
    },
  };
}
