// The Worker's Hyperdrive PostgreSQL adapter, the shared KV/account semantics, the one-time legacy
// OAuth KV migration, and the fail-closed Hyperdrive requirement. PostgreSQL tests need PG_TEST_URL
// (the same disposable database convention as deploy/node/test); they skip only outside CI.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AccountRegistry } from "../src/accounts.ts";
import { PgKv, type PgQueryable } from "../src/pg-shared.ts";
import { createWorkerPg, requireHyperdrive, HyperdriveMissingError } from "../src/pg-worker.ts";
import { migrateLegacyOAuthKv, OAUTH_KV_MIGRATION_MARKER, readLegacyKv, type LegacyKv } from "../src/oauth-kv-migration.ts";
import { SCHEMA, translateSql } from "../src/pg-schema.ts";
import { translateSql as nodeTranslateSql } from "../../node/accounts-db.ts";
import { kvConformance } from "../../node/test/kv-conformance.ts";
import { freshDatabase, pgSkip, type TestDb } from "../../node/test/pg-helpers.ts";

const dbs: TestDb[] = [];
async function db(): Promise<TestDb> {
        const d = await freshDatabase();
        dbs.push(d);
        return d;
}
after(async () => { for (const d of dbs) await d.drop(); });


let kvDb: TestDb | null = null;
kvConformance("Hyperdrive PostgreSQL KV", async (clock) => {
        kvDb ??= await db();
        await kvDb.pool.query(`DELETE FROM ${SCHEMA}.kv`);
        const pg = createWorkerPg(kvDb.url, () => clock.t);
        return {
                get: (key, options) => pg.kv.get(key, options),
                put: (key, value, options) => pg.kv.put(key, value, options),
                delete: (key) => pg.kv.delete(key),
                list: (options) => pg.kv.list(options),
                purgeExpired: () => pg.kv.purgeExpired(),
                close: () => { void pg.close(); },
        };
}, { skip: pgSkip });

test("Worker account adapter: sign-in, link, identities and deletion use rigorx_private tables", { skip: pgSkip }, async () => {
        const d = await db();
        await d.pool.query(`TRUNCATE ${SCHEMA}.identities, ${SCHEMA}.accounts`);
        const pg = createWorkerPg(d.url);
        try {
                const reg = new AccountRegistry(pg.accounts, () => "2026-12-06T00:00:00.000Z");
                assert.equal(await reg.signIn("google", "worker-1"), "google:worker-1");
                assert.equal(await reg.link("google:worker-1", "github", "9"), "linked");
                assert.deepEqual((await reg.identities("google:worker-1")).map((i) => i.provider).sort(), ["github", "google"]);
                await reg.unlink("google:worker-1", "github");
                await assert.rejects(reg.unlink("google:worker-1", "google"), /only sign-in method/);
                assert.equal(await reg.signIn("github", "9"), "github:9");
                await reg.deleteAccount("google:worker-1");
                assert.equal(await reg.exists("google", "worker-1"), false);
                const tables = (await d.pool.query("SELECT to_regclass($1) AS t, to_regclass('public.accounts') AS pub", [`${SCHEMA}.accounts`])).rows[0];
                assert.ok(tables.t);
                assert.equal(tables.pub, null);
        } finally {
                await pg.close();
        }
});

test("SQL translation and schema: Worker and Node adapters target the same private tables", () => {
        assert.equal(SCHEMA, "rigorx_private");
        const cases = [
                "SELECT id FROM accounts WHERE owner_key = ?",
                "INSERT OR IGNORE INTO identities (provider, subject) VALUES (?, ?)",
                "SELECT '?' AS q, x FROM identities i JOIN accounts a ON a.id = i.account_id WHERE i.p = ?",
                "UPDATE accounts SET terms_version = ? WHERE owner_key = ?",
                "DELETE FROM identities WHERE account_id = ?",
        ];
        for (const sql of cases) {
                assert.equal(translateSql(sql), nodeTranslateSql(sql));
                assert.ok(translateSql(sql).includes(`${SCHEMA}.`));
        }
});

test("auth KV never enables a cache and writes to rigorx_private.kv", { skip: pgSkip }, async () => {
        const d = await db();
        await d.pool.query(`DELETE FROM ${SCHEMA}.kv`);
        const seen: string[] = [];
        const recording: PgQueryable = {
                query: (input, values) => {
                        seen.push(typeof input === "string" ? input : JSON.stringify(input));
                        return d.pool.query(input as never, values as never) as never;
                },
        };
        const kv = new PgKv(recording);
        await kv.put("client:cache-probe", "v");
        assert.equal(await kv.get("client:cache-probe", { type: "text", cacheTtl: 300 } as never), "v");
        assert.ok(!seen.some((q) => /cache/i.test(q)), "no cache option is sent to Postgres");
        assert.equal((await d.pool.query(`SELECT value FROM ${SCHEMA}.kv WHERE key = $1`, ["client:cache-probe"])).rows[0].value, "v");
        assert.equal((await d.pool.query("SELECT to_regclass('public.kv') AS t")).rows[0].t, null);
});

test("Worker Postgres adapter source has no node:fs or node:sqlite import", () => {
        for (const file of ["pg-worker.ts", "pg-shared.ts", "pg-schema.ts", "oauth-kv-migration.ts"]) {
                const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
                assert.doesNotMatch(text, /from\s+["']node:(fs|sqlite)["']|import\(["']node:(fs|sqlite)["']\)/);
        }
});

test("wrangler binds HYPERDRIVE and LEGACY_OAUTH_KV; the runbook requires cache-disabled Hyperdrive", () => {
        const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
        assert.match(wrangler, /"binding":\s*"HYPERDRIVE"/);
        assert.match(wrangler, /"binding":\s*"LEGACY_OAUTH_KV"/);
        const runbook = readFileSync(new URL("../../../docs/infra/shared-oauth-storage-runbook.md", import.meta.url), "utf8");
        assert.match(runbook, /--caching-disabled/);
});

test("Worker fails closed without HYPERDRIVE and never falls back", () => {
        assert.throws(() => requireHyperdrive({}), HyperdriveMissingError);
        assert.throws(() => requireHyperdrive({ HYPERDRIVE: { connectionString: "  " } }), HyperdriveMissingError);
        assert.equal(requireHyperdrive({ HYPERDRIVE: { connectionString: "postgres://example/db" } }), "postgres://example/db");
        assert.throws(() => createWorkerPg(""), HyperdriveMissingError);
});

class FakeLegacyKv implements LegacyKv {
        private readonly entries: Map<string, { value: string; expiration?: number; metadata?: unknown }>;
        constructor(entries: Map<string, { value: string; expiration?: number; metadata?: unknown }>) { this.entries = entries; }
        async list(options: { limit?: number; cursor?: string } = {}) {
                const names = [...this.entries.keys()].sort();
                const start = options.cursor ? Number(options.cursor) : 0;
                const limit = options.limit ?? 1000;
                const page = names.slice(start, start + limit);
                return {
                        keys: page.map((name) => {
                                const e = this.entries.get(name)!;
                                return { name, ...(e.expiration !== undefined ? { expiration: e.expiration } : {}), ...(e.metadata !== undefined ? { metadata: e.metadata } : {}) };
                        }),
                        list_complete: start + limit >= names.length,
                        ...(start + limit < names.length ? { cursor: String(start + limit) } : {}),
                };
        }
        async get(key: string): Promise<string | null> { return this.entries.get(key)?.value ?? null; }
}

test("legacy OAuth KV migration preserves exact values, metadata and TTL; the marker makes it idempotent", { skip: pgSkip }, async () => {
        const d = await db();
        await d.pool.query(`DELETE FROM ${SCHEMA}.kv`);
        const now = 1_800_000_000_000;
        const nowSeconds = Math.floor(now / 1000);
        const legacyValue = "opaque-grant-value-that-must-not-be-logged";
        const legacy = new FakeLegacyKv(new Map([
                ["client:abc", { value: JSON.stringify({ clientId: "abc" }), metadata: { kind: "client" } }],
                ["grant:user-1:g1", { value: legacyValue, expiration: nowSeconds + 3600, metadata: { grantId: "g1" } }],
                ["token:user-1:g1:t1", { value: "short-lived", expiration: nowSeconds + 10 }],
                ["cimd:example", { value: "metadata-document" }],
        ]));
        const logs: string[] = [];
        const originalLog = console.log;
        console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
        let first;
        try {
                first = await createWorkerPg(d.url, () => now).withConnection((conn) => migrateLegacyOAuthKv(conn, legacy, () => now));
        } finally {
                console.log = originalLog;
        }
        assert.deepEqual(first, { migrated: true, copied: 4, expired: 0 });
        assert.equal(logs.some((line) => line.includes(legacyValue)), false, "the migration never logs values");

        const pg = createWorkerPg(d.url, () => now);
        try {
                assert.equal(await pg.kv.get("grant:user-1:g1", "text"), legacyValue);
                assert.equal(await pg.kv.get("cimd:example", "text"), "metadata-document");
                const listed = (await pg.kv.list({ prefix: "grant:user-1:g1" })).keys[0]!;
                assert.equal(listed.expiration, nowSeconds + 3600);
                assert.deepEqual(listed.metadata, { grantId: "g1" });
                assert.ok(await pg.kv.get(OAUTH_KV_MIGRATION_MARKER, "text"));
                const shortTtl = (await d.pool.query(`SELECT expiration FROM ${SCHEMA}.kv WHERE key = $1`, ["token:user-1:g1:t1"])).rows[0];
                assert.equal(Number(shortTtl.expiration), nowSeconds + 10, "remaining TTL below 60 seconds is preserved exactly");
                const second = await pg.withConnection((conn) => migrateLegacyOAuthKv(conn, legacy, () => now));
                assert.deepEqual(second, { migrated: false, copied: 0, expired: 0 });
        } finally {
                await pg.close();
        }
});

test("legacy migration skips keys that expired before the transaction", { skip: pgSkip }, async () => {
        const d = await db();
        await d.pool.query(`DELETE FROM ${SCHEMA}.kv`);
        const now = 1_800_000_000_000;
        const legacy = new FakeLegacyKv(new Map([
                ["client:live", { value: "live" }],
                ["client:dead", { value: "dead", expiration: Math.floor(now / 1000) - 1 }],
        ]));
        assert.deepEqual(await readLegacyKv(legacy), [
                { key: "client:dead", value: "dead", expiration: Math.floor(now / 1000) - 1 },
                { key: "client:live", value: "live" },
        ]);
        const result = await createWorkerPg(d.url, () => now).withConnection((conn) => migrateLegacyOAuthKv(conn, legacy, () => now));
        assert.deepEqual(result, { migrated: true, copied: 1, expired: 1 });
        const pg = createWorkerPg(d.url, () => now);
        try {
                assert.equal(await pg.kv.get("client:live", "text"), "live");
                assert.equal(await pg.kv.get("client:dead", "text"), null);
        } finally {
                await pg.close();
        }
});
