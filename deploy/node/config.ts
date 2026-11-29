// Startup configuration for the Node runtime: read once from the environment, validated before the
// server listens. Invalid configuration stops the process with a message naming the variable; no
// secret value is ever printed.
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { policyFromEnv } from "../cloudflare-ts/src/resilience.ts";
import { DatabaseConfigError, parseDatabaseSettings, type DatabaseSettings } from "./pg-config.ts";

export interface BrowserMcpEnvironment {
	STEEL_API_KEY?: string;
	STEEL_PROJECT_ID?: string;
	HYPERBROWSER_API_KEY?: string;
	BROWSERBASE_API_KEY?: string;
	BROWSERBASE_PROJECT_ID?: string;
	HYPERBROWSER_PROXY_SERVER?: string;
	HYPERBROWSER_PROXY_USERNAME?: string;
	HYPERBROWSER_PROXY_PASSWORD?: string;
	AETHERICA_BROWSER_PROVIDER_ORDER?: string;
	AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER?: string;
	AETHERICA_BROWSER_DAILY_MINUTES?: string;
	AETHERICA_BROWSER_SESSION_TTL_SECONDS?: string;
	AETHERICA_BROWSER_ACTION_TIMEOUT_MS?: string;
	AETHERICA_BROWSER_RECONCILE_INTERVAL_MS?: string;
	AETHERICA_BROWSER_ARTIFACT_RETENTION_MS?: string;
	AETHERICA_BROWSER_PROVIDER_EGRESS?: string;
}
export interface BrowserMcpSettings {
	enabled: boolean;
	/** The browser session store is single-process SQLite; only 1 is accepted. */
	replicas: number;
	env: BrowserMcpEnvironment;
}

export interface NodeConfig {
	/** The public origin clients use (scheme://host[:port]); every request URL and OAuth URL is built on it. */
	origin: string;
	host: string;
	port: number;
	dataDir: string;
	shutdownGraceMs: number;
	/** Largest request body accepted (bytes); MCP itself caps messages at 1 MiB. */
	maxBodyBytes: number;
	production: boolean;
	version: { id: string; tag: string; timestamp: string };
	/** The variables the application reads (Google client, RIGORX_* limits and policy); nothing else from the process environment. */
	appVars: Record<string, string>;
	/** Where accounts' data and OAuth records live: SQLite files in DATA_DIR, or PostgreSQL (STORAGE=postgres). */
	storage: StorageSettings;
	/** DL04 dark-web layer: Tor SOCKS5h egress (socks5h://127.0.0.1:9050), or null when not configured. */
	torSocksUrl: string | null;
	/** Hosted Browser MCP is opt-in and disabled on existing deployments. */
	browserMcp: BrowserMcpSettings;
	warnings: string[];
}

export type StorageSettings =
	| { kind: "sqlite" }
	| {
		kind: "postgres";
		db: DatabaseSettings;
		/** HMAC key for owner storage keys (never logged); see README for rotation. */
		ownerKeySecret: string;
		previousOwnerKeySecret?: string;
		maxSnapshotBytes: number;
		maxAttempts: number;
	};

export class ConfigError extends Error {}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
	return n;
}

/** Bounds accepted by the hosted Browser service; startup refuses values it would reject later. */
const BROWSER_LIFECYCLE_BOUNDS: Array<[string, number, number, number]> = [
	["AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER", 3, 1, 10],
	["AETHERICA_BROWSER_DAILY_MINUTES", 10, 1, 1440],
	["AETHERICA_BROWSER_SESSION_TTL_SECONDS", 900, 60, 86_400],
	["AETHERICA_BROWSER_ACTION_TIMEOUT_MS", 45_000, 1_000, 120_000],
	["AETHERICA_BROWSER_RECONCILE_INTERVAL_MS", 60_000, 5_000, 3_600_000],
	["AETHERICA_BROWSER_ARTIFACT_RETENTION_MS", 900_000, 60_000, 86_400_000],
];

function validateBrowserLifecycle(env: NodeJS.ProcessEnv): void {
	for (const [name, fallback, min, max] of BROWSER_LIFECYCLE_BOUNDS) int(env, name, fallback, min, max);
}

/** Hyperbrowser through the operator egress proxy is the only accepted hosted provider order. */
function browserProviderOrder(raw: string | undefined): string {
	const values = (raw ?? "hyperbrowser").split(",").map((value) => value.trim()).filter(Boolean);
	if (values.length !== 1 || values[0] !== "hyperbrowser") {
		throw new ConfigError("AETHERICA_BROWSER_PROVIDER_ORDER must be hyperbrowser when Browser MCP is enabled: Steel and Browserbase sessions have no egress control this repository can verify");
	}
	return values[0]!;
}

/** Same checks the browser provider applies; done before storage is opened so startup fails early. */
function egressProxyServer(raw: string): string {
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) throw new ConfigError("HYPERBROWSER_PROXY_SERVER must be an absolute proxy URL");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError("HYPERBROWSER_PROXY_SERVER must be an absolute proxy URL");
	}
	if (!["http:", "https:", "socks5:"].includes(url.protocol)) throw new ConfigError("HYPERBROWSER_PROXY_SERVER must use http, https or socks5");
	if (url.username || url.password) throw new ConfigError("HYPERBROWSER_PROXY_SERVER must not embed credentials; use HYPERBROWSER_PROXY_USERNAME and HYPERBROWSER_PROXY_PASSWORD");
	if (url.search || url.hash) throw new ConfigError("HYPERBROWSER_PROXY_SERVER must not contain a query string or fragment");
	if (!url.hostname) throw new ConfigError("HYPERBROWSER_PROXY_SERVER must name a proxy host");
	return url.toString().replace(/\/$/, "");
}

export function parseOrigin(raw: string | undefined): string {
	if (!raw) throw new ConfigError("PUBLIC_ORIGIN is required (for example https://aetherica.example.com): OAuth metadata and callback URLs are built on it");
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		throw new ConfigError("PUBLIC_ORIGIN is not a valid URL");
	}
	if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) throw new ConfigError("PUBLIC_ORIGIN must be an origin only (scheme, host and optional port; no path, query or credentials)");
	if (u.protocol === "https:") return u.origin;
	if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) return u.origin;
	throw new ConfigError("PUBLIC_ORIGIN must use https (plain http is accepted only for localhost)");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
	const warnings: string[] = [];
	const production = env.NODE_ENV === "production";
	const origin = parseOrigin(env.PUBLIC_ORIGIN);
	const port = int(env, "PORT", 8787, 0, 65535); // 0: any free port (tests)
	const host = env.HOST || "0.0.0.0";
	const shutdownGraceMs = int(env, "SHUTDOWN_GRACE_MS", 10_000, 1_000, 60_000);
	const maxBodyBytes = int(env, "MAX_BODY_BYTES", 2 * 1_048_576, 65_536, 8 * 1_048_576);

	const dataDir = resolve(env.DATA_DIR || "./data");
	try {
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		accessSync(dataDir, constants.W_OK);
		const probe = join(dataDir, `.write-probe-${process.pid}`);
		writeFileSync(probe, "");
		rmSync(probe);
	} catch {
		throw new ConfigError(`DATA_DIR (${dataDir}) is not a writable directory`);
	}

	const appVars: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v !== undefined && (/^(GOOGLE|GITHUB|OPENAI)_CLIENT_(ID|SECRET)$/.test(k) || k.startsWith("RIGORX_"))) appVars[k] = v;
	}
	if (!appVars.GOOGLE_CLIENT_ID || !appVars.GOOGLE_CLIENT_SECRET) {
		if (production) throw new ConfigError("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required in production (sign-in would be impossible)");
		warnings.push("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set: sign-in pages answer 503 until they are");
	}
	const { rejected } = policyFromEnv(appVars);
	if (rejected.length) warnings.push(`resilience variables outside their bounds were ignored: ${rejected.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join(", ")}`);

	const commit = env.RIGORX_VERSION_TAG || env.RENDER_GIT_COMMIT || env.RAILWAY_GIT_COMMIT_SHA || "";
	const version = { id: commit || "node-local", tag: commit ? commit.slice(0, 12) : "local", timestamp: new Date().toISOString() };
	const storage = storageSettings(env, production, warnings);
	const torSocksUrl = env.TOR_SOCKS_URL?.trim() || null;
	if (torSocksUrl && !/^socks5h?:\/\/[^/]+$/i.test(torSocksUrl.replace(/\/$/, ""))) throw new ConfigError("TOR_SOCKS_URL must be socks5h://host:port");
	if (!torSocksUrl) warnings.push("TOR_SOCKS_URL is not set: onion sources (dark-web layer DL04) are reported NOT_CONNECTED");

	const browserFlag = (env.AETHERICA_BROWSER_MCP_ENABLED ?? "false").trim().toLowerCase();
	if (!["true", "false", "1", "0"].includes(browserFlag)) throw new ConfigError("AETHERICA_BROWSER_MCP_ENABLED must be true, false, 1 or 0");
	const enabled = browserFlag === "true" || browserFlag === "1";
	// SQLite is a single-process store: refuse a deployment shape that would run more than one writer.
	// Parsed only when enabled: disabled deployments must not fail on unrelated leftover variables.
	const replicas = enabled ? int(env, "AETHERICA_BROWSER_REPLICAS", 1, 1, 64) : 1;
	if (enabled && replicas !== 1) throw new ConfigError("AETHERICA_BROWSER_REPLICAS must be 1: the hosted Browser MCP session store is single-process SQLite and refuses multiple replicas");
	if (enabled && int(env, "WEB_CONCURRENCY", 1, 1, 1024) !== 1) throw new ConfigError("WEB_CONCURRENCY must be 1 when AETHERICA_BROWSER_MCP_ENABLED is true: the hosted Browser MCP session store is single-process SQLite");
	const browserEgress = (env.AETHERICA_BROWSER_PROVIDER_EGRESS ?? "").trim();
	if (enabled && browserEgress !== "restricted-public-only") {
		throw new ConfigError("AETHERICA_BROWSER_PROVIDER_EGRESS=restricted-public-only is required: the browser provider's egress and the host firewall must restrict connections to public internet addresses. Code cannot verify the provider network, so Browser MCP stays disabled without this attestation");
	}
	// Hyperbrowser is the only provider with a documented custom proxy, and that proxy is the egress control.
	const providerOrder = enabled ? browserProviderOrder(env.AETHERICA_BROWSER_PROVIDER_ORDER) : (env.AETHERICA_BROWSER_PROVIDER_ORDER ?? "hyperbrowser");
	let proxyServer = (env.HYPERBROWSER_PROXY_SERVER ?? "").trim();
	if (enabled) {
		if (!proxyServer) {
			throw new ConfigError("HYPERBROWSER_PROXY_SERVER is required when AETHERICA_BROWSER_MCP_ENABLED is true: sessions must leave through an operator-run egress proxy, because Hyperbrowser documents no session-level network policy");
		}
		proxyServer = egressProxyServer(proxyServer);
		if (Boolean(env.HYPERBROWSER_PROXY_USERNAME) !== Boolean(env.HYPERBROWSER_PROXY_PASSWORD)) {
			throw new ConfigError("HYPERBROWSER_PROXY_USERNAME and HYPERBROWSER_PROXY_PASSWORD must be set together or both omitted");
		}
		// Reject out-of-range lifecycle values before storage is opened; the service repeats these checks.
		validateBrowserLifecycle(env);
	}
	const browserMcp: BrowserMcpSettings = {
		enabled,
		replicas,
		env: {
			...(env.STEEL_API_KEY ? { STEEL_API_KEY: env.STEEL_API_KEY } : {}),
			...(env.STEEL_PROJECT_ID ? { STEEL_PROJECT_ID: env.STEEL_PROJECT_ID } : {}),
			...(env.HYPERBROWSER_API_KEY ? { HYPERBROWSER_API_KEY: env.HYPERBROWSER_API_KEY } : {}),
			...(env.BROWSERBASE_API_KEY ? { BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY } : {}),
			...(env.BROWSERBASE_PROJECT_ID ? { BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID } : {}),
			...(env.AETHERICA_BROWSER_PROVIDER_ORDER || enabled ? { AETHERICA_BROWSER_PROVIDER_ORDER: providerOrder } : {}),
			...(proxyServer ? { HYPERBROWSER_PROXY_SERVER: proxyServer } : {}),
			...(env.HYPERBROWSER_PROXY_USERNAME ? { HYPERBROWSER_PROXY_USERNAME: env.HYPERBROWSER_PROXY_USERNAME } : {}),
			...(env.HYPERBROWSER_PROXY_PASSWORD ? { HYPERBROWSER_PROXY_PASSWORD: env.HYPERBROWSER_PROXY_PASSWORD } : {}),
			...(env.AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER ? { AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER: env.AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER } : {}),
			...(env.AETHERICA_BROWSER_DAILY_MINUTES ? { AETHERICA_BROWSER_DAILY_MINUTES: env.AETHERICA_BROWSER_DAILY_MINUTES } : {}),
			...(env.AETHERICA_BROWSER_SESSION_TTL_SECONDS ? { AETHERICA_BROWSER_SESSION_TTL_SECONDS: env.AETHERICA_BROWSER_SESSION_TTL_SECONDS } : {}),
			...(env.AETHERICA_BROWSER_ACTION_TIMEOUT_MS ? { AETHERICA_BROWSER_ACTION_TIMEOUT_MS: env.AETHERICA_BROWSER_ACTION_TIMEOUT_MS } : {}),
			...(env.AETHERICA_BROWSER_RECONCILE_INTERVAL_MS ? { AETHERICA_BROWSER_RECONCILE_INTERVAL_MS: env.AETHERICA_BROWSER_RECONCILE_INTERVAL_MS } : {}),
			...(env.AETHERICA_BROWSER_ARTIFACT_RETENTION_MS ? { AETHERICA_BROWSER_ARTIFACT_RETENTION_MS: env.AETHERICA_BROWSER_ARTIFACT_RETENTION_MS } : {}),
			...(browserEgress ? { AETHERICA_BROWSER_PROVIDER_EGRESS: browserEgress } : {}),
		},
	};
	return { origin, host, port, dataDir, shutdownGraceMs, maxBodyBytes, production, version, appVars, storage, torSocksUrl, browserMcp, warnings };
}

function storageSettings(env: NodeJS.ProcessEnv, production: boolean, warnings: string[]): StorageSettings {
	const kind = (env.STORAGE || "sqlite").toLowerCase();
	if (kind === "sqlite") {
		if (production) warnings.push("STORAGE=sqlite: data lives only in DATA_DIR; on hosting without a persistent disk every restart deletes it");
		return { kind: "sqlite" };
	}
	if (kind !== "postgres") throw new ConfigError("STORAGE must be sqlite or postgres");
	let db: DatabaseSettings;
	try {
		db = parseDatabaseSettings(env, production);
	} catch (e) {
		if (e instanceof DatabaseConfigError) throw new ConfigError(e.message);
		throw e;
	}
	warnings.push(...db.warnings);
	const secret = env.OWNER_KEY_SECRET ?? "";
	if (secret.length < 32) throw new ConfigError("OWNER_KEY_SECRET is required with STORAGE=postgres and must be at least 32 characters (for example: openssl rand -base64 48)");
	const previous = env.OWNER_KEY_SECRET_PREVIOUS || undefined;
	if (previous !== undefined && previous.length < 32) throw new ConfigError("OWNER_KEY_SECRET_PREVIOUS must be at least 32 characters");
	if (previous === secret) throw new ConfigError("OWNER_KEY_SECRET_PREVIOUS must differ from OWNER_KEY_SECRET");
	return {
		kind: "postgres",
		db,
		ownerKeySecret: secret,
		...(previous ? { previousOwnerKeySecret: previous } : {}),
		maxSnapshotBytes: int(env, "OWNER_SNAPSHOT_MAX_BYTES", 8 * 1_048_576, 65_536, 64 * 1_048_576),
		maxAttempts: int(env, "STORAGE_MAX_ATTEMPTS", 4, 1, 5),
	};
}
