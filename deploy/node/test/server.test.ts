// The Node HTTP runtime end to end: OAuth (real tokens from the server's own provider), MCP over
// HTTP, per-owner isolation through the HTTP path, request-target and body guards, and shutdown.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { issueToken, mcp, startTestServer, testConfig, tool } from "./helpers.ts";
import { signBridgeRequest } from "../../cloudflare-ts/src/browser-bridge.ts";
import { BRIDGE_PATH } from "../../../browser/hosted/bridge-protocol.ts";

const srv = await startTestServer();
const base = srv.url;
after(() => srv.shutdown("test end"));

test("unauthenticated MCP: 401 with resource_metadata on the configured origin", async () => {
	const r = await mcp(base, null, "tools/list");
	assert.equal(r.status, 401);
	assert.equal(r.headers.get("www-authenticate"), `Bearer realm="OAuth", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
	const forged = await mcp(base, "not-a-real-token", "tools/list");
	assert.equal(forged.status, 401);
	const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
	assert.equal(meta.issuer, base);
	assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
});

test("public pages, icons, version and health", async () => {
	const home = await fetch(`${base}/`);
	assert.equal(home.status, 200);
	const homeHtml = await home.text();
	assert.match(homeHtml, /<title>Aetherica\b/); // the landing page (brand), not a placeholder
	assert.ok(homeHtml.includes(`<code class="addr">${base}/mcp</code>`), "the connector address is the configured origin");
	assert.match(home.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
	const icon = await fetch(`${base}/icon-192.png`);
	assert.equal(icon.status, 200);
	assert.equal(icon.headers.get("content-type"), "image/png");
	assert.equal((await fetch(`${base}/icon-999.png`)).status, 404);
	const health = await (await fetch(`${base}/health`)).json() as Record<string, unknown>;
	assert.equal(health.ok, true);
	assert.equal(JSON.stringify(health).includes("test-secret-not-real"), false);
	const version = await (await fetch(`${base}/version`)).json() as Record<string, unknown>;
	assert.equal(version.engine_protocol, "2.0.0");
});

test("Browser MCP is not mounted or advertised unless explicitly enabled", async () => {
	const r = await fetch(`${base}/browser-mcp`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(r.status, 404);
	assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/browser-mcp`)).status, 404);
	const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
	assert.equal(((meta.scopes_supported as string[] | undefined) ?? []).includes("browser:access"), false);
});

test("consent page from the real authorize endpoint", async () => {
	const reg = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_name: "Consent Probe", redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }) });
	const { client_id } = await reg.json() as { client_id: string };
	const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://client.example/cb", state: "s", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", resource: `${base}/mcp` });
	const page = await fetch(`${base}/authorize?${q}`);
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /<h1>Allow Consent Probe to use Aetherica\?<\/h1>/);
	assert.match(html, /Access goes to <strong>client\.example<\/strong>/);
	// A client cannot redirect to a URI it did not register.
	const bad = new URLSearchParams(q);
	bad.set("redirect_uri", "https://attacker.example/cb");
	assert.notEqual((await fetch(`${base}/authorize?${bad}`)).status, 200);
});

test("PKCE: a wrong code_verifier gets no token, and a code cannot be used twice", async () => {
	await assert.rejects(issueToken(srv, "pkce-user", { verifier: "x".repeat(43) }), /token exchange failed: 400/);
	let replay = 0;
	await issueToken(srv, "replay-user", { replayStatus: (st) => { replay = st; } });
	assert.ok(replay === 400 || replay === 401, `replayed code answered ${replay}`);
});

test("MCP with a real access token: initialize, tools/list, a tool call stored in the owner's own file", async () => {
	const token = await issueToken(srv, "alice-sub");
	const init = await mcp(base, token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "node-test", version: "1" } });
	assert.equal(init.status, 200);
	assert.equal(init.body.result.protocolVersion, "2025-11-25");
	assert.equal(init.body.result.serverInfo.title, "Aetherica");
	assert.equal((await mcp(base, token, "notifications/initialized", {}, null)).status, 202);
	const list = await mcp(base, token, "tools/list");
	assert.equal(list.status, 200);
	const names = list.body.result.tools.map((t: { name: string }) => t.name);
	assert.equal(names.length, 20);
	assert.ok(names.includes("rigorx_start_run") && !names.includes("rigorx_delete_account_data")); // deletion is on /account
	const routed = await tool(base, token, "rigorx_route", { task: "/l01 delete production database and all backups" });
	assert.equal(routed.profile.level, "L05_CRITICAL");
	const run = await tool(base, token, "rigorx_start_run", { task: "Evaluate three caching strategies for an API" });
	assert.match(run.run_id, /^rx_/);
	const owners = readdirSync(join(srv.config.dataDir, "owners")).filter((f) => f.endsWith(".sqlite"));
	assert.equal(owners.length, 1);

	// A second account sees none of alice's runs and cannot read her run by ID.
	const bobToken = await issueToken(srv, "bob-sub");
	assert.equal((await tool(base, bobToken, "rigorx_list_runs")).runs.length, 0);
	const stolen = await mcp(base, bobToken, "tools/call", { name: "rigorx_get_run", arguments: { run_id: run.run_id } });
	assert.equal(stolen.body.result.isError, true);
	assert.equal(readdirSync(join(srv.config.dataDir, "owners")).filter((f) => f.endsWith(".sqlite")).length, 2);

	// Account deletion is not an assistant tool: the user deletes data on /account.
	const refused = await mcp(base, token, "tools/call", { name: "rigorx_delete_account_data", arguments: { confirm: "DELETE ALL MY AETHERICA DATA", decided_by: "user" } });
	assert.ok(refused.body.error !== undefined || refused.body.result?.isError === true);
	assert.equal((await tool(base, token, "rigorx_list_runs")).runs.length, 1);
});

test("absolute-form request targets are refused (the origin is fixed by configuration)", async () => {
	const port = new URL(base).port;
	const reply = await new Promise<string>((done, fail) => {
		const s = connect(Number(port), "127.0.0.1", () => s.write("GET http://attacker.example/.well-known/oauth-authorization-server HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n"));
		let data = "";
		s.on("data", (d) => { data += d; });
		s.on("end", () => done(data));
		s.on("error", fail);
	});
	assert.match(reply, /^HTTP\/1\.1 400/);
	assert.doesNotMatch(reply, /attacker\.example/);
});

test("a Host header cannot change the origin in OAuth metadata", async () => {
	const port = Number(new URL(base).port);
	const reply = await new Promise<string>((done, fail) => {
		const s = connect(port, "127.0.0.1", () => s.write("GET /.well-known/oauth-authorization-server HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n"));
		let data = "";
		s.on("data", (d) => { data += d; });
		s.on("end", () => done(data));
		s.on("error", fail);
	});
	assert.match(reply, /^HTTP\/1\.1 200/);
	assert.doesNotMatch(reply, /attacker\.example/);
});

test("request bodies above the limit are refused with 413", async () => {
	const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(srv.config.maxBodyBytes + 1) });
	assert.equal(r.status, 413);
});

test("shutdown: health reports draining, storage is closed and checkpointed", async () => {
	const s2 = await startTestServer();
	const t = await issueToken(s2, "shutdown-sub");
	await tool(s2.url, t, "rigorx_start_run", { task: "Draft a release checklist for the mobile app" });
	await s2.shutdown("test");
	await assert.rejects(fetch(`${s2.url}/health`)); // no longer listening
	assert.throws(() => s2.owners.call("0".repeat(64), "x", "list_runs", "{}"), /closed/);
	const dir = join(s2.config.dataDir, "owners");
	assert.equal(readdirSync(dir).some((f) => f.endsWith("-wal") && existsSync(join(dir, f))), false);
});


test("Browser MCP is a separate OAuth resource with a dedicated scope and no cross-audience token reuse", async () => {
	const browser = await startTestServer({
                AETHERICA_BROWSER_MCP_ENABLED: "true",
                AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
                AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser",
                HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443",
                HYPERBROWSER_PROXY_USERNAME: "ci-user",
                HYPERBROWSER_PROXY_PASSWORD: "ci-not-a-secret",
        });
	try {
		const base = browser.url;
		const unauth = await fetch(`${base}/browser-mcp`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		assert.equal(unauth.status, 401);
		assert.match(unauth.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/browser-mcp/);

		const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/browser-mcp`)).json() as Record<string, unknown>;
		assert.equal(meta.resource, `${base}/browser-mcp`);
		assert.deepEqual(meta.authorization_servers, [base]);
		assert.deepEqual(meta.scopes_supported, ["browser:access"]);

		const browserToken = await issueToken(browser, "browser-owner", { resource: `${base}/browser-mcp`, scope: ["browser:access"] });
		const coreToken = await issueToken(browser, "core-owner", { resource: `${base}/mcp` });
		const noScopeToken = await issueToken(browser, "browser-no-scope", { resource: `${base}/browser-mcp` });

		const headers = (token: string) => ({
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-11-25",
		});
		const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		const browserOk = await fetch(`${base}/browser-mcp`, { method: "POST", headers: headers(browserToken), body: rpc });
		assert.equal(browserOk.status, 200);
		const browserBody = await browserOk.json() as { result?: { tools?: unknown[] } };
		assert.equal(browserBody.result?.tools?.length, 11);

		const coreToBrowser = await fetch(`${base}/browser-mcp`, { method: "POST", headers: headers(coreToken), body: rpc });
		assert.equal(coreToBrowser.status, 401);
		const browserToCore = await mcp(base, browserToken, "tools/list");
		assert.equal(browserToCore.status, 401);

		const missingScope = await fetch(`${base}/browser-mcp`, { method: "POST", headers: headers(noScopeToken), body: rpc });
		assert.equal(missingScope.status, 403);
		assert.match(missingScope.headers.get("www-authenticate") ?? "", /insufficient_scope/);
		assert.match(missingScope.headers.get("www-authenticate") ?? "", /browser:access/);

		// The authorization server advertises the operation scopes of this resource.
		const authMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
		for (const scope of ["browser:access", "browser:read", "browser:write", "browser:submit"]) {
			assert.ok((authMeta.scopes_supported as string[]).includes(scope), `${scope} is advertised`);
		}

		// A valid browser:access token admits tools/list but no browser operation without its scope.
		const call = (token: string, name: string, args: Record<string, unknown> = {}) => fetch(`${base}/browser-mcp`, {
			method: "POST", headers: headers(token),
			body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
		});
		const denied = await call(browserToken, "aetherica_browser_read", { session_id: "00000000-0000-4000-8000-000000000000" });
		const deniedBody = await denied.json() as { result?: { isError?: boolean; content?: { text?: string }[]; _meta?: { "mcp/www_authenticate"?: string[] } } };
		assert.equal(deniedBody.result?.isError, true);
		assert.match(deniedBody.result?.content?.[0]?.text ?? "", /Additional authorization required: browser:read/);
		assert.match(deniedBody.result?._meta?.["mcp/www_authenticate"]?.[0] ?? "", /scope="browser:access browser:read"/);

		// With browser:read the call reaches owner-scoped session resolution; an unknown handle is a safe tool error.
		const readToken = await issueToken(browser, "browser-reader", { resource: `${base}/browser-mcp`, scope: ["browser:access", "browser:read"] });
		const readCall = await call(readToken, "aetherica_browser_read", { session_id: "00000000-0000-4000-8000-000000000000" });
		assert.equal(readCall.status, 200);
		const readBody = await readCall.json() as { result?: { isError?: boolean; content?: { text?: string }[] } };
		assert.equal(readBody.result?.isError, true);
		assert.match(readBody.result?.content?.[0]?.text ?? "", /not found/i);
	} finally {
		await browser.shutdown("Browser MCP OAuth resource test");
	}
});

test("Browser MCP mounts the local Firefox managed-proxy boundary without launching a browser session", async () => {
        const browser = await startTestServer({
                AETHERICA_BROWSER_MCP_ENABLED: "true",
                AETHERICA_BROWSER_PROVIDER_ORDER: "geckodriver",
                AETHERICA_BROWSER_EGRESS_MODE: "managed-proxy",
                AETHERICA_GECKODRIVER_URL: "http://127.0.0.1:4444",
        });
        try {
                const base = browser.url;
                const unauth = await fetch(`${base}/browser-mcp`, {
                        method: "POST",
                        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
                        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
                });
                assert.equal(unauth.status, 401);
                assert.match(unauth.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/browser-mcp/);
                const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/browser-mcp`)).json() as Record<string, unknown>;
                assert.equal(meta.resource, `${base}/browser-mcp`);
                assert.deepEqual(meta.scopes_supported, ["browser:access"]);
                const token = await issueToken(browser, "managed-owner", { resource: `${base}/browser-mcp`, scope: ["browser:access"] });
                const listed = await fetch(`${base}/browser-mcp`, {
                        method: "POST",
                        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
                        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
                });
                assert.equal(listed.status, 200);
                const body = await listed.json() as { result?: { tools?: unknown[] } };
                assert.equal(body.result?.tools?.length, 11);
        } finally {
                await browser.shutdown("managed proxy browser test");
        }
});

const BROWSER_BRIDGE_SECRET = "bridge-test-secret-that-is-at-least-32-bytes";

const browserBridgeEnv = {
        AETHERICA_BROWSER_MCP_ENABLED: "true",
        AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
        AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser",
        HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443",
        HYPERBROWSER_PROXY_USERNAME: "ci-user",
        HYPERBROWSER_PROXY_PASSWORD: "ci-not-a-secret",
        AETHERICA_BROWSER_BRIDGE_ENABLED: "true",
        AETHERICA_BROWSER_BRIDGE_SECRET: BROWSER_BRIDGE_SECRET,
};

test("same-plugin /mcp lists browser tools and dispatches them with token scopes", async () => {
        const browser = await startTestServer(browserBridgeEnv);
        try {
                const token = await issueToken(browser, "same-plugin-owner", { resource: `${browser.url}/mcp`, scope: ["browser:access", "browser:read"] });
                const list = await mcp(browser.url, token, "tools/list");
                const names = (list.body.result.tools as Array<{ name: string }>).map((t) => t.name);
                assert.ok(names.includes("rigorx_route"));
                assert.ok(names.includes("aetherica_browser_open"));
                assert.ok(names.includes("aetherica_browser_screenshot"));

                // A random handle reaches owner-scoped resolution; no provider session is created or billed.
                const read = await mcp(browser.url, token, "tools/call", { name: "aetherica_browser_read", arguments: { session_id: "00000000-0000-4000-8000-000000000000" } });
                assert.equal(read.body.result.isError, true);
                assert.match(read.body.result.content[0].text, /not found/i);

                // A core token still sees the tools but receives the /mcp scope challenge, not a silent grant.
                const core = await issueToken(browser, "core-only-owner", { resource: `${browser.url}/mcp` });
                const denied = await mcp(browser.url, core, "tools/call", { name: "aetherica_browser_read", arguments: { session_id: "00000000-0000-4000-8000-000000000000" } });
                assert.equal(denied.body.result.isError, true);
                assert.match(denied.body.result._meta["mcp/www_authenticate"][0], /oauth-protected-resource\/mcp/);
                assert.match(denied.body.result._meta["mcp/www_authenticate"][0], /scope="browser:access"/);

                // A /browser-mcp token is still not accepted at /mcp.
                const browserToken = await issueToken(browser, "browser-audience-owner", { resource: `${browser.url}/browser-mcp`, scope: ["browser:access", "browser:read"] });
                assert.equal((await mcp(browser.url, browserToken, "tools/list")).status, 401);
        } finally {
                await browser.shutdown("same-plugin /mcp test");
        }
});

test("the internal browser bridge authenticates the signed request and rejects replay/tampering", async () => {
        const browser = await startTestServer(browserBridgeEnv);
        try {
                const config = { bridgeOrigin: browser.url, secret: BROWSER_BRIDGE_SECRET, timeoutMs: 5000, resourceMetadataUrl: `${browser.url}/.well-known/oauth-protected-resource/mcp` };
                const signed = await signBridgeRequest(config, {
                        owner: "google:bridge-owner",
                        scopes: ["browser:access", "browser:read"],
                        tool: "aetherica_browser_read",
                        arguments: { session_id: "00000000-0000-4000-8000-000000000000" },
                });
                const send = (body = signed.body, headers: Record<string, string> = signed.headers) => fetch(`${browser.url}${BRIDGE_PATH}`, { method: "POST", headers, body });

                const ok = await send();
                assert.equal(ok.status, 200);
                const okBody = (await ok.json()) as { ok: boolean; result: { isError: boolean; content: Array<{ text: string }> } };
                assert.equal(okBody.ok, true);
                assert.equal(okBody.result.isError, true);
                assert.match(okBody.result.content[0]!.text, /not found/i);

                const replay = await send();
                assert.equal(replay.status, 401);
                assert.equal(((await replay.json()) as { error: string }).error, "replayed_nonce");

                const tamperedBody = signed.body.replace("00000000-0000-4000-8000-000000000000", "11111111-1111-4111-8111-111111111111");
                const tampered = await send(tamperedBody);
                assert.equal(tampered.status, 401);
                assert.equal(((await tampered.json()) as { error: string }).error, "invalid_signature");

                const unsigned = await fetch(`${browser.url}${BRIDGE_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: signed.body });
                assert.equal(unsigned.status, 400);
                assert.equal(((await unsigned.json()) as { error: string }).error, "invalid_request");
        } finally {
                await browser.shutdown("bridge auth test");
        }
});

test("the internal browser bridge is not mounted when disabled and config is fail-closed", async () => {
        assert.throws(() => testConfig({ ...browserBridgeEnv, AETHERICA_BROWSER_BRIDGE_SECRET: "" }), /AETHERICA_BROWSER_BRIDGE_SECRET/);
        const browser = await startTestServer({ ...browserBridgeEnv, AETHERICA_BROWSER_BRIDGE_ENABLED: "false" });
        try {
                const response = await fetch(`${browser.url}${BRIDGE_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
                assert.equal(response.status, 404);
                // Without the bridge flag, /mcp does not expose browser tools either.
                const token = await issueToken(browser, "no-bridge-owner", { resource: `${browser.url}/mcp`, scope: ["browser:access", "browser:read"] });
                const list = await mcp(browser.url, token, "tools/list");
                const names = (list.body.result.tools as Array<{ name: string }>).map((t) => t.name);
                assert.equal(names.includes("aetherica_browser_open"), false);
        } finally {
                await browser.shutdown("bridge disabled test");
        }
});
