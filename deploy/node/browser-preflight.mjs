const endpoint = (process.env.AETHERICA_GECKODRIVER_URL || "http://127.0.0.1:4444").replace(/\/$/, "");
const socksRaw = process.env.TOR_SOCKS_URL || "";
const socks = new URL(socksRaw);
if (socks.protocol !== "socks5h:" || !["127.0.0.1", "localhost", "[::1]"].includes(socks.hostname)) {
  throw new Error("Firefox preflight requires a loopback SOCKS5h Tor proxy.");
}
const prefs = {
  "network.proxy.type": 1,
  "network.proxy.socks": socks.hostname.replace(/^\[|\]$/g, ""),
  "network.proxy.socks_port": Number(socks.port || 9050),
  "network.proxy.socks_version": 5,
  "network.proxy.socks_remote_dns": true,
  "network.proxy.no_proxies_on": "",
  "network.proxy.failover_direct": false,
  "network.trr.mode": 5,
  "network.dns.disablePrefetch": true,
  "network.prefetch-next": false,
  "network.http.speculative-parallel-limit": 0,
  "browser.urlbar.speculativeConnect.enabled": false,
};
let sessionId;
try {
  const created = await fetch(endpoint + "/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      capabilities: {
        alwaysMatch: {
          "moz:firefoxOptions": { args: ["-headless"], prefs },
          pageLoadStrategy: "normal",
          timeouts: { pageLoad: 45000, script: 45000, implicit: 0 },
        },
      },
    }),
    signal: AbortSignal.timeout(60000),
  });
  const createdBody = await created.json().catch(() => ({}));
  sessionId = createdBody.sessionId || createdBody.value?.sessionId;
  if (!created.ok || !sessionId) throw new Error("Firefox WebDriver could not create a Tor-configured browser session.");

  const navigated = await fetch(endpoint + "/session/" + encodeURIComponent(sessionId) + "/url", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://check.torproject.org/api/ip" }),
    signal: AbortSignal.timeout(60000),
  });
  if (!navigated.ok) throw new Error("Firefox could not navigate through the Tor SOCKS5h route.");

  let verified = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const sourceResponse = await fetch(endpoint + "/session/" + encodeURIComponent(sessionId) + "/source", {
      signal: AbortSignal.timeout(10000),
    });
    const sourceBody = await sourceResponse.json().catch(() => ({}));
    const source = typeof sourceBody.value === "string" ? sourceBody.value : "";
    if (/"IsTor"\s*:\s*true/i.test(source)) { verified = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!verified) throw new Error("Firefox navigation did not verify a Tor exit at check.torproject.org; refusing to start Browser MCP.");
  process.stdout.write("Firefox Tor preflight passed: browser egress verified by check.torproject.org.\n");
} finally {
  if (sessionId) {
    await fetch(endpoint + "/session/" + encodeURIComponent(sessionId), {
      method: "DELETE",
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }
}
