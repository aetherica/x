// Vercel ingress for the existing `browser` project. This is a proxy, not an MCP runtime:
// it forwards a fixed set of resource paths to the canonical Cloudflare and Render origins.
// Clients authorize directly with the upstream issuer; this handler never issues tokens and
// never accepts a user-supplied target.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

export const CLOUDFLARE_ORIGIN = "https://x.aetherica.workers.dev";
export const RENDER_ORIGIN = "https://x-8xah.onrender.com";
/** The one canonical OAuth issuer and core MCP resource. The ingress never issues tokens. */
export const CANONICAL_ISSUER = CLOUDFLARE_ORIGIN;
export const CANONICAL_CORE_RESOURCE = `${CLOUDFLARE_ORIGIN}/mcp`;
/** Render Browser MCP is a declared, gated secondary resource with its own issuer. */
export const BROWSER_MCP_ISSUER = RENDER_ORIGIN;
export const BROWSER_MCP_RESOURCE = `${RENDER_ORIGIN}/browser-mcp`;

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
// fetch decodes a compressed upstream body before we stream it on. Copying the upstream
// content-encoding would make a downstream client decode plain bytes again (for example
// "zstd: Unknown frame descriptor"), and content-length would describe the compressed size.
const DECODED_RESPONSE_HEADERS = new Set(["content-encoding", "content-length"]);
const HEALTH_PATHS = new Set(["/health", "/version"]);

export interface IngressOptions {
        /** Injected for tests; production uses the global fetch. */
        fetch?: typeof fetch;
        /** Maximum time for the health/version probes. */
        probeTimeoutMs?: number;
        /**
         * Probe the gated Render Browser MCP upstream as well. Off by default: Render Free sleeps
         * when idle, and a canonical /mcp request must not wake it. The identity workflow opts in.
         */
        probeRender?: boolean;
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
        // Ask for an uncompressed body so the proxy never has to re-frame one. The response
        // header filter below still covers upstreams that ignore this request.
        headers.set("accept-encoding", "identity");
        return headers;
}

function copyResponseHeaders(res: ServerResponse, upstream: Response): void {
        upstream.headers.forEach((value, name) => {
                const lower = name.toLowerCase();
                if (HOP_BY_HOP.has(lower) || DECODED_RESPONSE_HEADERS.has(lower)) return;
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

function releaseIdentity(): { commit_sha: string | null; tag: string | null } {
        const raw = (process.env.VERCEL_GIT_COMMIT_SHA ?? "").trim();
        return { commit_sha: raw || null, tag: raw ? raw.slice(0, 12) : null };
}

function renderProbeEnabled(options: IngressOptions): boolean {
        if (options.probeRender !== undefined) return options.probeRender;
        return (process.env.AETHERICA_INGRESS_PROBE_RENDER ?? "").trim().toLowerCase() === "true";
}

async function aggregate(fetchImpl: typeof fetch, timeoutMs: number, probeRender: boolean): Promise<{ status: number; body: unknown }> {
        const signal = AbortSignal.timeout(timeoutMs);
        const [cloudflareHealth, cloudflareVersion, renderHealth, renderVersion] = await Promise.all([
                probe(CLOUDFLARE_ORIGIN, "/health", fetchImpl, signal),
                probe(CLOUDFLARE_ORIGIN, "/version", fetchImpl, signal),
                ...(probeRender
                        ? [probe(RENDER_ORIGIN, "/health", fetchImpl, signal), probe(RENDER_ORIGIN, "/version", fetchImpl, signal)]
                        : [Promise.resolve(null), Promise.resolve(null)]),
        ]);
        const own = releaseIdentity();
        const canonicalOk = cloudflareHealth.ok && cloudflareVersion.ok;
        const cloudflareMatches = own.tag !== null && cloudflareVersion.version_tag === own.tag;
        const renderOk = renderHealth?.ok === true && renderVersion?.ok === true;
        const renderMatches = probeRender ? own.tag !== null && renderVersion?.version_tag === own.tag : null;
        // Green health is not synchronization. The identity claim requires every probed host to
        // answer healthy with the same 12-character commit tag as this Vercel deployment.
        const synchronized = canonicalOk && cloudflareMatches && (!probeRender || (renderOk && renderMatches === true));
        return {
                // The canonical ingress is usable while Cloudflare is healthy; the gated Render
                // Browser MCP resource cannot make canonical /mcp unavailable.
                status: canonicalOk ? 200 : 503,
                body: {
                        ok: canonicalOk,
                        role: "vercel-ingress",
                        commit_sha: own.commit_sha,
                        synchronized_runtime: false,
                        degraded: canonicalOk && probeRender && !renderOk,
                        all_probed_upstreams_ok: canonicalOk && (!probeRender || renderOk),
                        canonical: {
                                issuer: CANONICAL_ISSUER,
                                resource: CANONICAL_CORE_RESOURCE,
                                health: cloudflareHealth,
                                version: cloudflareVersion,
                                identity_matches: cloudflareMatches,
                        },
                        browser_mcp: {
                                status: "gated",
                                canonical: false,
                                issuer: BROWSER_MCP_ISSUER,
                                resource: BROWSER_MCP_RESOURCE,
                                runtime_synchronized: false,
                                probed: probeRender,
                                ...(probeRender ? { health: renderHealth, version: renderVersion, identity_matches: renderMatches } : {}),
                                note: "Render Browser MCP is a separate OAuth issuer/resource. Its owner state and browser sessions are not synchronized with Cloudflare.",
                        },
                        identity: {
                                source: "VERCEL_GIT_COMMIT_SHA",
                                commit_sha: own.commit_sha,
                                tag: own.tag,
                                synchronized,
                                scope: probeRender ? "canonical-and-gated-browser" : "canonical-only",
                                upstreams: {
                                        cloudflare: {
                                                origin: CLOUDFLARE_ORIGIN,
                                                health_ok: cloudflareHealth.ok,
                                                version_ok: cloudflareVersion.ok,
                                                version_tag: cloudflareVersion.version_tag,
                                                matches: cloudflareMatches,
                                        },
                                        render: probeRender
                                                ? {
                                                        origin: RENDER_ORIGIN,
                                                        role: "gated-browser-resource",
                                                        health_ok: renderHealth?.ok === true,
                                                        version_ok: renderVersion?.ok === true,
                                                        version_tag: renderVersion?.version_tag ?? null,
                                                        matches: renderMatches,
                                                }
                                                : { origin: RENDER_ORIGIN, role: "gated-browser-resource", probed: false },
                                },
                        },
                        upstreams: {
                                cloudflare: { origin: CLOUDFLARE_ORIGIN, health: cloudflareHealth, version: cloudflareVersion },
                                render: probeRender
                                        ? { origin: RENDER_ORIGIN, health: renderHealth, version: renderVersion }
                                        : { origin: RENDER_ORIGIN, probed: false },
                        },
                },
        };
}

/** Returns the Node/Vercel request handler. */
export function createIngressHandler(options: IngressOptions = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
        const fetchImpl = options.fetch ?? fetch;
        const timeoutMs = options.probeTimeoutMs ?? 5_000;
        const probeRender = renderProbeEnabled(options);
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
                        const result = await aggregate(fetchImpl, timeoutMs, probeRender);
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
