// PostgreSQL connection settings for the Node runtime (STORAGE=postgres), validated before anything
// connects. Rules (see README "PostgreSQL storage"):
//   - Any PostgreSQL 14+ endpoint works: direct or pooled. The runtime uses multi-statement
//     transactions and transaction-scoped advisory locks, which transaction poolers (Neon's
//     "-pooler" endpoint, Supabase's port 6543) support. Migrations use a session-level advisory
//     lock, so migrate.ts refuses a transaction-pooled endpoint and asks for the direct one.
//   - TLS is mandatory with certificate and hostname verification. DATABASE_CA_CERT supplies the
//     provider's CA (PEM text) when it is not publicly trusted (Supabase uses its own CA; Neon uses
//     a public CA, so it can be omitted). Plain connections are allowed only to localhost outside
//     production (local development and CI).
//   - A URL sslmode never weakens verification: the ssl object below always sets
//     rejectUnauthorized: true and uses the host name as servername. An IP address is left without
//     servername (RFC 6066 forbids IP SNI; pg verifies the certificate against the connection host).
//   - The connection string is parsed into fields here and never logged; errors name variables only.
import type { PoolConfig } from "pg";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

export class DatabaseConfigError extends Error {}

export interface DatabaseSettings {
	pool: PoolConfig;
	/** Safe to log: no user, password or database name. */
	summary: { host: string; port: number; tls: "verify-full" | "disabled"; pool_max: number; endpoint: "direct" | "session-pooled" | "transaction-pooled" };
	warnings: string[];
}

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** A host name that routes through a connection pooler (Neon's -pooler, Supabase's .pooler.). */
const POOLED_HOST = /(?:^|[.-])pooler(?:[.-]|$)/i;
/** Neon's pooled (PgBouncer, transaction mode) host: ep-<id>-pooler.<region>.aws.neon.tech. */
const NEON_POOLED_HOST = /-pooler\./i;
/** Supabase's transaction-pooler port (its session pooler and every direct endpoint use 5432). */
const SUPABASE_TRANSACTION_POOLER_PORT = 6543;

/**
 * True for endpoints that pool in transaction mode, where session-level state (such as a
 * session advisory lock) does not survive between statements. The runtime tolerates this;
 * the migration command does not. Covers Neon's -pooler host, Supabase's shared pooler on 6543
 * and Supabase's dedicated pooler (db.<ref>.supabase.co:6543).
 */
export function isTransactionPooledEndpoint(host: string, port: number): boolean {
	return port === SUPABASE_TRANSACTION_POOLER_PORT || NEON_POOLED_HOST.test(host);
}

/** Observable endpoint kind for the startup log (never includes credentials). */
export function endpointKind(host: string, port: number): "direct" | "session-pooled" | "transaction-pooled" {
	if (isTransactionPooledEndpoint(host, port)) return "transaction-pooled";
	if (POOLED_HOST.test(host)) return "session-pooled";
	return "direct";
}

function readCa(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const text = raw.includes("-----BEGIN CERTIFICATE-----") ? raw : (() => {
		try {
			return readFileSync(raw, "utf8");
		} catch {
			throw new DatabaseConfigError("DATABASE_CA_CERT must be PEM text or a readable file path");
		}
	})();
	if (!text.includes("-----BEGIN CERTIFICATE-----")) throw new DatabaseConfigError("DATABASE_CA_CERT does not contain a PEM certificate");
	return text.replace(/\\n/g, "\n"); // dashboards sometimes store newlines escaped
}

export function parseDatabaseSettings(env: NodeJS.ProcessEnv, production: boolean): DatabaseSettings {
	const warnings: string[] = [];
	const raw = env.DATABASE_URL;
	if (!raw) throw new DatabaseConfigError("DATABASE_URL is required when STORAGE=postgres");
	// Copied examples: never echo the value (it holds the password); name what to fix instead.
	if (/\[?YOUR[-_ ]?PASSWORD\]?|<password>/i.test(raw)) throw new DatabaseConfigError("DATABASE_URL still contains the password placeholder ([YOUR-PASSWORD]): replace it, brackets included, with the database password");
	if (/[… ​‘’“”]/.test(raw)) throw new DatabaseConfigError("DATABASE_URL contains a placeholder or typographic character (such as … or curly quotes) copied from an example: copy the exact connection string from the provider's dashboard (Neon: Connect; Supabase: Connect -> Session pooler or direct)");
	if (/^\s*(DATABASE_URL\s*=|["'])/.test(raw)) throw new DatabaseConfigError("DATABASE_URL must be the bare connection string starting with postgresql:// (no DATABASE_URL= prefix, no quotes)");
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new DatabaseConfigError("DATABASE_URL is not a valid URL: a password containing / ? # @ % : must be percent-encoded; simplest is to reset the database password to letters and digits only");
	}
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new DatabaseConfigError("DATABASE_URL must start with postgres:// or postgresql://");
	const host = url.hostname;
	const port = url.port ? Number(url.port) : 5432;
	if (!host) throw new DatabaseConfigError("DATABASE_URL has no host");
	if (!/^[a-z0-9.-]+$/i.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) throw new DatabaseConfigError("DATABASE_URL host contains characters a host name cannot have (often a placeholder copied from an example): copy the exact host from the provider's dashboard");
	if (/^db\.[a-z0-9]+\.supabase\.co$/.test(host)) warnings.push("DATABASE_URL points at a Supabase direct host, which is IPv6-only on the free plan; use the provider's pooled endpoint (host ending in pooler.supabase.com) if this host has no IPv6");
	const sslmode = url.searchParams.get("sslmode");
	const tlsSetting = (env.DATABASE_SSL ?? "verify-full").toLowerCase();
	if (tlsSetting !== "verify-full" && tlsSetting !== "disable") throw new DatabaseConfigError("DATABASE_SSL must be verify-full (default) or disable");
	const disable = tlsSetting === "disable" || sslmode === "disable";
	if (disable && (production || !LOCAL.has(host))) throw new DatabaseConfigError("TLS can be disabled only for a localhost database outside production (DATABASE_SSL=disable / sslmode=disable)");
	if (sslmode && !["disable", "require", "verify-ca", "verify-full"].includes(sslmode)) throw new DatabaseConfigError("DATABASE_URL sslmode must be require, verify-ca or verify-full (verification is always full)");

	const max = (() => {
		const v = env.DATABASE_POOL_MAX;
		if (v === undefined || v === "") return 5;
		const n = Number(v);
		if (!Number.isInteger(n) || n < 1 || n > 20) throw new DatabaseConfigError("DATABASE_POOL_MAX must be an integer from 1 to 20");
		return n;
	})();
	const ca = readCa(env.DATABASE_CA_CERT);
	// PgBouncer and Supavisor reject the statement_timeout startup parameter on pooled
	// endpoints. Keep it on direct endpoints; pooled endpoints retain client query_timeout.
	const endpoint = endpointKind(host, port);
	const pooled = endpoint !== "direct";
	if (pooled) warnings.push("DATABASE_URL uses a pooled PgBouncer connection, which does not accept the statement_timeout startup option: only the client-side query_timeout applies. Use the unpooled/direct connection string for a server-side statement_timeout");
	const pool: PoolConfig = {
		host,
		port,
		user: decodeURIComponent(url.username || "postgres"),
		password: decodeURIComponent(url.password),
		database: decodeURIComponent(url.pathname.replace(/^\//, "") || "postgres"),
		max,
		idleTimeoutMillis: 30_000,
		connectionTimeoutMillis: 10_000,
		// Server-side statement limit (startup parameter) and client-side query limit.
		// A connect-time `SET` is avoided: it races the first query and does not survive a
		// transaction pooler's connection reuse.
		...(pooled ? {} : { statement_timeout: 15_000 }),
		query_timeout: 20_000,
		application_name: "aetherica-node",
		// Full verification: certificate chain (against DATABASE_CA_CERT or the system store) and hostname.
		// An IP address must not be sent as SNI (RFC 6066); pg then verifies the certificate against host.
		ssl: disable ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}), ...(isIP(host.replace(/^\[|\]$/g, "")) ? {} : { servername: host }) },
	};
	return {
		pool,
		summary: {
			host, port,
			tls: disable ? "disabled" : "verify-full",
			pool_max: max,
			endpoint,
		},
		warnings,
	};
}

/**
 * A plain instruction for a database connection failure at startup (the error itself is logged too).
 * Provider-neutral: names the common mistakes for direct and pooled endpoints (Neon and Supabase
 * are the usual ones) without assuming one vendor.
 */
export function storageErrorHint(e: unknown): string | null {
	const err = e as { code?: string; message?: string };
	const code = err?.code ?? "";
	const message = String(err?.message ?? "");
	if ((code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "EADDRNOTAVAIL") && /[0-9a-f]*:[0-9a-f:]+/i.test(message)) {
		return "The database address is IPv6 and this host has no IPv6. Some providers' direct endpoints are IPv6-only on free plans (Supabase's db.<ref>.supabase.co); use the provider's pooled endpoint or a host with IPv6. Neon's direct and pooled endpoints are reachable over IPv4.";
	}
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The database host name does not exist. Copy the exact host from the provider's dashboard (Neon: Connect, host ending in .neon.tech; Supabase: Connect, the direct or pooled host shown); do not retype an example.";
	if (/tenant or user not found/i.test(message)) return "The connection pooler does not know this project or user (Supabase reports 'Tenant or user not found'). Copy the pooled connection string exactly: user postgres.<project-ref> and the exact pooler host the dashboard shows.";
	if (/password authentication failed/i.test(message)) return "Wrong database password. Put the current password in DATABASE_URL (reset it in the provider's dashboard if unknown; letters and digits avoid encoding problems).";
	if (/certificate|self[- ]signed|unable to verify|UNABLE_TO_GET_ISSUER|CERT_/i.test(message + code)) return "TLS verification failed. Set DATABASE_CA_CERT to the provider's CA certificate as PEM text when the provider uses a private CA (Supabase: Database Settings -> SSL Configuration). Neon uses a publicly trusted CA, so no CA is normally needed.";
	if (/does not support SSL/i.test(message)) return "The database refused TLS. Use the provider's TLS endpoint (direct or pooled) and keep certificate and hostname verification on; plain connections are allowed only to localhost outside production.";
	if (code === "ECONNREFUSED") return "Connection refused. Check the host and the port (5432 for direct and session-pooled endpoints, 6543 for a transaction pooler).";
	if (code === "ETIMEDOUT" || /timeout/i.test(message)) return "The database did not answer in time. Check the host and port 5432, that the project is running (Supabase free projects pause after 7 days without activity; Neon free projects scale to zero and need a moment to wake), and that DATABASE_URL uses an endpoint this host can reach.";
	return null;
}
