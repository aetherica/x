import { connect as netConnect } from "node:net";
import { BrowserProviderError, type BrowserProvider, type ProviderHealth, type ProviderSession, type ProviderSessionOptions } from "./contract.ts";
import { parseSocksUrl, socksConnect } from "../../deploy/node/tor-fetch.ts";
import { firefoxManagedProxyPrefs, firefoxTorPrefs, parseManagedProxyUrl, type LoopbackProxy } from "../egress/firefox.ts";

/**
 * In-container Firefox/GeckoDriver provider. The WebDriver endpoint is loopback-only. Firefox
 * either uses the Tor SOCKS5h route (onion mode) or a mandatory loopback managed egress proxy
 * (clearnet mode); both have remote name resolution and no direct fallback.
 */
export class GeckoDriverProvider implements BrowserProvider {
  readonly id = "geckodriver" as const;
  private readonly endpoint: string;
  private readonly torProxy: LoopbackProxy | null;
  private readonly egressProxy: LoopbackProxy | null;

  constructor(options: { endpoint?: string; torSocksUrl?: string | null; egressProxyUrl?: string | null } = {}) {
    this.endpoint = (options.endpoint ?? process.env.AETHERICA_GECKODRIVER_URL ?? "http://127.0.0.1:4444").replace(/\/$/, "");
    const explicitTor = options.torSocksUrl;
    const explicitEgress = options.egressProxyUrl;
    const torSocksUrl = explicitTor !== undefined
      ? explicitTor
      : (explicitEgress ? null : (process.env.TOR_SOCKS_URL?.trim() || null));
    const egressProxyUrl = explicitEgress !== undefined
      ? explicitEgress
      : (explicitTor ? null : (process.env.AETHERICA_BROWSER_EGRESS_PROXY_URL?.trim() || null));
    if (torSocksUrl && egressProxyUrl) {
      throw new BrowserProviderError(this.id, "GeckoDriver accepts either TOR_SOCKS_URL or AETHERICA_BROWSER_EGRESS_PROXY_URL, not both.");
    }
    if (!torSocksUrl && !egressProxyUrl) {
      throw new BrowserProviderError(this.id, "GeckoDriver requires TOR_SOCKS_URL=socks5h://127.0.0.1:9050 or a managed loopback egress proxy.");
    }
    this.torProxy = torSocksUrl ? parseSocksUrl(torSocksUrl) : null;
    if (this.torProxy && !["127.0.0.1", "::1", "localhost"].includes(this.torProxy.host.replace(/^\[|\]$/g, "").toLowerCase())) {
      throw new BrowserProviderError(this.id, "The Tor SOCKS5h listener must be loopback-local to the Firefox runtime.");
    }
    if (torSocksUrl && !torSocksUrl.toLowerCase().startsWith("socks5h://")) {
      throw new BrowserProviderError(this.id, "GeckoDriver requires TOR_SOCKS_URL=socks5h://127.0.0.1:9050.");
    }
    this.egressProxy = egressProxyUrl ? parseManagedProxyUrl(egressProxyUrl) : null;
    const endpoint = new URL(this.endpoint);
    if (endpoint.protocol !== "http:" || !["127.0.0.1", "::1", "localhost"].includes(endpoint.hostname.replace(/^\[|\]$/g, "").toLowerCase())) {
      throw new BrowserProviderError(this.id, "GeckoDriver must bind to a loopback HTTP endpoint.");
    }
  }

  health(): ProviderHealth {
    return { provider: this.id, configured: true, status: "configured" };
  }

  private cdpUrl(sessionId: string): string {
    const endpoint = new URL(this.endpoint);
    return "webdriver://" + endpoint.hostname + ":" + (endpoint.port || "80") + "?sessionId=" + encodeURIComponent(sessionId);
  }

  async createSession(options: ProviderSessionOptions = {}): Promise<ProviderSession> {
    if (this.torProxy) {
      // A real SOCKS handshake must succeed before Firefox is allowed to start.
      const probe = await socksConnect(this.torProxy, "check.torproject.org", 80);
      probe.destroy();
    } else if (this.egressProxy) {
      // Fail closed if the mandatory proxy is not accepting connections.
      await assertLoopbackListener(this.egressProxy);
    }
    const prefs: Record<string, string | number | boolean> = this.torProxy
      ? firefoxTorPrefs(this.torProxy)
      : { ...firefoxManagedProxyPrefs(this.egressProxy!), "browser.download.useDownloadDir": false };
    const timeout = Math.max(1_000, Math.min(options.timeoutMs ?? 45_000, 120_000));
    const response = await fetch(this.endpoint + "/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        capabilities: {
          alwaysMatch: {
            browserName: "firefox",
            "moz:firefoxOptions": { args: ["-headless"], prefs },
            timeouts: { pageLoad: timeout, script: timeout, implicit: 0 },
          },
        },
      }),
      signal: AbortSignal.timeout(timeout),
    });
    const body = await response.json().catch(() => ({})) as { sessionId?: string; value?: { sessionId?: string; error?: string; message?: string } };
    const sessionId = body.sessionId ?? body.value?.sessionId;
    if (!response.ok || !sessionId) {
      throw new BrowserProviderError(this.id, body.value?.message ?? body.value?.error ?? "Firefox WebDriver session creation failed.", response.status || 502);
    }
    return {
      provider: this.id,
      id: sessionId,
      status: "running",
      cdpUrl: this.cdpUrl(sessionId),
      createdAt: new Date().toISOString(),
    };
  }

  async getSession(sessionId: string): Promise<ProviderSession> {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(sessionId)) throw new BrowserProviderError(this.id, "Invalid GeckoDriver session ID.", 404);
    const response = await fetch(this.endpoint + "/session/" + encodeURIComponent(sessionId) + "/url", { signal: AbortSignal.timeout(5_000) });
    if (response.status === 404) throw new BrowserProviderError(this.id, "Firefox session not found.", 404);
    if (!response.ok) throw new BrowserProviderError(this.id, "Firefox session status could not be established.", response.status);
    return { provider: this.id, id: sessionId, status: "running", cdpUrl: this.cdpUrl(sessionId) };
  }

  async stopSession(sessionId: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(sessionId)) return;
    const response = await fetch(this.endpoint + "/session/" + encodeURIComponent(sessionId), {
      method: "DELETE",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok && response.status !== 404) {
      throw new BrowserProviderError(this.id, "Firefox session could not be stopped.", response.status);
    }
  }
}

/** Fail closed when the mandatory loopback egress proxy is not accepting connections. */
async function assertLoopbackListener(proxy: LoopbackProxy): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = netConnect({ host: proxy.host, port: proxy.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new BrowserProviderError("geckodriver", "The managed egress proxy is not accepting connections."));
    }, 2_000);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(new BrowserProviderError("geckodriver", "The managed egress proxy is not accepting connections: " + error.message));
    });
  });
}
