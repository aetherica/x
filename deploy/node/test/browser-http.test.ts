// Node HTTP integration for the opt-in Browser MCP resource.
//
// The Browser resource is a second audience under the existing authorization server. These tests
// exercise the real Node listeners: default-off isolation, protected-resource metadata, PKCE and
// state, resource/audience separation, revocation isolation from RIGOR-X tokens, and the absence of
// provider secrets in startup logs and public responses. No provider session is created.
import { test } from "node:test";
import assert from "node:assert/strict";
import { issueToken, issueTokenForClient, mcp, registerClient, startTestServer } from "./helpers.ts";

const BROWSER_ENV = {
	AETHERICA_BROWSER_MCP_ENABLED: "true",
	AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
	AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser",
	HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443",
	HYPERBROWSER_PROXY_USERNAME: "ci-user",
	HYPERBROWSER_PROXY_PASSWORD: "ci-not-a-secret",
};

const PKCE_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const BROWSER_PATHS = [
	"/.well-known/oauth-protected-resource/browser-mcp",
	"/.well-known/oauth-authorization-server/browser-mcp",
	"/browser-mcp/.well-known/oauth-protected-resource",
	"/browser-oauth/authorize",
	"/browser-oauth/callback",
	"/browser-oauth/token",
	"/browser-oauth/revoke",
];

function browserHeaders(token: string): Record<string, string> {
	return {
		authorization: `Bearer ${token}`,
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2025-11-25",
	};
}

async function browserRpc(base: string, token: string, body: unknown): Promise<Response> {
	return fetch(`${base}/browser-mcp`, { method: "POST", headers: browserHeaders(token), body: JSON.stringify(body) });
}

test("default-off: browser routes, metadata and OAuth target are not mounted", async () => {
	const srv = await startTestServer();
	const base = srv.url;
	try {
		const browserResource = `${base}/browser-mcp`;
		const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		for (const method of ["GET", "POST"]) {
			const response = await fetch(browserResource, method === "POST"
				? { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: rpc }
				: { method });
			assert.equal(response.status, 404, `${method} /browser-mcp stays unmounted`);
		}
		for (const path of BROWSER_PATHS) assert.equal((await fetch(`${base}${path}`)).status, 404, `${path} stays unmounted`);

		const authMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as { scopes_supported?: string[] };
		assert.equal((authMeta.scopes_supported ?? []).some((scope) => scope.startsWith("browser:")), false, "browser scopes are not advertised");

		const clientId = await registerClient(srv, "default-off-probe");
		const authorizeQuery = new URLSearchParams({
			response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:9/callback",
			state: "default-off-state", code_challenge: PKCE_CHALLENGE, code_challenge_method: "S256", resource: browserResource,
		});
		assert.equal((await fetch(`${base}/authorize?${authorizeQuery}`)).status, 400, "the disabled resource is not an authorization target");

		const tokenResponse = await fetch(`${base}/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code: "unused", redirect_uri: "http://127.0.0.1:9/callback", client_id: clientId, code_verifier: "x".repeat(43), resource: browserResource }),
		});
		assert.equal(tokenResponse.status, 400);
		assert.equal(((await tokenResponse.json()) as { error?: string }).error, "invalid_target");

		// Existing RIGOR-X routes and tokens are unchanged.
		const coreToken = await issueToken(srv, "default-off-core");
		assert.equal((await mcp(base, coreToken, "tools/list")).status, 200);
	} finally {
		await srv.shutdown("default-off browser isolation");
	}
});

test("enabled: browser metadata, PKCE/state, audience separation and revocation isolation", async () => {
	const srv = await startTestServer(BROWSER_ENV);
	const base = srv.url;
	const browserResource = `${base}/browser-mcp`;
	try {
		const metadata = await (await fetch(`${base}/.well-known/oauth-protected-resource/browser-mcp`)).json() as Record<string, unknown>;
		assert.equal(metadata.resource, browserResource);
		assert.deepEqual(metadata.authorization_servers, [base]);
		assert.deepEqual(metadata.scopes_supported, ["browser:access"]);

		const authMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as { scopes_supported?: string[] };
		for (const scope of ["browser:access", "browser:read", "browser:write", "browser:submit"]) {
			assert.ok((authMeta.scopes_supported ?? []).includes(scope), `${scope} is advertised`);
		}

		// One client authorizes both resources so revocation ownership can be exercised realistically.
		const clientId = await registerClient(srv, "browser-http-probe");
		const browser = await issueTokenForClient(srv, "browser-owner", clientId, {
			resource: browserResource, scope: ["browser:access"], state: "browser-state-probe",
		});
		const core = await issueTokenForClient(srv, "core-owner", clientId, { resource: `${base}/mcp`, state: "core-state-probe" });
		assert.equal(browser.redirectState, "browser-state-probe", "the authorization state is returned to the browser client");
		assert.equal(core.redirectState, "core-state-probe", "the authorization state is returned to the RIGOR-X client");

		assert.equal((await browserRpc(base, browser.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
		assert.equal((await mcp(base, core.accessToken, "tools/list")).status, 200);
		assert.equal((await browserRpc(base, core.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401, "a RIGOR-X token is not a browser token");
		assert.equal((await mcp(base, browser.accessToken, "tools/list")).status, 401, "a browser token is not a RIGOR-X token");

		// PKCE and code replay are enforced for the browser resource too.
		await assert.rejects(
			issueTokenForClient(srv, "browser-pkce", clientId, { resource: browserResource, scope: ["browser:access"], verifier: "x".repeat(43) }),
			/token exchange failed: 400/,
		);
		let replayStatus = 0;
		await issueTokenForClient(srv, "browser-replay", clientId, {
			resource: browserResource, scope: ["browser:access"], replayStatus: (status) => { replayStatus = status; },
		});
		assert.ok(replayStatus === 400 || replayStatus === 401, `a replayed browser authorization code answered ${replayStatus}`);

		// RFC 7009: revoking the browser access token must not revoke the RIGOR-X access token.
		const revoke = await fetch(`${base}/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: browser.accessToken, token_type_hint: "access_token", client_id: clientId }),
		});
		assert.equal(revoke.status, 200);
		assert.equal((await browserRpc(base, browser.accessToken, { jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 401, "the revoked browser token is refused");
		assert.equal((await mcp(base, core.accessToken, "tools/list")).status, 200, "revoking a browser token leaves the RIGOR-X token valid");
	} finally {
		await srv.shutdown("browser HTTP OAuth integration");
	}
});

test("enabled: provider secrets do not appear in startup logs or public responses", async () => {
	const secrets = ["hb-probe-secret", "proxy-user-probe", "proxy-pass-probe", "test-secret-not-real"];
	const logs: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
	console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
	let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;
	try {
		srv = await startTestServer({
			...BROWSER_ENV,
			HYPERBROWSER_API_KEY: "hb-probe-secret",
			HYPERBROWSER_PROXY_USERNAME: "proxy-user-probe",
			HYPERBROWSER_PROXY_PASSWORD: "proxy-pass-probe",
		});
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
	try {
		assert.ok(logs.some((line) => line.includes("rigorx_start")), "startup was logged");
		for (const secret of secrets) {
			assert.equal(logs.some((line) => line.includes(secret)), false, "a startup log line contains a configured secret");
		}
		const base = srv!.url;
		const responses = await Promise.all([
			fetch(`${base}/health`),
			fetch(`${base}/version`),
			fetch(`${base}/.well-known/oauth-authorization-server`),
			fetch(`${base}/.well-known/oauth-protected-resource/browser-mcp`),
			fetch(`${base}/browser-mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" }),
		]);
		const bodies = await Promise.all(responses.map((response) => response.text()));
		for (const secret of secrets) {
			assert.equal(bodies.some((body) => body.includes(secret)), false, "a public response contains a configured secret");
		}
	} finally {
		await srv?.shutdown("browser secret-leak check");
	}
});
