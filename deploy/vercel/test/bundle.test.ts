// Exercises the artifact Vercel actually runs: deploy/vercel/dist/handler.js, produced by
// `npm run vercel-build`. The source-level handler tests cover routing and auth in depth; this test
// proves the bundle (including the cloudflare:workers shim and the PostgreSQL driver) loads and
// answers a Web Standard fetch(request).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORIGIN = "https://x-git-staging-adrenalinaaurelia-7691.vercel.app";
const dataDir = mkdtempSync(join(tmpdir(), "rigorx-vercel-bundle-"));

Object.assign(process.env, {
	PUBLIC_ORIGIN: ORIGIN,
	DATA_DIR: dataDir,
	NODE_ENV: "test",
	STORAGE: "sqlite",
	GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
	GOOGLE_CLIENT_SECRET: "test-secret-not-real",
});

// A variable specifier keeps `tsc` from resolving the generated bundle, which is absent before
// `npm run vercel-build` in CI.
const bundlePath = "../dist/handler.js";
const { default: handler } = await import(bundlePath) as { default: { fetch(request: Request): Promise<Response> } };

test("the built Vercel handler answers /health", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/health`));
	assert.equal(res.status, 200);
	const body = await res.json() as Record<string, unknown>;
	assert.equal(body.ok, true);
});

test("the built Vercel handler protects /mcp and names the PUBLIC_ORIGIN resource metadata", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/mcp`, {
		method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bundle-test", version: "1" } } }),
	}));
	assert.equal(res.status, 401);
	assert.equal(res.headers.get("www-authenticate"), `Bearer realm="OAuth", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
	await res.text();
});
