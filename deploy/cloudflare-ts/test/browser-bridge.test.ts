import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { createBrowserBridgeClient, loadBrowserBridgeConfig, signBridgeRequest, type BrowserBridgeConfig } from "../src/browser-bridge.ts";
import { MemoryBridgeNonceStore, verifyBridgeRequest } from "../../../browser/hosted/bridge.ts";
import { BRIDGE_HEADERS, BRIDGE_PATH, normalizeBrowserScopes } from "../../../browser/hosted/bridge-protocol.ts";

const SECRET = "test-bridge-secret-that-is-at-least-32-bytes-long";
const PUBLIC_ORIGIN = "https://x.example.test";
const RESOURCE_METADATA = `${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`;

function config(origin: string): BrowserBridgeConfig {
  return { bridgeOrigin: origin, secret: SECRET, timeoutMs: 5000, resourceMetadataUrl: RESOURCE_METADATA };
}

async function readBody(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function listen(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

test("bridge configuration is default-off and fail-closed without complete settings", () => {
  assert.equal(loadBrowserBridgeConfig({}, PUBLIC_ORIGIN).config, null);
  const missingSecret = loadBrowserBridgeConfig({ AETHERICA_BROWSER_BRIDGE_ENABLED: "true", AETHERICA_BROWSER_BRIDGE_URL: "https://browser.example.test" }, PUBLIC_ORIGIN);
  assert.equal(missingSecret.config, null);
  assert.match(missingSecret.error ?? "", /SECRET/);
  const missingUrl = loadBrowserBridgeConfig({ AETHERICA_BROWSER_BRIDGE_ENABLED: "true", AETHERICA_BROWSER_BRIDGE_SECRET: SECRET }, PUBLIC_ORIGIN);
  assert.equal(missingUrl.config, null);
  assert.match(missingUrl.error ?? "", /URL/);
  const insecure = loadBrowserBridgeConfig({ AETHERICA_BROWSER_BRIDGE_ENABLED: "true", AETHERICA_BROWSER_BRIDGE_URL: "http://browser.example.test", AETHERICA_BROWSER_BRIDGE_SECRET: SECRET }, PUBLIC_ORIGIN);
  assert.equal(insecure.config, null);
  const valid = loadBrowserBridgeConfig({ AETHERICA_BROWSER_BRIDGE_ENABLED: "true", AETHERICA_BROWSER_BRIDGE_URL: "https://browser.example.test", AETHERICA_BROWSER_BRIDGE_SECRET: SECRET }, PUBLIC_ORIGIN);
  assert.equal(valid.config?.bridgeOrigin, "https://browser.example.test");
  assert.equal(valid.config?.resourceMetadataUrl, RESOURCE_METADATA);
  assert.equal(valid.error, null);
  // Configuration errors never contain the secret value.
  for (const result of [missingSecret, missingUrl, insecure]) {
    assert.equal(JSON.stringify(result.error).includes(SECRET), false);
  }
});

test("the Worker client and Node verifier agree on the signed bytes", async () => {
  const signed = await signBridgeRequest(config("https://browser.example.test"), {
    owner: "google:owner-1",
    scopes: ["browser:read", "browser:access", "offline_access"],
    tool: "aetherica_browser_open",
    arguments: { url: "https://example.com" },
    timestamp: "1800000000",
    nonce: "fixed-nonce-0123456789abcdef",
  });
  assert.deepEqual(JSON.parse(signed.body), { tool: "aetherica_browser_open", arguments: { url: "https://example.com" } });
  const verified = await verifyBridgeRequest(
    new Request(`https://browser.example.test${BRIDGE_PATH}`, { method: "POST", headers: signed.headers, body: signed.body }),
    new TextEncoder().encode(signed.body),
    { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => 1_800_000_000_000 },
  );
  assert.equal(verified.owner, "google:owner-1");
  assert.deepEqual(verified.scopes, ["browser:access", "browser:read"]);
  assert.equal(verified.tool, "aetherica_browser_open");
  assert.deepEqual(verified.arguments, { url: "https://example.com" });
  assert.equal(normalizeBrowserScopes(["offline_access", "browser:read"]).join(" "), "browser:read");
});

test("client dispatch sends owner and scopes and returns screenshot image content", async () => {
  let seenOwner = "";
  let seenScopes: string[] = [];
  let seenTool = "";
  const bridge = await listen(async (req, res) => {
    const body = await readBody(req);
    const verified = await verifyBridgeRequest(
      new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }),
      body,
      { secret: SECRET, nonceStore: new MemoryBridgeNonceStore() },
    );
    seenOwner = verified.owner;
    seenScopes = verified.scopes;
    seenTool = verified.tool;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, result: { content: [{ type: "image", data: "cG5n", mimeType: "image/png" }], isError: false } }));
  });
  try {
    const client = createBrowserBridgeClient(config(bridge.origin));
    const result = await client.call("google:owner-1", ["browser:access", "browser:read", "offline_access"], "aetherica_browser_open", { url: "https://example.com" });
    assert.deepEqual(result, { content: [{ type: "image", data: "cG5n", mimeType: "image/png" }], isError: false });
    assert.equal(seenOwner, "google:owner-1");
    assert.deepEqual(seenScopes, ["browser:access", "browser:read"]);
    assert.equal(seenTool, "aetherica_browser_open");
  } finally {
    bridge.server.close();
    await once(bridge.server, "close");
  }
});

test("scope denial is local, names the missing scope and points at /mcp metadata", async () => {
  let called = 0;
  const bridge = await listen((_req, res) => {
    called++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: {} }));
  });
  try {
    const client = createBrowserBridgeClient(config(bridge.origin));
    const noAccess = await client.call("google:owner-1", ["browser:read"], "aetherica_browser_read", { session_id: "x" });
    assert.equal((noAccess as any).isError, true);
    assert.match((noAccess as any)._meta["mcp/www_authenticate"][0], /resource_metadata="https:\/\/x\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match((noAccess as any)._meta["mcp/www_authenticate"][0], /scope="browser:access"/);
    const noRead = await client.call("google:owner-1", ["browser:access"], "aetherica_browser_read", { session_id: "x" });
    assert.match((noRead as any)._meta["mcp/www_authenticate"][0], /scope="browser:access browser:read"/);
    const unknown = await client.call("google:owner-1", ["browser:access", "browser:read"], "not_a_tool", {});
    assert.equal((unknown as any).isError, true);
    assert.equal(called, 0);
  } finally {
    bridge.server.close();
    await once(bridge.server, "close");
  }
});

test("a server 403 insufficient_scope is rewritten to the /mcp metadata URL", async () => {
  const bridge = await listen((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "insufficient_scope", required: ["browser:write"] }));
  });
  try {
    const client = createBrowserBridgeClient(config(bridge.origin));
    const result = await client.call("google:owner-1", ["browser:access", "browser:read"], "aetherica_browser_write", { session_id: "x", selector: "input", text: "y" });
    assert.equal((result as any).isError, true);
    assert.match((result as any)._meta["mcp/www_authenticate"][0], /resource_metadata="https:\/\/x\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match((result as any)._meta["mcp/www_authenticate"][0], /scope="browser:access browser:write"/);
  } finally {
    bridge.server.close();
    await once(bridge.server, "close");
  }
});

test("a replayed signed request is rejected by the Node verifier", async () => {
  const nonceStore = new MemoryBridgeNonceStore();
  const bridge = await listen(async (req, res) => {
    const body = await readBody(req);
    try {
      await verifyBridgeRequest(
        new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }),
        body,
        { secret: SECRET, nonceStore },
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { content: [{ type: "text", text: "ok" }], isError: false } }));
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (error as { code?: string }).code ?? "error" }));
    }
  });
  try {
    const signed = await signBridgeRequest(config(bridge.origin), {
      owner: "google:owner-1",
      scopes: ["browser:access", "browser:read"],
      tool: "aetherica_browser_read",
      arguments: { session_id: "00000000-0000-4000-8000-000000000000" },
      nonce: "fixed-nonce-0123456789abcdef",
    });
    const send = () => fetch(`${bridge.origin}${BRIDGE_PATH}`, { method: "POST", headers: signed.headers, body: signed.body });
    assert.equal((await send()).status, 200);
    const replay = await send();
    assert.equal(replay.status, 401);
    assert.equal(((await replay.json()) as { error: string }).error, "replayed_nonce");
  } finally {
    bridge.server.close();
    await once(bridge.server, "close");
  }
});

test("an unavailable browser service becomes a generic tool error with no transport detail", async () => {
  const bridge = await listen((_req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal detail that must not leak" }));
  });
  try {
    const client = createBrowserBridgeClient(config(bridge.origin));
    const result = await client.call("google:owner-1", ["browser:access", "browser:read"], "aetherica_browser_read", { session_id: "x" });
    const text = JSON.stringify(result);
    assert.equal((result as any).isError, true);
    assert.match(text, /Browser service is unavailable/);
    assert.equal(text.includes("internal detail"), false);
    assert.equal(text.includes(SECRET), false);
  } finally {
    bridge.server.close();
    await once(bridge.server, "close");
  }
});

test("the bridge signature header names every security-relevant field", async () => {
  const signed = await signBridgeRequest(config("https://browser.example.test"), {
    owner: "google:owner-1",
    scopes: ["browser:access", "browser:read"],
    tool: "aetherica_browser_read",
    arguments: {},
  });
  assert.ok(signed.headers[BRIDGE_HEADERS.timestamp]);
  assert.ok(signed.headers[BRIDGE_HEADERS.nonce]);
  assert.ok(signed.headers[BRIDGE_HEADERS.owner]);
  assert.ok(signed.headers[BRIDGE_HEADERS.scopes]);
  assert.match(signed.headers[BRIDGE_HEADERS.signature]!, /^[0-9a-f]{64}$/);
  assert.equal(signed.headers[BRIDGE_HEADERS.owner]!.includes("google:owner-1"), false);
});
