import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  BROWSER_MCP_ISSUER,
  BROWSER_MCP_RESOURCE,
  CANONICAL_CORE_RESOURCE,
  CANONICAL_ISSUER,
  checkVercelIngress,
  renderSummary,
  validateIngressUrl,
} from "../scripts/verify-vercel-ingress.mjs";

const SHA = "a".repeat(40);

function identity(sha = SHA) {
  return {
    role: "vercel-ingress",
    synchronized_runtime: false,
    commit_sha: sha,
    canonical: { issuer: CANONICAL_ISSUER, resource: CANONICAL_CORE_RESOURCE },
    browser_mcp: {
      status: "gated",
      canonical: false,
      issuer: BROWSER_MCP_ISSUER,
      resource: BROWSER_MCP_RESOURCE,
      runtime_synchronized: false,
    },
  };
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await fn(`http://127.0.0.1:${address.port}`, address.port);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function healthyHandler(requests, overrides = {}) {
  return (req, res) => {
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    const send = (status, body, headers = {}) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
      res.end(text);
    };
    if (req.url === "/health" || req.url === "/version") return send(200, overrides.identity ?? identity());
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      return send(200, overrides.coreMetadata ?? { resource: CANONICAL_CORE_RESOURCE });
    }
    if (req.url === "/.well-known/oauth-protected-resource/browser-mcp") {
      return send(200, overrides.browserMetadata ?? { resource: BROWSER_MCP_RESOURCE });
    }
    if (req.url === "/browser-mcp" && req.method === "POST") {
      return send(overrides.browserStatus ?? 401, {}, {
        "www-authenticate": overrides.browserChallenge ?? `Bearer resource_metadata="${BROWSER_MCP_ISSUER}/.well-known/oauth-protected-resource/browser-mcp"`,
      });
    }
    send(404, { error: "not_found" });
  };
}

test("rejects unsafe ingress URLs", () => {
  assert.match(validateIngressUrl("http://example.com").error, /must use https/);
  assert.match(validateIngressUrl("https://user:pass@example.com").error, /must not contain credentials/);
  assert.match(validateIngressUrl("https://example.com/path").error, /origin only/);
  assert.match(validateIngressUrl("https://example.com/?x=1").error, /query or fragment/);
  assert.equal(validateIngressUrl("https://example.vercel.app").url.origin, "https://example.vercel.app");
  assert.equal(validateIngressUrl("http://127.0.0.1:3000").url.origin, "http://127.0.0.1:3000");
});

test("passes the canonical-only check without waking the Render Browser MCP service", async () => {
  const requests = [];
  await withServer(healthyHandler(requests), async (base) => {
    const report = await checkVercelIngress({ url: base, expectedSha: SHA });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.scope, "canonical-only");
    assert.equal(report.protected, false);
    assert.equal(report.bypass_used, false);
    assert.deepEqual(requests.map((entry) => entry.path), [
      "/health",
      "/version",
      "/.well-known/oauth-protected-resource/mcp",
    ]);
  });
});

test("optionally verifies the gated Browser MCP path and its unauthenticated 401", async () => {
  const requests = [];
  await withServer(healthyHandler(requests), async (base) => {
    const report = await checkVercelIngress({ url: base, includeBrowser: true });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.scope, "canonical-and-gated-browser");
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.path}`), [
      "GET /health",
      "GET /version",
      "GET /.well-known/oauth-protected-resource/mcp",
      "GET /.well-known/oauth-protected-resource/browser-mcp",
      "POST /browser-mcp",
    ]);
    for (const entry of requests) assert.equal(entry.headers.authorization, undefined);
    const post = requests.find((entry) => entry.method === "POST");
    assert.equal(post.headers["content-type"], "application/json");
    assert.equal(post.headers["mcp-protocol-version"], "2025-11-25");
  });
});

test("reports Vercel Authentication protection with the bypass environment name", async () => {
  const requests = [];
  await withServer((req, res) => {
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    res.writeHead(302, { location: "https://vercel.com/sso-api?url=https%3A%2F%2Fexample.vercel.app%2Fhealth" });
    res.end("Protected by Vercel Authentication");
  }, async (base) => {
    const report = await checkVercelIngress({ url: base });
    assert.equal(report.ok, false);
    assert.equal(report.protected, true);
    assert.match(report.errors.join("\n"), /VERCEL_AUTOMATION_BYPASS_SECRET/);
  });
});

test("reports a JSON 401 Vercel Authentication response as protected", async () => {
  const requests = [];
  await withServer((req, res) => {
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    const body = JSON.stringify({ error: { message: "Protected deployment", code: 401 }, message: "Protected by Vercel Authentication" });
    res.writeHead(401, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }, async (base) => {
    const report = await checkVercelIngress({ url: base });
    assert.equal(report.ok, false);
    assert.equal(report.protected, true);
    assert.match(report.errors.join("\n"), /VERCEL_AUTOMATION_BYPASS_SECRET/);
  });
});

test("rejects a deployment that claims to be an MCP runtime or another issuer", async () => {
  const requests = [];
  const wrong = identity();
  wrong.role = "mcp-runtime";
  wrong.canonical.issuer = "https://evil.example";
  await withServer(healthyHandler(requests, { identity: wrong }), async (base) => {
    const report = await checkVercelIngress({ url: base });
    assert.equal(report.ok, false);
    assert.match(report.errors.join("\n"), /role must be vercel-ingress/);
    assert.match(report.errors.join("\n"), /canonical\.issuer must be/);
  });
});

test("rejects commit drift when an expected SHA is supplied", async () => {
  const requests = [];
  await withServer(healthyHandler(requests, { identity: identity("b".repeat(40)) }), async (base) => {
    const report = await checkVercelIngress({ url: base, expectedSha: SHA });
    assert.equal(report.ok, false);
    assert.match(report.errors.join("\n"), /does not match expected/);
  });
});

test("rejects wrong protected-resource audiences", async () => {
  const requests = [];
  await withServer(healthyHandler(requests, {
    coreMetadata: { resource: `${CANONICAL_ISSUER}/wrong` },
    browserMetadata: { resource: `${BROWSER_MCP_ISSUER}/wrong` },
  }), async (base) => {
    const report = await checkVercelIngress({ url: base, includeBrowser: true });
    assert.equal(report.ok, false);
    assert.match(report.errors.join("\n"), /canonical metadata resource must be/);
    assert.match(report.errors.join("\n"), /browser metadata resource must be/);
  });
});

test("rejects an unauthenticated Browser MCP probe that does not return 401", async () => {
  const requests = [];
  await withServer(healthyHandler(requests, { browserStatus: 200 }), async (base) => {
    const report = await checkVercelIngress({ url: base, includeBrowser: true });
    assert.equal(report.ok, false);
    assert.match(report.errors.join("\n"), /must return 401/);
  });
});

test("sends the bypass header only to the ingress and never prints the value", async () => {
  const requests = [];
  const bypass = "test-bypass-value-not-a-real-secret";
  await withServer(healthyHandler(requests), async (base) => {
    const report = await checkVercelIngress({ url: base, bypass });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.bypass_used, true);
    for (const entry of requests) assert.equal(entry.headers["x-vercel-protection-bypass"], bypass);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(bypass));
    assert.doesNotMatch(renderSummary(report), new RegExp(bypass));
  });
});

test("renders a read-only summary and marks failures", async () => {
  const requests = [];
  await withServer(healthyHandler(requests, { identity: identity("c".repeat(40)) }), async (base) => {
    const report = await checkVercelIngress({ url: base, expectedSha: SHA });
    const summary = renderSummary(report);
    assert.match(summary, /Read-only check of the Vercel ingress proxy/);
    assert.match(summary, /Result: \*\*FAIL\*\*/);
    assert.match(summary, /does not match expected/);
  });
});
