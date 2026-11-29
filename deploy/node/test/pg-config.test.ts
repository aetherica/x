// Database configuration and TLS rules (no database needed). TLS behaviour is checked against the
// real pg client and a minimal PostgreSQL-speaking TLS endpoint with throwaway certificates.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DatabaseConfigError, endpointKind, isTransactionPooledEndpoint, parseDatabaseSettings, storageErrorHint } from "../pg-config.ts";
import { ConfigError, loadConfig } from "../config.ts";

const PASSWORD = "s3cret-passw0rd-never-printed";
const parse = (env: Record<string, string>, production = false) => parseDatabaseSettings(env as NodeJS.ProcessEnv, production);

test("direct, session-pooled and transaction-pooled endpoints are accepted; TLS stays full-verify", () => {
	const direct = parse({ DATABASE_URL: `postgres://neondb_owner:${PASSWORD}@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require` });
	assert.equal(direct.summary.endpoint, "direct");
	assert.equal(direct.summary.tls, "verify-full");
	assert.equal((direct.pool.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
	assert.equal((direct.pool.ssl as { servername: string }).servername, "ep-cool-name-123456.us-east-2.aws.neon.tech");
	assert.equal(direct.pool.statement_timeout, 15_000);
	assert.equal(direct.pool.query_timeout, 20_000);
	assert.equal(direct.pool.application_name, "aetherica-node");
	assert.equal(JSON.stringify(direct.summary).includes(PASSWORD), false);
	const pooled = parse({ DATABASE_URL: `postgres://neondb_owner:${PASSWORD}@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require` });
	assert.equal(pooled.summary.endpoint, "transaction-pooled");
	assert.equal(pooled.summary.port, 5432);
	assert.equal(pooled.pool.statement_timeout, undefined); // PgBouncer rejects server startup parameters
	assert.equal(pooled.pool.query_timeout, 20_000);
	assert.equal(pooled.pool.application_name, "aetherica-node"); // PgBouncer tracks this parameter
	assert.match(pooled.warnings.join(" "), /PgBouncer.*statement_timeout.*client-side query_timeout/);
	assert.equal((pooled.pool.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
	assert.equal(JSON.stringify(pooled.summary).includes(PASSWORD), false);
	const session = parse({ DATABASE_URL: `postgres://postgres.ref:${PASSWORD}@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres` });
	assert.equal(session.summary.endpoint, "session-pooled");
	assert.equal(session.pool.statement_timeout, undefined); // pooled PgBouncer connections reject startup options
	assert.equal(session.pool.query_timeout, 20_000);
	assert.match(session.warnings.join(" "), /PgBouncer.*statement_timeout.*client-side query_timeout/);
	assert.equal((session.pool.ssl as { servername: string }).servername, "aws-0-ap-southeast-1.pooler.supabase.com");
	const transaction = parse({ DATABASE_URL: `postgres://postgres.ref:${PASSWORD}@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres` });
	assert.equal(transaction.summary.endpoint, "transaction-pooled");
	assert.equal(transaction.pool.statement_timeout, undefined);
	assert.equal(transaction.pool.query_timeout, 20_000);
	assert.match(transaction.warnings.join(" "), /PgBouncer.*statement_timeout.*client-side query_timeout/);
	// Supabase's dedicated pooler uses the direct-looking host on port 6543; it is still PgBouncer.
	const dedicated = parse({ DATABASE_URL: `postgres://postgres:${PASSWORD}@db.abcdefghijklmnop.supabase.co:6543/postgres` });
	assert.equal(dedicated.summary.endpoint, "transaction-pooled");
	assert.equal(dedicated.pool.statement_timeout, undefined);
	assert.equal(dedicated.pool.query_timeout, 20_000);
	assert.match(dedicated.warnings.join(" "), /PgBouncer.*statement_timeout.*client-side query_timeout/);
	const supabaseDirect = parse({ DATABASE_URL: `postgres://postgres:${PASSWORD}@db.abcdefghijklmnop.supabase.co:5432/postgres` });
	assert.equal(supabaseDirect.summary.endpoint, "direct");
	assert.equal(supabaseDirect.pool.statement_timeout, 15_000);
	assert.equal(supabaseDirect.pool.query_timeout, 20_000);
});

test("only transaction-pooled endpoints are refused for migrations", () => {
	assert.equal(isTransactionPooledEndpoint("ep-cool-name-123456-pooler.us-east-2.aws.neon.tech", 5432), true);
	assert.equal(isTransactionPooledEndpoint("ep-cool-name-123456.us-east-2.aws.neon.tech", 5432), false);
	assert.equal(isTransactionPooledEndpoint("aws-0-ap-southeast-1.pooler.supabase.com", 5432), false);
	assert.equal(isTransactionPooledEndpoint("aws-0-ap-southeast-1.pooler.supabase.com", 6543), true);
	assert.equal(isTransactionPooledEndpoint("db.ref.supabase.co", 6543), true); // Supabase dedicated pooler
	assert.equal(isTransactionPooledEndpoint("db.ref.supabase.co", 5432), false);
	assert.equal(endpointKind("db.ref.supabase.co", 5432), "direct");
	assert.equal(endpointKind("db.ref.supabase.co", 6543), "transaction-pooled");
	assert.equal(endpointKind("aws-0-ap-southeast-1.pooler.supabase.com", 5432), "session-pooled");
});

test("the migration command refuses a transaction-pooled endpoint before connecting", () => {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	for (const url of [
		`postgres://u:${PASSWORD}@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/x`,
		`postgres://u:${PASSWORD}@db.abcdefghijklmnop.supabase.co:6543/postgres`,
	]) {
		const r = spawnSync(process.execPath, ["--import", "./deploy/node/register.mjs", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "deploy/node/migrate.ts"], {
			cwd: root,
			env: { PATH: process.env.PATH ?? "", STORAGE: "postgres", DATABASE_URL: url },
			encoding: "utf8",
		});
		assert.equal(r.status, 78, url);
		assert.match(r.stderr, /transaction-pooled endpoint/);
		assert.equal(r.stderr.includes(PASSWORD), false);
	}
});

test("TLS can be disabled only for localhost outside production; sslmode values are checked", () => {
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com:5432/x?sslmode=disable` }), /only for a localhost/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com:5432/x`, DATABASE_SSL: "disable" }), /only for a localhost/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@127.0.0.1:5432/x`, DATABASE_SSL: "disable" }, true), /only for a localhost/);
	assert.equal(parse({ DATABASE_URL: `postgres://u:${PASSWORD}@127.0.0.1:5432/x`, DATABASE_SSL: "disable" }).pool.ssl, false);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com/x?sslmode=prefer` }), /sslmode/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com/x?sslmode=no-verify` }), /sslmode/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com/x`, DATABASE_SSL: "allow" }), /DATABASE_SSL/);
});

test("TLS host name verification: DNS names use servername, IP literals leave it unset", () => {
	const dns = parse({ DATABASE_URL: `postgres://u:${PASSWORD}@db.example.com:5432/x` });
	assert.equal((dns.pool.ssl as { servername?: string }).servername, "db.example.com");
	const v4 = parse({ DATABASE_URL: `postgres://u:${PASSWORD}@127.0.0.1:5432/x` });
	assert.equal((v4.pool.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
	assert.equal(Object.hasOwn(v4.pool.ssl as object, "servername"), false); // pg verifies an IP against host
	const v6 = parse({ DATABASE_URL: `postgres://u:${PASSWORD}@[::1]:5432/x` });
	assert.equal((v6.pool.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
	assert.equal(Object.hasOwn(v6.pool.ssl as object, "servername"), false);
});

test("errors never contain the connection string or password", () => {
	for (const bad of [`postgres://u:${PASSWORD}@`, `not a url ${PASSWORD}`, `mysql://u:${PASSWORD}@h/x`]) {
		try {
			parse({ DATABASE_URL: bad });
			assert.fail("should throw");
		} catch (e) {
			assert.ok(e instanceof DatabaseConfigError);
			assert.equal((e as Error).message.includes(PASSWORD), false);
		}
	}
	assert.throws(() => parse({}), /DATABASE_URL is required/);
});

test("copied placeholders and wrapped values get an instruction, never an echo of the value", () => {
	const cases: [string, RegExp][] = [
		[`postgresql://postgres.ref:[YOUR-PASSWORD]@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres`, /password placeholder/],
		[`postgresql://postgres.ref:${PASSWORD}@aws-\u2026-ap-southeast-1.pooler.supabase.com:5432/postgres`, /placeholder or typographic character/],
		[`DATABASE_URL=postgresql://u:${PASSWORD}@h.example.com:5432/x`, /bare connection string/],
		[`"postgresql://u:${PASSWORD}@h.example.com:5432/x"`, /bare connection string/],
		[`postgresql://u:pa/ss${PASSWORD}@h.example.com:5432/x`, /percent-encoded|host contains characters/],
	];
	for (const [url, pattern] of cases) {
		try {
			parse({ DATABASE_URL: url.replace("\\u2026", "\u2026") });
			assert.fail(`should refuse ${url}`);
		} catch (e) {
			assert.ok(e instanceof DatabaseConfigError, String(e));
			assert.match((e as Error).message, pattern);
			assert.equal((e as Error).message.includes(PASSWORD), false);
		}
	}
});

test("startup storage failures map to a concrete instruction", () => {
	const hint = (e: object) => storageErrorHint(e) ?? "";
	assert.match(hint({ code: "ENETUNREACH", message: "connect ENETUNREACH 2406:da18:1691:a200:0:45e7:13db:5b54:5432 - Local (:::0)" }), /IPv6.*pooled endpoint/);
	assert.match(hint({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND aws-%E2%80%A6-ap-southeast-1.pooler.supabase.com" }), /host name does not exist/);
	assert.match(hint({ code: "XX000", message: "Tenant or user not found" }), /connection pooler does not know/);
	assert.match(hint({ code: "28P01", message: "password authentication failed for user \"postgres\"" }), /Wrong database password/);
	assert.match(hint({ code: "SELF_SIGNED_CERT_IN_CHAIN", message: "self-signed certificate in certificate chain" }), /DATABASE_CA_CERT/);
	assert.match(hint({ code: "ECONNREFUSED", message: "connect ECONNREFUSED" }), /5432/);
	assert.equal(storageErrorHint(new Error("something else")), null);
	for (const h of [hint({ code: "ENETUNREACH", message: "connect ENETUNREACH 2406::1" }), hint({ message: "Tenant or user not found" })]) assert.equal(h.includes("\u2026"), false); // no placeholders in hints
});

test("direct Supabase host warns about IPv6; CA must be PEM; pool size bounded", () => {
	const direct = parse({ DATABASE_URL: `postgres://postgres:${PASSWORD}@db.jlobzwneufhzgpdszsau.supabase.co:5432/postgres` });
	assert.match(direct.warnings.join(" "), /IPv6/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@h.example.com/x`, DATABASE_CA_CERT: "not a certificate" }), /DATABASE_CA_CERT/);
	assert.throws(() => parse({ DATABASE_URL: `postgres://u:${PASSWORD}@h.example.com/x`, DATABASE_POOL_MAX: "50" }), /DATABASE_POOL_MAX/);
	assert.equal(parse({ DATABASE_URL: `postgres://u:${PASSWORD}@h.example.com/x` }).summary.pool_max, 5);
});

test("server config: STORAGE=postgres needs a strong OWNER_KEY_SECRET; secrets stay out of appVars", () => {
	const base = { PUBLIC_ORIGIN: "http://127.0.0.1:8787", DATA_DIR: mkdtempSync(join(tmpdir(), "rigorx-cfg-")), STORAGE: "postgres", DATABASE_URL: `postgres://u:${PASSWORD}@127.0.0.1:5432/x`, DATABASE_SSL: "disable" };
	assert.throws(() => loadConfig(base), (e: unknown) => e instanceof ConfigError && /OWNER_KEY_SECRET is required/.test((e as Error).message));
	assert.throws(() => loadConfig({ ...base, OWNER_KEY_SECRET: "short" }), /at least 32/);
	const secret = "x".repeat(40);
	assert.throws(() => loadConfig({ ...base, OWNER_KEY_SECRET: secret, OWNER_KEY_SECRET_PREVIOUS: secret }), /must differ/);
	const pooled = loadConfig({ ...base, OWNER_KEY_SECRET: secret, DATABASE_URL: `postgres://u:${PASSWORD}@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/x`, DATABASE_SSL: "verify-full" });
	assert.equal(pooled.storage.kind, "postgres");
	if (pooled.storage.kind === "postgres") assert.equal(pooled.storage.db.summary.endpoint, "transaction-pooled");
	const c = loadConfig({ ...base, OWNER_KEY_SECRET: secret });
	assert.equal(c.storage.kind, "postgres");
	assert.deepEqual(Object.keys(c.appVars).filter((k) => /DATABASE|OWNER_KEY/.test(k)), []); // never handed to the application
	assert.throws(() => loadConfig({ ...base, STORAGE: "mongo" }), /STORAGE must be/);
});

// ---- TLS against a minimal PostgreSQL TLS endpoint ----

const dir = mkdtempSync(join(tmpdir(), "rigorx-tls-"));
const sh = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=Aetherica Test CA");
sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost");
writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\n");
sh("x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "1", "-extfile", "ext.cnf");
const CA = readFileSync(join(dir, "ca.pem"), "utf8");

/** Answers PostgreSQL's SSLRequest with `answer`; with "S", completes a TLS handshake, then hangs up. */
function endpoint(answer: "S" | "N"): Promise<{ server: Server; port: number }> {
	const server = createServer((socket: Socket) => {
		socket.once("data", () => {
			socket.write(answer);
			if (answer === "N") return;
			const tls = new TLSSocket(socket, { isServer: true, key: readFileSync(join(dir, "srv.key")), cert: readFileSync(join(dir, "srv.pem")) });
			tls.on("secure", () => setTimeout(() => tls.destroy(), 50));
			tls.on("error", () => {});
		});
		socket.on("error", () => {});
	});
	return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, port: (server.address() as { port: number }).port })));
}
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

async function tryConnect(host: string, port: number, extra: Record<string, string> = {}): Promise<string> {
	const settings = parseDatabaseSettings({ DATABASE_URL: `postgres://u:${PASSWORD}@${host}:${port}/x`, ...extra } as NodeJS.ProcessEnv, true);
	const client = new pg.Client({ ...settings.pool, connectionTimeoutMillis: 5000 });
	client.on("error", () => {});
	try {
		await client.connect();
		return "connected";
	} catch (e) {
		return (e as Error).message;
	} finally {
		await client.end().catch(() => {});
	}
}
const CERT_ERROR = /self[- ]signed|unable to verify|certificate|altnames|Hostname\/IP/i;

test("TLS: an unknown CA is rejected (no DATABASE_CA_CERT), the configured CA is accepted", async () => {
	const { server, port } = await endpoint("S");
	servers.push(server);
	const noCa = await tryConnect("localhost", port);
	assert.match(noCa, CERT_ERROR);
	const withCa = await tryConnect("localhost", port, { DATABASE_CA_CERT: CA });
	assert.doesNotMatch(withCa, CERT_ERROR); // handshake verified; the stub then hangs up
});

test("TLS: the certificate must match the host name", async () => {
	const { server, port } = await endpoint("S");
	servers.push(server);
	const mismatch = await tryConnect("127.0.0.1", port, { DATABASE_CA_CERT: CA }); // certificate is for "localhost" only
	assert.match(mismatch, /altnames|Hostname\/IP|IP: 127\.0\.0\.1/i);
});

test("TLS: a server without TLS is refused (no plaintext fallback)", async () => {
	const { server, port } = await endpoint("N");
	servers.push(server);
	assert.match(await tryConnect("localhost", port, { DATABASE_CA_CERT: CA }), /does not support SSL/i);
});
