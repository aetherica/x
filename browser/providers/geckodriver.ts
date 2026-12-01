import { BrowserProviderError, type BrowserProvider, type ProviderHealth, type ProviderSession, type ProviderSessionOptions } from "./contract.ts";
import { parseSocksUrl, socksConnect } from "../../deploy/node/tor-fetch.ts";

/**
 * In-container Firefox/GeckoDriver provider. The WebDriver endpoint is loopback-only and
 * Firefox is configured with Tor SOCKS5h + remote DNS before the session is created.
 */
export class GeckoDriverProvider implements BrowserProvider {
  readonly id = "geckodriver" as const;
  private readonly endpoint: string;
  private readonly torSocksUrl: string;
  private readonly proxy: { host: string; port: number };

  constructor(options: { endpoint?: string; torSocksUrl?: string } = {}) {
    this.endpoint = (options.endpoint ?? process.env.AETHERICA_GECKODRIVER_URL ?? "http://127.0.0.1:4444").replace(/\/$/, "");
    this.torSocksUrl = options.torSocksUrl ?? process.env.TOR_SOCKS_URL ?? "";
    if (!this.torSocksUrl.toLowerCase().startsWith("socks5h://")) {
      throw new BrowserProviderError(this.id, "GeckoDriver requires TOR_SOCKS_URL=socks5h://127.0.0.1:9050.");
    }
    this.proxy = parseSocksUrl(this.torSocksUrl);
    if (!["127.0.0.1", "::1", "localhost"].includes(this.proxy.host.replace(/^\[|\]$/g, "").toLowerCase())) {
      throw new BrowserProviderError(this.id, "The Tor SOCKS5h listener must be loopback-local to the Firefox runtime.");
    }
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
    // A real SOCKS handshake must succeed before Firefox is allowed to start.
    const probe = await socksConnect(this.proxy, "check.torproject.org", 80);
    probe.destroy();
    const prefs: Record<string, string | number | boolean> = {
      "network.proxy.type": 1,
      "network.proxy.socks": this.proxy.host,
      "network.proxy.socks_port": this.proxy.port,
      "network.proxy.socks_version": 5,
      "network.proxy.socks_remote_dns": true,
      "network.proxy.no_proxies_on": "",
      "network.proxy.failover_direct": false,
      "network.trr.mode": 5,
      "network.dns.disablePrefetch": true,
      "network.prefetch-next": false,
      "network.http.speculative-parallel-limit": 0,
      "browser.urlbar.speculativeConnect.enabled": false,
      "browser.download.useDownloadDir": false,
    };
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
