// The account registry's database on the Node runtime. The shared AccountRegistry (accounts.ts)
// speaks a small D1-shaped interface (SqlDatabase); on Cloudflare that is the D1 binding ACCOUNTS_DB.
// Here it is either:
//   - sqliteAccountsDb: a SQLite file in DATA_DIR running the D1 migration files themselves
//     (STORAGE=sqlite), or
//   - pgAccountsDb: the rigorx_private.accounts / identities tables (STORAGE=postgres, migration 2).
// Statements are the registry's own SQLite-dialect SQL; the PostgreSQL adapter translates the three
// constructs it uses (placeholders, INSERT OR IGNORE, table names) and nothing else. The PostgreSQL
// implementation is shared with the Cloudflare Worker over Hyperdrive
// (deploy/cloudflare-ts/src/pg-shared.ts), and the shared registry tests run against both adapters.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import pg from "pg";
import type { SqlDatabase, SqlStatement } from "../cloudflare-ts/src/accounts.ts";
import { pgAccountsDb as sharedPgAccountsDb, type PgConnectable } from "../cloudflare-ts/src/pg-shared.ts";

const D1_MIGRATIONS = fileURLToPath(new URL("../cloudflare-ts/migrations/accounts/", import.meta.url));
export { translateSql } from "../cloudflare-ts/src/pg-schema.ts";

interface Bound extends SqlStatement {
        readonly sql: string;
        readonly values: unknown[];
}

/** SQLite file with the D1 schema; migrations tracked with PRAGMA user_version (one per file). */
export function sqliteAccountsDb(path: string): SqlDatabase & { close(): void } {
        const db = new DatabaseSync(path);
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA foreign_keys = ON");
        db.exec("PRAGMA busy_timeout = 5000");
        const files = readdirSync(D1_MIGRATIONS).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
        const applied = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
        files.forEach((file, i) => {
                if (i < applied) return;
                db.exec("BEGIN");
                try {
                        db.exec(readFileSync(D1_MIGRATIONS + file, "utf8"));
                        db.exec(`PRAGMA user_version = ${i + 1}`);
                        db.exec("COMMIT");
                } catch (e) {
                        db.exec("ROLLBACK");
                        throw e;
                }
        });
        const stmt = (sql: string, values: unknown[] = []): Bound => ({
                sql,
                values,
                bind: (...v: unknown[]) => stmt(sql, v),
                first: async <T>() => (db.prepare(sql).get(...(values as never[])) as T) ?? null,
                all: async <T>() => ({ results: db.prepare(sql).all(...(values as never[])) as T[] }),
                run: async () => db.prepare(sql).run(...(values as never[])),
        });
        return {
                prepare: (sql) => stmt(sql),
                batch: async (statements) => {
                        db.exec("BEGIN");
                        try {
                                const out = (statements as Bound[]).map((s) => db.prepare(s.sql).run(...(s.values as never[])));
                                db.exec("COMMIT");
                                return out;
                        } catch (e) {
                                db.exec("ROLLBACK");
                                throw e;
                        }
                },
                close: () => db.close(),
        };
}

// COUNT(*) and other bigint results come back as JS numbers (the registry compares them with numbers).
const types = { getTypeParser: (oid: number, format?: string) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format as "text")) };

function connectable(pool: Pool): PgConnectable {
        return {
                query: (input, values) => pool.query(input as never, values as never) as never,
                connect: async () => {
                        const client = await pool.connect();
                        return {
                                query: (input, values) => client.query(input as never, values as never) as never,
                                release: () => client.release(),
                        };
                },
        };
}

/** The registry tables in PostgreSQL (rigorx_private, migration 2). */
export function pgAccountsDb(pool: Pool): SqlDatabase {
        return sharedPgAccountsDb(connectable(pool), types);
}
