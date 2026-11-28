/**
 * Fail-closed egress boundary for hosted browser sessions.
 *
 * Hyperbrowser exposes custom proxy settings (proxyServer/proxyServerUsername/
 * proxyServerPassword) on session creation but documents no session-level network policy, so the
 * only enforceable control is an operator-run forward proxy that applies destination-IP policy to
 * every connection. This module validates that configuration and refuses to continue without it;
 * it cannot prove what the proxy actually enforces, so live conformance must be tested in staging.
 */

export interface EgressProxyConfig {
  /** Proxy URL without credentials, e.g. https://egress-proxy.internal:8443 or socks5://10.0.0.5:1080. */
  server: string;
  username?: string;
  password?: string;
}

export interface EgressProxyEnvironment {
  HYPERBROWSER_PROXY_SERVER?: string;
  HYPERBROWSER_PROXY_USERNAME?: string;
  HYPERBROWSER_PROXY_PASSWORD?: string;
}

export class EgressProxyError extends Error {
  readonly variable: string;

  constructor(variable: string, message: string) {
    super(message);
    this.name = "EgressProxyError";
    this.variable = variable;
  }
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "socks5:"]);

/** Parse and validate the proxy settings; returns null when no proxy is configured. */
export function egressProxyFromEnv(env: EgressProxyEnvironment): EgressProxyConfig | null {
  const server = (env.HYPERBROWSER_PROXY_SERVER ?? "").trim();
  const username = (env.HYPERBROWSER_PROXY_USERNAME ?? "").trim();
  const password = env.HYPERBROWSER_PROXY_PASSWORD ?? "";
  if (!server) {
    if (username || password) {
      throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_USERNAME/HYPERBROWSER_PROXY_PASSWORD are set without HYPERBROWSER_PROXY_SERVER.");
    }
    return null;
  }

  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_SERVER must be an absolute proxy URL.");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_SERVER must use http, https or socks5.");
  }
  if (url.username || url.password) {
    throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_SERVER must not embed credentials; use HYPERBROWSER_PROXY_USERNAME and HYPERBROWSER_PROXY_PASSWORD.");
  }
  if (url.search || url.hash) {
    throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_SERVER must not contain a query string or fragment.");
  }
  if (!url.hostname) {
    throw new EgressProxyError("HYPERBROWSER_PROXY_SERVER", "HYPERBROWSER_PROXY_SERVER must name a proxy host.");
  }
  if (Boolean(username) !== Boolean(password)) {
    throw new EgressProxyError("HYPERBROWSER_PROXY_USERNAME", "HYPERBROWSER_PROXY_USERNAME and HYPERBROWSER_PROXY_PASSWORD must be set together or both omitted.");
  }

  return {
    server: url.toString().replace(/\/$/, ""),
    ...(username ? { username, password } : {}),
  };
}

/**
 * Browser MCP requires the proxy: without it Hyperbrowser sessions would leave through the
 * provider's own network, which this repository cannot constrain.
 */
export function requireEgressProxy(env: EgressProxyEnvironment): EgressProxyConfig {
  const proxy = egressProxyFromEnv(env);
  if (!proxy) {
    throw new EgressProxyError(
      "HYPERBROWSER_PROXY_SERVER",
      "HYPERBROWSER_PROXY_SERVER is required when Browser MCP is enabled: Hyperbrowser sessions must leave through an operator-run egress proxy that denies non-public destinations.",
    );
  }
  return proxy;
}

/** Session-creation fields documented by the Hyperbrowser custom-proxy API. */
export function hyperbrowserProxyFields(proxy: EgressProxyConfig): Record<string, string | boolean> {
  return {
    useProxy: true,
    proxyServer: proxy.server,
    ...(proxy.username ? { proxyServerUsername: proxy.username, proxyServerPassword: proxy.password ?? "" } : {}),
  };
}
