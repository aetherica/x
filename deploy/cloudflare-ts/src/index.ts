// RIGOR-X MCP server on Cloudflare Workers (TypeScript; one runtime dependency, Cloudflare's OAuth provider).
//
// - The Worker serves MCP over Streamable HTTP at /mcp (see mcp.ts).
// - Each owner's runs live in that owner's Durable Object (OwnerRuns), which runs
//   the engine on Durable Object SQLite. Stateless tools run in the Worker.
// - Authentication (WS31 phase P4): this Worker is also the OAuth authorization server
//   (@cloudflare/workers-oauth-provider: PKCE, Client ID Metadata Documents, dynamic client
//   registration, tokens bound to this /mcp resource). Users sign in with Google; the owner is
//   "google:<sub>". Every /mcp request needs a token: without one the answer is 401 with a
//   resource_metadata pointer, which is how MCP hosts discover sign-in. There is no static or
//   shared token: Claude Code, Claude, ChatGPT and scripts all sign in with OAuth. See auth.ts.
// - The application itself is platform-neutral (app.ts); this file binds it to Cloudflare. The
//   portable Node runtime (deploy/node) binds the same application to node:http and SQLite files.

import { DurableObject } from "cloudflare:workers";
import { DurableObjectRunStore } from "./store.ts";
import { EngineError, HostEngine, dispatch } from "./engine.ts";
import { limitsFromEnv, type LimitVars } from "./limits.ts";
import { MemoryStore } from "./memory.ts";
import { createApp, type AppEnv } from "./app.ts";
import { isSuspended } from "./index-helpers.ts";
import { createWorkerPg, requireHyperdrive, type HyperdriveBinding, type WorkerPg } from "./pg-worker.ts";
import { migrateLegacyOAuthKv, OAUTH_KV_MIGRATION_MARKER, type LegacyKv } from "./oauth-kv-migration.ts";
import { callBrowserGateway } from "../../../browser/hosted/gateway-client.ts";
import { isXrInternalDispatchSecretConfigured } from "./xr-internal-auth.ts";
import { XrInternalClient, type XrCapabilities } from "./xr-internal-client.ts";
import type { JsonObject } from "./text.ts";
export { isSuspended };

/** One handshake per service binding per isolate; a failed handshake is retried on the next call. */
const xrClients = new WeakMap<object, { client: XrInternalClient; capabilities: Promise<XrCapabilities> }>();

export interface Env extends AppEnv, LimitVars {
	OWNER_RUNS: DurableObjectNamespace<OwnerRuns>;
	/** Shared PostgreSQL (Supabase) through Cloudflare Hyperdrive; required for OAuth/account storage. */
	HYPERDRIVE?: HyperdriveBinding;
	/** Pre-migration Cloudflare KV namespace. Read once to seed the shared store, then never for auth. */
	LEGACY_OAUTH_KV?: KVNamespace;
	/** Worker version metadata (id, tag = commit SHA prefix set at deploy, timestamp). */
	CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
	BROWSER_GATEWAY_SECRET?: string;
	/** Private service binding to XR's internal-only vector-memory dispatcher. */
	XR_INTERNAL?: Fetcher;
	/** Shared X<->XR HMAC key for the private dispatch contract; provisioned out of band, never in Git. */
	XR_INTERNAL_DISPATCH_SECRET?: string;
	XR_MODEL_INFERENCE_ENABLED?: string;
	[key: string]: unknown;
}

let legacyMigration: Promise<void> | null = null;

/**
 * Seeds the shared OAuth KV from the legacy namespace once per isolate. The marker is committed in
 * Postgres in the same transaction as the copied keys; after that the legacy binding is ignored.
 * If the binding was already removed, the marker must exist, otherwise the Worker fails closed.
 */
function ensureLegacyOAuthKv(env: Env, pg: WorkerPg): Promise<void> {
	if (legacyMigration) return legacyMigration;
	legacyMigration = (async () => {
		if (env.LEGACY_OAUTH_KV) {
			const result = await pg.withConnection((db) => migrateLegacyOAuthKv(db, env.LEGACY_OAUTH_KV as unknown as LegacyKv));
			if (result.migrated) console.log(JSON.stringify({ evt: "rigorx_migration", kind: "oauth_kv_legacy", outcome: "migrated", copied: result.copied, expired: result.expired }));
			return;
		}
		if ((await pg.kv.get(OAUTH_KV_MIGRATION_MARKER, "text")) === null) {
			throw new Error("LEGACY_OAUTH_KV is not bound and the shared OAuth KV migration marker is absent");
		}
	})().catch((error) => {
		legacyMigration = null;
		throw error;
	});
	return legacyMigration;
}

export class OwnerRuns extends DurableObject<Env> {
	private readonly engine: HostEngine;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const store = new DurableObjectRunStore(ctx.storage.sql); // schema migrations and auxiliary tables
		this.engine = new HostEngine(store, {
			limits: limitsFromEnv(env),
			memory: new MemoryStore(ctx.storage.sql),
			// Each operation is one SQLite transaction: an operation that fails part-way changes nothing (audit finding C1).
			transaction: (fn) => ctx.storage.transactionSync(fn),
		});
	}

	call(ownerId: string, operation: string, payloadJson: string): string {
		return dispatch(this.engine, ownerId, operation, payloadJson);
	}
}

const app = createApp<Env>({
	// One Durable Object per owner, named by the SHA-256 of the owner ID.
	callOwner: (env, key, ownerId, operation, payloadJson) => env.OWNER_RUNS.get(env.OWNER_RUNS.idFromName(key)).call(ownerId, operation, payloadJson),
	version: (env) => env.CF_VERSION_METADATA,
	fetcher: (input, init) => fetch(input, init),
	browserGatewayEnabled: (env) => typeof env.BROWSER_GATEWAY_SECRET === "string" && new TextEncoder().encode(env.BROWSER_GATEWAY_SECRET).byteLength >= 32,
	browserCall: async (env, ownerId, tool, args) => await callBrowserGateway(env.BROWSER_GATEWAY_SECRET ?? "", ownerId, tool, args as Record<string, unknown>) as unknown as JsonObject,
	modelInferenceEnabled: (env) => env.XR_MODEL_INFERENCE_ENABLED === "true" && Boolean(env.XR_INTERNAL) && isXrInternalDispatchSecretConfigured(env.XR_INTERNAL_DISPATCH_SECRET),
	modelInferenceCall: async (env, ownerId, args) => {
		if (env.XR_MODEL_INFERENCE_ENABLED !== "true" || !env.XR_INTERNAL || !isXrInternalDispatchSecretConfigured(env.XR_INTERNAL_DISPATCH_SECRET)) throw new EngineError("Private XR model inference is not enabled", "MODEL_INFERENCE_UNAVAILABLE");
		const service = env.XR_INTERNAL;
		const existing = xrClients.get(service);
		const client = existing?.client ?? new XrInternalClient(service, env.XR_INTERNAL_DISPATCH_SECRET);
		const capabilities = existing?.capabilities ?? client.capabilities();
		xrClients.set(service, { client, capabilities });
		try {
			const caps = await capabilities;
			if (!caps.model_inference) throw new EngineError("Private XR runtime does not offer model inference", "MODEL_INFERENCE_UNAVAILABLE");
			return await client.dispatch(ownerId, "model_infer", args);
		} catch (e) {
			xrClients.delete(service);
			if (e instanceof EngineError) throw e;
			throw new EngineError("Private XR model inference is unavailable", "MODEL_INFERENCE_UNAVAILABLE");
		}
	},
	vectorMemoryAvailable: (env) =>
		env.XR_VECTOR_MEMORY_ENABLED === "true" &&
		Boolean(env.XR_INTERNAL) &&
		isXrInternalDispatchSecretConfigured(env.XR_INTERNAL_DISPATCH_SECRET),
	vectorMemoryCall: async (env, ownerId, operation, args) => {
		if (!env.XR_INTERNAL || !isXrInternalDispatchSecretConfigured(env.XR_INTERNAL_DISPATCH_SECRET)) {
			throw new EngineError("Private XR runtime is not configured", "VECTOR_MEMORY_UNAVAILABLE");
		}
		const service = env.XR_INTERNAL;
		const existing = xrClients.get(service);
		const client = existing?.client ?? new XrInternalClient(service, env.XR_INTERNAL_DISPATCH_SECRET);
		const capabilities = existing?.capabilities ?? client.capabilities();
		xrClients.set(service, { client, capabilities });
		try {
			const caps = await capabilities;
			if (!caps.vector_memory) throw new EngineError("Private XR runtime does not offer vector memory", "VECTOR_MEMORY_UNAVAILABLE");
			return await client.dispatch(ownerId, operation, args);
		} catch (e) {
			xrClients.delete(service);
			if (e instanceof EngineError) throw e;
			throw new EngineError("Private XR runtime is unavailable", "VECTOR_MEMORY_UNAVAILABLE");
		}
	},
});

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		let connectionString: string;
		try {
			connectionString = requireHyperdrive(env);
		} catch {
			return Response.json({ error: "storage_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
		}
		const pg = createWorkerPg(connectionString);
		try {
			await ensureLegacyOAuthKv(env, pg);
		} catch (error) {
			console.error(JSON.stringify({ evt: "rigorx_error", where: "oauth_kv_migration", error: error instanceof Error ? error.name : "error" }));
			await pg.close();
			return Response.json({ error: "storage_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
		}
		// OAuth clients/grants/tokens/sessions and the account registry come from the shared
		// Postgres store. The legacy OAUTH_KV and D1 bindings stay declared for rollback only.
		const routedEnv = Object.assign(Object.create(env), { OAUTH_KV: pg.kv as unknown as KVNamespace, ACCOUNTS_DB: pg.accounts }) as Env;
		try {
			const response = await app.fetch(request, routedEnv, ctx);
			ctx.waitUntil(pg.close());
			return response;
		} catch (error) {
			await pg.close();
			throw error;
		}
	},
} satisfies ExportedHandler<Env>;
