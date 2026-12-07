import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { createIngressHandler, CLOUDFLARE_ORIGIN, RENDER_ORIGIN } from "./ingress.ts";

type Call = { url: string; init?: RequestInit };
type Responder = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function recorder(respond: Responder): { fetch: typeof fetch; calls: Call[] } {
        const calls: Call[] = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                calls.push({ url, init });
                return respond(new URL(url), init);
        }) as typeof fetch;
        return { fetch: fetchImpl, calls };
}

async function withIngress(fetchImpl: typeof fetch, fn: (base: string, port: number) => Promise<void>): Promise<void> {
        const handler = createIngressHandler({ fetch: fetchImpl, probeTimeoutMs: 100 });
        const server = createServer((req, res) => {
                handler(req, res).catch(() => {
                        if (!res.headersSent) res.writeHead(500).end();
                        else res.destroy();
                });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("no address");
        try {
                await fn(`http://127.0.0.1:${address.port}`, address.port);
        } finally {
                await new Promise<void>((resolve) => server.close(() => resolve()));
        }
}

function raw(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
        return new Promise((resolve, reject) => {
                const req = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers }, (res) => {
                        let body = "";
                        res.setEncoding("utf8");
                        res.on("data", (chunk) => { body += chunk; });
                        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
                });
                req.on("error", reject);
                if (options.body) req.write(options.body);
                req.end();
        });
}

test("Vercel config routes non-API paths to the ingress and restores the request path", () => {
        const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
        assert.equal(config.framework, null);
        assert.equal(config.functions["api/*.ts"].maxDuration, 60);
        assert.equal(config.routes.length, 1);
        assert.equal(config.routes[0].dest, "/api/ingress");
        assert.deepEqual(config.routes[0].transforms, [{ type: "request.path", op: "set", args: "/$1" }]);
        assert.equal(config.rewrites, undefined);
});

test("routes the four fixed resource paths to their canonical upstreams", async () => {
        const { fetch, calls } = recorder(() => new Response("ok", { status: 200 }));
        await withIngress(fetch, async (base) => {
                for (const [path, origin] of [
                        ["/mcp", CLOUDFLARE_ORIGIN],
                        ["/.well-known/oauth-protected-resource/mcp", CLOUDFLARE_ORIGIN],
                        ["/browser-mcp", RENDER_ORIGIN],
                        ["/.well-known/oauth-protected-resource/browser-mcp", RENDER_ORIGIN],
                ]) {
                        const res = await fetchClient(`${base}${path}`);
                        assert.equal(res.status, 200, path);
                        assert.equal(calls.at(-1)?.url, `${origin}${path}`);
                }
                const res = await fetchClient(`${base}/mcp?mode=test`);
                assert.equal(res.status, 200);
                assert.equal(calls.at(-1)?.url, `${CLOUDFLARE_ORIGIN}/mcp?mode=test`);

                const options = await fetchClient(`${base}/mcp`, { method: "OPTIONS" });
                assert.equal(options.status, 200);
                assert.equal(calls.at(-1)?.url, `${CLOUDFLARE_ORIGIN}/mcp`);
        });
});

test("passes protected-resource metadata through unchanged", async () => {
        const metadata = JSON.stringify({
                resource: `${CLOUDFLARE_ORIGIN}/mcp`,
                authorization_servers: [CLOUDFLARE_ORIGIN],
        });
        const { fetch } = recorder(() => new Response(metadata, {
                status: 200,
                headers: { "content-type": "application/json", "cache-control": "max-age=60" },
        }));
        await withIngress(fetch, async (base) => {
                const res = await fetchClient(`${base}/.well-known/oauth-protected-resource/mcp`);
                assert.equal(res.status, 200);
                assert.equal(res.headers.get("content-type"), "application/json");
                assert.equal(res.headers.get("cache-control"), "max-age=60");
                assert.equal(await res.text(), metadata);
        });
});

test("rejects arbitrary paths and absolute-form targets without calling an upstream", async () => {
        const { fetch, calls } = recorder(() => new Response("should not be called", { status: 200 }));
        await withIngress(fetch, async (base, port) => {
                for (const path of ["/token", "/authorize", "/register", "/account", "/mcp/../token", "/browser-mcp/../token", "/mcp/extra"]) {
                        const res = await fetchClient(`${base}${path}`);
                        assert.equal(res.status, 404, path);
                }
                const networkPath = await raw(port, "//evil.example/mcp");
                assert.equal(networkPath.status, 400);
                const absolute = await raw(port, "http://evil.example/mcp");
                assert.equal(absolute.status, 400);
                assert.equal(calls.length, 0);
        });
});

test("a query cannot change the upstream origin", async () => {
        const { fetch, calls } = recorder(() => new Response("ok"));
        await withIngress(fetch, async (base) => {
                const res = await fetchClient(`${base}/mcp?target=https://evil.example`);
                assert.equal(res.status, 200);
                assert.equal(calls[0]?.url, `${CLOUDFLARE_ORIGIN}/mcp?target=https://evil.example`);
        });
});

test("forwards only allowlisted request headers and preserves the 401 challenge", async () => {
        const challenge = `Bearer realm="OAuth", resource_metadata="${CLOUDFLARE_ORIGIN}/.well-known/oauth-protected-resource/mcp"`;
        const { fetch, calls } = recorder(() => new Response("denied", {
                status: 401,
                headers: { "www-authenticate": challenge, "set-cookie": "secret=1", "x-upstream": "yes" },
        }));
        await withIngress(fetch, async (_base, port) => {
                const res = await raw(port, "/mcp", {
                        method: "POST",
                        headers: {
                                authorization: "Bearer test-token",
                                "content-type": "application/json",
                                accept: "application/json, text/event-stream",
                                "mcp-protocol-version": "2025-11-25",
                                "mcp-session-id": "session-1",
                                cookie: "session=secret",
                                connection: "keep-alive",
                                "x-forwarded-host": "evil.example",
                        },
                        body: "{}",
                });
                assert.equal(res.status, 401);
                assert.equal(res.headers["www-authenticate"], challenge);
                assert.equal(res.headers["set-cookie"], undefined);
                assert.equal(res.headers["x-upstream"], "yes");
                const forwarded = new Headers(calls[0]?.init?.headers);
                assert.equal(forwarded.get("authorization"), "Bearer test-token");
                assert.equal(forwarded.get("content-type"), "application/json");
                assert.equal(forwarded.get("accept"), "application/json, text/event-stream");
                assert.equal(forwarded.get("mcp-protocol-version"), "2025-11-25");
                assert.equal(forwarded.get("mcp-session-id"), "session-1");
                assert.equal(forwarded.get("cookie"), null);
                assert.equal(forwarded.get("host"), null);
                assert.equal(forwarded.get("connection"), null);
                assert.equal(forwarded.get("x-forwarded-host"), null);
        });
});

test("streams the request body and the response body", async () => {
        const seen: string[] = [];
        const { fetch } = recorder(async (_url, init) => {
                seen.push(await new Response(init?.body as ReadableStream).text());
                return new Response(new ReadableStream({
                        start(controller) {
                                controller.enqueue(new TextEncoder().encode("one"));
                                setTimeout(() => {
                                        controller.enqueue(new TextEncoder().encode("two"));
                                        controller.close();
                                }, 10);
                        },
                }), { status: 200, headers: { "content-type": "text/event-stream" } });
        });
        await withIngress(fetch, async (base) => {
                const res = await fetchClient(`${base}/mcp`, { method: "POST", body: "hello" });
                assert.equal(res.status, 200);
                assert.equal(res.headers.get("content-type"), "text/event-stream");
                const reader = res.body?.getReader();
                assert.ok(reader);
                let text = "";
                for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        text += new TextDecoder().decode(value);
                }
                assert.equal(text, "onetwo");
                assert.deepEqual(seen, ["hello"]);
        });
});

test("aggregates health and version tags without claiming runtime synchronization", async () => {
        const previousSha = process.env.VERCEL_GIT_COMMIT_SHA;
        process.env.VERCEL_GIT_COMMIT_SHA = "c".repeat(40);
        try {
                const { fetch, calls } = recorder((url) => {
                        const cloudflare = url.origin === CLOUDFLARE_ORIGIN;
                        const tag = cloudflare ? "cf-tag" : "render-tag";
                        if (url.pathname === "/health" || url.pathname === "/version") {
                                return Response.json({ ok: true, worker_version_tag: tag });
                        }
                        return new Response("unexpected", { status: 500 });
                });
                await withIngress(fetch, async (base) => {
                        const health = await fetchClient(`${base}/health`);
                        assert.equal(health.status, 200);
                        const body = await health.json() as any;
                        assert.equal(body.role, "vercel-ingress");
                        assert.equal(body.commit_sha, "c".repeat(40));
                        assert.equal(body.synchronized_runtime, false);
                        assert.equal(body.upstreams.cloudflare.health.version_tag, "cf-tag");
                        assert.equal(body.upstreams.render.health.version_tag, "render-tag");
                        assert.equal(calls.length, 4);

                        const version = await fetchClient(`${base}/version`);
                        assert.equal(version.status, 200);
                        const versionBody = await version.json() as any;
                        assert.equal(versionBody.commit_sha, "c".repeat(40));
                        assert.equal(versionBody.upstreams.cloudflare.version.version_tag, "cf-tag");
                });
        } finally {
                if (previousSha === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
                else process.env.VERCEL_GIT_COMMIT_SHA = previousSha;
        }
});

test("reports a null ingress commit when Vercel does not provide one", async () => {
        const previousSha = process.env.VERCEL_GIT_COMMIT_SHA;
        delete process.env.VERCEL_GIT_COMMIT_SHA;
        try {
                const { fetch } = recorder(() => Response.json({ ok: true, worker_version_tag: "tag" }));
                await withIngress(fetch, async (base) => {
                        const body = await (await fetchClient(`${base}/health`)).json() as any;
                        assert.equal(body.commit_sha, null);
                        assert.equal(body.synchronized_runtime, false);
                });
        } finally {
                if (previousSha !== undefined) process.env.VERCEL_GIT_COMMIT_SHA = previousSha;
        }
});

test("reports upstream failure in aggregated health", async () => {
        const { fetch } = recorder((url) => {
                if (url.origin === RENDER_ORIGIN) throw new Error("offline");
                return Response.json({ ok: true, worker_version_tag: "cf-tag" });
        });
        await withIngress(fetch, async (base) => {
                const res = await fetchClient(`${base}/health`);
                assert.equal(res.status, 503);
                const body = await res.json() as any;
                assert.equal(body.ok, false);
                assert.equal(body.upstreams.render.health.status, 0);
        });
});

test("rejects unsupported methods before calling an upstream", async () => {
        const { fetch, calls } = recorder(() => new Response("ok"));
        await withIngress(fetch, async (_base, port) => {
                assert.equal((await raw(port, "/mcp", { method: "PUT" })).status, 405);
                assert.equal((await raw(port, "/.well-known/oauth-protected-resource/mcp", { method: "POST" })).status, 405);
                assert.equal((await raw(port, "/health", { method: "POST" })).status, 405);
                assert.equal(calls.length, 0);
        });
});

function fetchClient(input: string, init?: RequestInit): Promise<Response> {
        return globalThis.fetch(input, init);
}
