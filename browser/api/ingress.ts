// Vercel ingress for the existing `browser` project. This is a proxy, not an MCP runtime:
// it forwards a fixed set of resource paths to the canonical Cloudflare and Render origins.
// Clients authorize directly with the upstream issuer; this handler never issues tokens and
// never accepts a user-supplied target.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

export const CLOUDFLARE_ORIGIN = "https://x.aetherica.workers.dev";
export const RENDER_ORIGIN = "https://x-8xah.onrender.com";

const MCP_METHODS = new Set(["POST", "GET", "DELETE", "OPTIONS"]);
const METADATA_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type Route = { origin: string; path: string; methods: Set<string> };
const ROUTES = new Map<string, Route>([
        ["/mcp", { origin: CLOUDFLARE_ORIGIN, path: "/mcp", methods: MCP_METHODS }],
        ["/.well-known/oauth-protected-resource/mcp", { origin: CLOUDFLARE_ORIGIN, path: "/.well-known/oauth-protected-resource/mcp", methods: METADATA_METHODS }],
        ["/browser-mcp", { origin: RENDER_ORIGIN, path: "/browser-mcp", methods: MCP_METHODS }],
        ["/.well-known/oauth-protected-resource/browser-mcp", { origin: RENDER_ORIGIN, path: "/.well-known/oauth-protected-resource/browser-mcp", methods: METADATA_METHODS }],
]);

// Only headers the MCP transport and OAuth resource request need. Cookies, host, forwarding
// metadata and hop-by-hop headers never cross the ingress.
const FORWARD_HEADERS = new Set([
        "authorization",
        "content-type",
        "accept",
        "mcp-protocol-version",
        "mcp-session-id",
        "last-event-id",
        "cache-control",
        "pragma",
]);
const HOP_BY_HOP = new Set([
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
        "transfer-encoding", "upgrade", "host", "cookie", "set-cookie", "forwarded", "via",
]);
const HEALTH_PATHS = new Set(["/health", "/version"]);

export interface IngressOptions {
        /** Injected for tests; production uses the global fetch. */
        fetch?: typeof fetch;
        /** Maximum time for the two health/version probes. */
        probeTimeoutMs?: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown, head = false): void {
        const text = JSON.stringify(body);
        res.writeHead(status, {
                "content-type": "application/json; charset=utf-8",
                "content-length": String(Buffer.byteLength(text)),
                "cache-control": "no-store",
        });
        res.end(head ? undefined : text);
}

function upstreamHeaders(req: IncomingMessage): Headers {
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
                if (value === undefined || !FORWARD_HEADERS.has(name.toLowerCase())) continue;
                if (Array.isArray(value)) for (const item of value) headers.append(name, item);
                else headers.set(name, value);
        }
        return headers;
}

function copyResponseHeaders(res: ServerResponse, upstream: Response): void {
        upstream.headers.forEach((value, name) => {
                if (HOP_BY_HOP.has(name.toLowerCase())) return;
                res.setHeader(name, value);
        });
}

async function proxy(req: IncomingMessage, res: ServerResponse, route: Route, url: URL, fetchImpl: typeof fetch): Promise<void> {
        if (!route.methods.has(req.method ?? "GET")) {
                res.writeHead(405, { allow: [...route.methods].join(", "), "cache-control": "no-store" }).end();
                return;
        }
        const target = new URL(route.path + url.search, route.origin);
        const body = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS"
                ? null
                : Readable.toWeb(req) as ReadableStream;
        let upstream: Response;
        try {
                upstream = await fetchImpl(target, {
                        method: req.method,
                        headers: upstreamHeaders(req),
                        ...(body ? { body, duplex: "half" } : {}),
                        redirect: "manual",
                } as RequestInit);
        } catch {
                sendJson(res, 502, { error: "upstream_unavailable" });
                return;
        }
        res.statusCode = upstream.status;
        if (upstream.statusText) res.statusMessage = upstream.statusText;
        copyResponseHeaders(res, upstream);
        if (req.method === "HEAD" || !upstream.body) {
                res.end();
                return;
        }
        const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
        res.on("close", () => stream.destroy());
        stream.on("error", () => { res.destroy(); });
        stream.pipe(res);
}

interface Probe {
        status: number;
        ok: boolean;
        version_tag: string | null;
}

async function probe(origin: string, path: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Probe> {
        try {
                const response = await fetchImpl(`${origin}${path}`, { headers: { accept: "application/json" }, redirect: "manual", signal });
                let version_tag: string | null = null;
                if (response.ok) {
                        try {
                                const body = await response.json() as Record<string, unknown>;
                                const tag = body.worker_version_tag ?? body.version_tag ?? body.version ?? body.tag;
                                if (typeof tag === "string") version_tag = tag;
                        } catch {
                                // A non-JSON health body is still a status observation.
                        }
                }
                return { status: response.status, ok: response.ok, version_tag };
        } catch {
                return { status: 0, ok: false, version_tag: null };
        }
}

async function aggregate(fetchImpl: typeof fetch, timeoutMs: number): Promise<{ status: number; body: unknown }> {
        const signal = AbortSignal.timeout(timeoutMs);
        const [cloudflareHealth, cloudflareVersion, renderHealth, renderVersion] = await Promise.all([
                probe(CLOUDFLARE_ORIGIN, "/health", fetchImpl, signal),
                probe(CLOUDFLARE_ORIGIN, "/version", fetchImpl, signal),
                probe(RENDER_ORIGIN, "/health", fetchImpl, signal),
                probe(RENDER_ORIGIN, "/version", fetchImpl, signal),
        ]);
        const ok = cloudflareHealth.ok && renderHealth.ok;
        return {
                status: ok ? 200 : 503,
                body: {
                        ok,
                        role: "vercel-ingress",
                        commit_sha: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
                        synchronized_runtime: false,
                        upstreams: {
                                cloudflare: { origin: CLOUDFLARE_ORIGIN, health: cloudflareHealth, version: cloudflareVersion },
                                render: { origin: RENDER_ORIGIN, health: renderHealth, version: renderVersion },
                        },
                },
        };
}

/** Returns the Node/Vercel request handler. */
export function createIngressHandler(options: IngressOptions = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
        const fetchImpl = options.fetch ?? fetch;
        const timeoutMs = options.probeTimeoutMs ?? 5_000;
        return async (req, res) => {
                const raw = req.url ?? "";
                // Origin-form only. An absolute-form or network-path target could move the origin.
                if (!raw.startsWith("/") || raw.startsWith("//")) {
                        sendJson(res, 400, { error: "bad_request_target" });
                        return;
                }
                let url: URL;
                try {
                        url = new URL(raw, "https://vercel-ingress.invalid");
                } catch {
                        sendJson(res, 400, { error: "bad_request_target" });
                        return;
                }
                if (HEALTH_PATHS.has(url.pathname)) {
                        if (req.method !== "GET" && req.method !== "HEAD") {
                                res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" }).end();
                                return;
                        }
                        const result = await aggregate(fetchImpl, timeoutMs);
                        sendJson(res, result.status, result.body, req.method === "HEAD");
                        return;
                }
                const route = ROUTES.get(url.pathname);
                if (!route) {
                        sendJson(res, 404, { error: "not_found" });
                        return;
                }
                await proxy(req, res, route, url, fetchImpl);
        };
}

export default createIngressHandler();
