/**
 * Firefox preferences that make the proxy route mandatory.
 *
 * `network.proxy.type = 1` selects manual proxy configuration; every HTTP(S) request, including
 * subresources and redirects, then uses the configured proxy. `no_proxies_on` is empty and
 * `failover_direct` is false, so Firefox never falls back to a direct connection. Localhost is
 * deliberately hijacked into the proxy (`allow_hijacking_localhost`) so a page cannot reach
 * 127.0.0.1 without the proxy's address policy seeing it.
 *
 * HTTP/3 (QUIC over UDP), WebRTC, DNS prefetch, speculative connections, predictor preconnects and
 * captive-portal/connectivity probes are disabled because they could otherwise open a network path
 * outside the proxy.
 */
export interface LoopbackProxy {
  host: string;
  port: number;
}

const PROXY_HARDENING: Record<string, string | number | boolean> = {
  "network.trr.mode": 5,
  "network.dns.disablePrefetch": true,
  "network.dns.disablePrefetchFromHTTPS": true,
  "network.prefetch-next": false,
  "network.predictor.enabled": false,
  "network.predictor.enable-prefetch": false,
  "network.http.speculative-parallel-limit": 0,
  "browser.urlbar.speculativeConnect.enabled": false,
  "network.http.http3.enable": false,
  "network.http.altsvc.enabled": false,
  "network.http.altsvc.oe": false,
  "network.captive-portal-service.enabled": false,
  "network.connectivity-service.enabled": false,
  "media.peerconnection.enabled": false,
  "media.navigator.enabled": false,
  "dom.serviceWorkers.enabled": false,
  "browser.safebrowsing.malware.enabled": false,
  "browser.safebrowsing.phishing.enabled": false,
};

export function isLoopbackProxyHost(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

/** Parse a managed proxy URL and require a loopback HTTP listener without credentials or a path. */
export function parseManagedProxyUrl(raw: string): LoopbackProxy {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("AETHERICA_BROWSER_EGRESS_PROXY_URL must be an absolute http:// loopback URL."); }
  if (url.protocol !== "http:") throw new Error("AETHERICA_BROWSER_EGRESS_PROXY_URL must use http:// on loopback.");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("AETHERICA_BROWSER_EGRESS_PROXY_URL must not contain credentials, a path, query or fragment.");
  }
  if (!isLoopbackProxyHost(url.hostname)) throw new Error("The managed egress proxy must be loopback-local to the Firefox runtime.");
  const port = Number(url.port || "80");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("AETHERICA_BROWSER_EGRESS_PROXY_URL has an invalid port.");
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port };
}

/** Manual HTTP proxy for clearnet browsing; every protocol Firefox supports shares the proxy. */
export function firefoxManagedProxyPrefs(proxy: LoopbackProxy): Record<string, string | number | boolean> {
  if (!isLoopbackProxyHost(proxy.host)) throw new Error("The managed egress proxy must be loopback-local.");
  const host = proxy.host.replace(/^\[|\]$/g, "");
  return {
    "network.proxy.type": 1,
    "network.proxy.http": host,
    "network.proxy.http_port": proxy.port,
    "network.proxy.ssl": host,
    "network.proxy.ssl_port": proxy.port,
    "network.proxy.ftp": host,
    "network.proxy.ftp_port": proxy.port,
    "network.proxy.share_proxies": true,
    "network.proxy.no_proxies_on": "",
    "network.proxy.failover_direct": false,
    "network.proxy.allow_hijacking_localhost": true,
    ...PROXY_HARDENING,
  };
}

/** Tor SOCKS5h: the proxy resolves names at the exit node and there is no direct fallback. */
export function firefoxTorPrefs(proxy: LoopbackProxy): Record<string, string | number | boolean> {
  if (!isLoopbackProxyHost(proxy.host)) throw new Error("The Tor SOCKS5h proxy must be loopback-local.");
  const host = proxy.host.replace(/^\[|\]$/g, "");
  return {
    "network.proxy.type": 1,
    "network.proxy.socks": host,
    "network.proxy.socks_port": proxy.port,
    "network.proxy.socks_version": 5,
    "network.proxy.socks_remote_dns": true,
    "network.proxy.no_proxies_on": "",
    "network.proxy.failover_direct": false,
    "network.proxy.allow_hijacking_localhost": true,
    ...PROXY_HARDENING,
  };
}
