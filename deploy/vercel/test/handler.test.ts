// The Vercel adapter under the runtime shape Vercel uses: a Web Standard fetch(request) handler.
// Tokens are issued by the server's own OAuth provider, as in the Node runtime tests.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { getOAuthApi } from "../../cloudflare-ts/node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js";
import { ownerFromGoogle, userIdFromGoogle } from "../../cloudflare-ts/src/google.ts";
import { createVercelHandler, createVercelRuntime } from "../handler.ts";
import { vercelEnv } from "../env.ts";

const ORIGIN = "https://x-git-staging-adrenalinaaurelia-7691.vercel.app";
const dataDir = mkdtempSync(join(tmpdir(), "rigorx-vercel-"));
const runtime = await createVercelRuntime({
	PUBLIC_ORIGIN: ORIGIN,
	DATA_DIR: dataDir,
	NODE_ENV: "test",
	STORAGE: "sqlite",
	GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
	GOOGLE_CLIENT_SECRET: "test-secret-not-real",
});
const handler = createVercelHandler({ runtime });
after(async () => {
	await runtime.close();
	rmSync(dataDir, { recursive: true, force: true });
});

const b64url = (b: Buffer) => b.toString("base64url");

async function issueToken(sub: string): Promise<string> {
	const redirect = "https://client.example/cb";
	const reg = await handler.fetch(new Request(`${ORIGIN}/register`, {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_name: "vercel-test", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
	}));
	assert.equal(reg.status, 201);
	const { client_id } = await reg.json() as { client_id: string };
	const verifier = b64url(randomBytes(32));
	const challenge = b64url(createHash("sha256").update(verifier).digest());
	const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "st", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
	const helpers = getOAuthApi({
		apiRoute: "/mcp", apiHandler: { fetch: () => new Response() }, defaultHandler: { fetch: () => new Response() },
		authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register",
		resourceMetadata: { resource: `${ORIGIN}/mcp` },
	} as never, { OAUTH_KV: runtime.kv } as never);
	const authRequest = await helpers.parseAuthRequest(new Request(`${ORIGIN}/authorize?${q}`));
	const { redirectTo } = await helpers.completeAuthorization({ request: authRequest, userId: userIdFromGoogle(sub), metadata: {}, scope: authRequest.scope, props: { owner: ownerFromGoogle(sub) } });
	const code = new URL(redirectTo).searchParams.get("code");
	assert.ok(code);
	const tok = await handler.fetch(new Request(`${ORIGIN}/token`, {
		method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
	}));
	const body = await tok.json() as { access_token?: string };
	assert.ok(body.access_token);
	return body.access_token;
}

test("GET /health is served by the adapter with no-store", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/health`));
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	const body = await res.json() as Record<string, unknown>;
	assert.equal(body.ok, true);
	assert.equal(body.engine_protocol, "2.0.0");
});

test("GET /version and the OAuth metadata use PUBLIC_ORIGIN, not the request Host", async () => {
	const version = await (await handler.fetch(new Request(`${ORIGIN}/version`))).json() as Record<string, unknown>;
	assert.equal(version.engine_protocol, "2.0.0");

	const meta = await (await handler.fetch(new Request("https://attacker.example/.well-known/oauth-authorization-server", { headers: { host: "attacker.example" } }))).json() as Record<string, unknown>;
	assert.equal(meta.issuer, ORIGIN);
	assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
});

test("POST /mcp without a token is 401 and points at the protected-resource metadata on PUBLIC_ORIGIN", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/mcp`, {
		method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "vercel-test", version: "1" } } }),
	}));
	assert.equal(res.status, 401);
	assert.equal(res.headers.get("www-authenticate"), `Bearer realm="OAuth", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
	await res.text();
});

test("POST /mcp with a real token completes initialize and tools/list", async () => {
	const token = await issueToken("vercel-alice");
	const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-11-25" };

	const init = await handler.fetch(new Request(`${ORIGIN}/mcp`, {
		method: "POST", headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "vercel-test", version: "1" } } }),
	}));
	assert.equal(init.status, 200);
	const initBody = await init.json() as { result: { serverInfo: { title: string } } };
	assert.equal(initBody.result.serverInfo.title, "Aetherica");

	const list = await handler.fetch(new Request(`${ORIGIN}/mcp`, {
		method: "POST", headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
	}));
	assert.equal(list.status, 200);
	const listBody = await list.json() as { result: { tools: { name: string }[] } };
	assert.equal(listBody.result.tools.length, 20);
	assert.ok(listBody.result.tools.some((t) => t.name === "rigorx_start_run"));
});

test("Vercel branch host becomes PUBLIC_ORIGIN and /tmp is the data directory", () => {
	const env = vercelEnv({ VERCEL_BRANCH_URL: "x-git-staging-adrenalinaaurelia-7691.vercel.app", NODE_ENV: "production" });
	assert.equal(env.PUBLIC_ORIGIN, "https://x-git-staging-adrenalinaaurelia-7691.vercel.app");
	assert.equal(env.DATA_DIR, "/tmp/rigorx");
	assert.equal(env.DATABASE_POOL_MAX, "2");
});

test("request bodies above the configured limit are refused with 413", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/mcp`, {
		method: "POST", headers: { "content-type": "application/json", "content-length": "2097153" }, body: "{}",
	}));
	assert.equal(res.status, 413);
	await res.text();
});

test("static icons are served from the included public directory", async () => {
	const res = await handler.fetch(new Request(`${ORIGIN}/icon-192.png`));
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "image/png");
	assert.ok((await res.arrayBuffer()).byteLength > 0);
});
