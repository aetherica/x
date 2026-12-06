// Vercel serverless adapter for the same application the Worker and deploy/node serve.
//
// Vercel's Node.js runtime calls a Web Standard `fetch(request)` handler from api/. The application
// (deploy/cloudflare-ts/src/app.ts) already has that shape; this module supplies the Node platform
// pieces: PostgreSQL storage, the guarded source fetcher, a writable /tmp cache, and a request URL
// rebuilt on PUBLIC_ORIGIN so the Host header can never move OAuth metadata or token audiences.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, type AppEnv, type Platform, type RequestContext } from "../cloudflare-ts/src/app.ts";
import { loadConfig, type NodeConfig } from "../node/config.ts";
import { createGuardedFetch } from "../node/guarded-fetch.ts";
import { openStorage, type KvStore, type OpenedStorage, type OwnerStore } from "../node/storage.ts";
import { storageErrorHint } from "../node/pg-config.ts";
import type { SqlDatabase } from "../cloudflare-ts/src/accounts.ts";
import { vercelEnv } from "./env.ts";

const PUBLIC_DIR = join(process.cwd(), "deploy/cloudflare-ts/public");
const STATIC_PATH = /^\/(icon-\d+\.png|favicon\.ico)$/;
const STATIC_TYPES: Record<string, string> = { png: "image/png", ico: "image/vnd.microsoft.icon" };

type VercelEnv = AppEnv & { OAUTH_KV: KvStore; ACCOUNTS_DB: SqlDatabase & { close?(): void } };

export interface VercelRuntime {
	config: NodeConfig;
	env: VercelEnv;
	app: ReturnType<typeof createApp<VercelEnv>>;
	kv: KvStore;
	owners: OwnerStore;
	pool: OpenedStorage["pool"];
	close(): Promise<void>;
}

function log(evt: string, fields: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ evt, ...fields }));
}

function staticFile(pathname: string): { body: Buffer; type: string } | null {
	const m = STATIC_PATH.exec(pathname);
	if (!m) return null;
	const file = join(PUBLIC_DIR, m[1]!);
	if (!existsSync(file)) return null;
	return { body: readFileSync(file), type: STATIC_TYPES[m[1]!.split(".").pop()!]! };
}

/** Builds the app once per function instance. */
export async function createVercelRuntime(source: NodeJS.ProcessEnv = process.env): Promise<VercelRuntime> {
	const config = loadConfig(vercelEnv(source));
	const opened = await openStorage(config);
	const platform: Platform<VercelEnv> = {
		callOwner: async (_env, key, ownerId, operation, payloadJson) => opened.owners.call(key, ownerId, operation, payloadJson),
		version: () => config.version,
		fetcher: createGuardedFetch(),
	};
	const app = createApp<VercelEnv>(platform);
	const env = { ...config.appVars, OAUTH_KV: opened.kv, ACCOUNTS_DB: opened.accounts } as unknown as VercelEnv;
	return {
		config, env, app, kv: opened.kv, owners: opened.owners, pool: opened.pool,
		async close() {
			opened.owners.close();
			opened.accounts.close?.();
			opened.kv.close();
			if (opened.pool) await opened.pool.end();
		},
	};
}

/**
 * The Vercel entry point. `context` is optional because Vercel's Web Standard handler currently
 * passes only the request; the OAuth provider does not rely on waitUntil here.
 */
export function createVercelHandler(options: { env?: NodeJS.ProcessEnv; runtime?: VercelRuntime } = {}) {
	let runtimePromise: Promise<VercelRuntime> | null = options.runtime ? Promise.resolve(options.runtime) : null;
	const runtime = (): Promise<VercelRuntime> => {
		if (!runtimePromise) {
			runtimePromise = createVercelRuntime(options.env).catch((e) => {
				runtimePromise = null; // let the next request retry after a transient failure
				throw e;
			});
		}
		return runtimePromise;
	};

	return {
		async fetch(request: Request, context?: { waitUntil?(promise: Promise<unknown>): void }): Promise<Response> {
			let state: VercelRuntime;
			try {
				state = await runtime();
			} catch (e) {
				const err = e as { code?: string; message?: string };
				const hint = storageErrorHint(e);
				log("rigorx_error", { where: "vercel_init", error: err?.message ?? String(e), ...(err?.code ? { code: err.code } : {}), ...(hint ? { hint } : {}) });
				return Response.json({ ok: false, error: "runtime initialization failed" }, { status: 503, headers: { "cache-control": "no-store" } });
			}

			const url = new URL(request.url);
			if (request.method === "GET" || request.method === "HEAD") {
				const file = staticFile(url.pathname);
				if (file) {
					return new Response(request.method === "HEAD" ? null : file.body, { status: 200, headers: { "content-type": file.type, "content-length": String(file.body.length), "cache-control": "public, max-age=86400" } });
				}
			}

			const declared = Number(request.headers.get("content-length") ?? "0");
			if (Number.isFinite(declared) && declared > state.config.maxBodyBytes) {
				return Response.json({ error: "request body too large" }, { status: 413, headers: { connection: "close" } });
			}

			const target = new URL(url.pathname + url.search, state.config.origin);
			const headers = new Headers(request.headers);
			headers.delete("host"); // the origin is configuration, never a request header
			const body = request.method === "GET" || request.method === "HEAD" ? null : request.body;
			const normalized = new Request(target, { method: request.method, headers, body, ...(body ? { duplex: "half" } : {}) } as RequestInit);

			const ctx: RequestContext = {
				waitUntil(promise) { context?.waitUntil?.(promise); },
				passThroughOnException() {},
			};
			try {
				return await state.app.fetch(normalized, state.env, ctx);
			} catch (e) {
				const err = e as { message?: string };
				log("rigorx_error", { where: "vercel_http", error: err?.message ?? String(e) });
				return Response.json({ error: "internal error" }, { status: 500 });
			}
		},
	};
}
