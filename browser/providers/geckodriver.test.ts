import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { GeckoDriverProvider } from "./geckodriver.ts";

test("GeckoDriver creates Firefox with SOCKS5h remote DNS and no direct proxy bypass", async (t) => {
  const socks = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let step = 0;
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (step === 0 && buffer.length >= 3) {
        buffer = buffer.subarray(3);
        socket.write(Buffer.from([5, 0]));
        step = 1;
      }
      if (step === 1 && buffer.length >= 5) {
        const nameLength = buffer[4]!;
        const length = 5 + nameLength + 2;
        if (buffer.length >= length) {
          buffer = buffer.subarray(length);
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
          step = 2;
        }
      }
    });
  }).listen(0, "127.0.0.1");
  await once(socks, "listening");
  const proxyAddress = socks.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  t.after(() => socks.close());

  const sessionId = "12345678-1234-4234-8234-123456789abc";
  let capabilities: any;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
    const url = String(input);
    if (url.endsWith("/session") && init?.method === "POST") {
      capabilities = JSON.parse(init.body).capabilities.alwaysMatch;
      return new Response(JSON.stringify({ value: { sessionId } }), { status: 200 });
    }
    if (url.endsWith("/session/" + sessionId + "/url")) return new Response(JSON.stringify({ value: "about:blank" }), { status: 200 });
    if (url.endsWith("/session/" + sessionId) && init?.method === "DELETE") return new Response(JSON.stringify({ value: null }), { status: 200 });
    return originalFetch(input, init);
  });

  const provider = new GeckoDriverProvider({
    endpoint: "http://127.0.0.1:4444",
    torSocksUrl: "socks5h://127.0.0.1:" + proxyAddress.port,
  });
  const session = await provider.createSession();
  assert.equal(session.provider, "geckodriver");
  assert.equal(session.id, sessionId);
  assert.match(session.cdpUrl, /^webdriver:\/\/127\.0\.0\.1:4444/);
  const prefs = capabilities["moz:firefoxOptions"].prefs;
  assert.equal(prefs["network.proxy.type"], 1);
  assert.equal(prefs["network.proxy.socks_version"], 5);
  assert.equal(prefs["network.proxy.socks_remote_dns"], true);
  assert.equal(prefs["network.proxy.no_proxies_on"], "");
  assert.equal(prefs["network.proxy.failover_direct"], false);
  assert.equal(prefs["network.trr.mode"], 5);
  assert.equal((await provider.getSession(sessionId)).status, "running");
  await provider.stopSession(sessionId);
});

test("GeckoDriver refuses non-loopback proxies and non-SOCKS5h configuration", () => {
  assert.throws(() => new GeckoDriverProvider({ torSocksUrl: "socks5://127.0.0.1:9050" }), /socks5h/);
  assert.throws(() => new GeckoDriverProvider({ torSocksUrl: "socks5h://proxy.example:9050" }), /loopback-local/);
});

test("GeckoDriver managed-proxy mode points Firefox at the mandatory loopback proxy and has no direct fallback", async (t) => {
  const listener = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => listener.close());

  const sessionId = "12345678-1234-4234-8234-123456789abd";
  let capabilities: any;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
    const url = String(input);
    if (url.endsWith("/session") && init?.method === "POST") {
      capabilities = JSON.parse(init.body).capabilities.alwaysMatch;
      return new Response(JSON.stringify({ value: { sessionId } }), { status: 200 });
    }
    if (url.endsWith("/session/" + sessionId + "/url")) return new Response(JSON.stringify({ value: "about:blank" }), { status: 200 });
    if (url.endsWith("/session/" + sessionId) && init?.method === "DELETE") return new Response(JSON.stringify({ value: null }), { status: 200 });
    return originalFetch(input, init);
  });

  const provider = new GeckoDriverProvider({
    endpoint: "http://127.0.0.1:4444",
    egressProxyUrl: `http://127.0.0.1:${address.port}`,
  });
  const session = await provider.createSession();
  assert.equal(session.provider, "geckodriver");
  const prefs = capabilities["moz:firefoxOptions"].prefs;
  assert.equal(prefs["network.proxy.type"], 1);
  assert.equal(prefs["network.proxy.http"], "127.0.0.1");
  assert.equal(prefs["network.proxy.http_port"], address.port);
  assert.equal(prefs["network.proxy.ssl"], "127.0.0.1");
  assert.equal(prefs["network.proxy.ssl_port"], address.port);
  assert.equal(prefs["network.proxy.share_proxies"], true);
  assert.equal(prefs["network.proxy.no_proxies_on"], "");
  assert.equal(prefs["network.proxy.failover_direct"], false);
  assert.equal(prefs["network.proxy.allow_hijacking_localhost"], true);
  assert.equal(prefs["network.http.http3.enable"], false);
  await provider.stopSession(sessionId);
});

test("GeckoDriver fails closed when the managed proxy is not listening and rejects mixed Tor/proxy configuration", async () => {
  const provider = new GeckoDriverProvider({ endpoint: "http://127.0.0.1:4444", egressProxyUrl: "http://127.0.0.1:1" });
  await assert.rejects(() => provider.createSession(), /not accepting connections/);
  assert.throws(() => new GeckoDriverProvider({
    torSocksUrl: "socks5h://127.0.0.1:9050",
    egressProxyUrl: "http://127.0.0.1:9051",
  }), /not both/);
  assert.throws(() => new GeckoDriverProvider({ egressProxyUrl: "http://10.0.0.5:9051" }), /loopback/);
});
