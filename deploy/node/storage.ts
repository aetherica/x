// Opens the configured storage for the portable Node runtime and the Vercel function adapter.
// PostgreSQL: checks the schema first and refuses to start on a mismatch; SQLite: one file per owner.
import { join } from "node:path";
import pg from "pg";
import type { NodeConfig } from "./config.ts";
import { SqliteKv } from "./kv.ts";
import { OwnerStorage } from "./owners.ts";
import { PgKv } from "./pg-kv.ts";
import { PgOwnerStore, type PgOwnerOptions } from "./pg-owners.ts";
import { assertSchema } from "./pg-migrations.ts";
import { pgAccountsDb, sqliteAccountsDb } from "./accounts-db.ts";
import type { SqlDatabase } from "../cloudflare-ts/src/accounts.ts";

export type KvStore = SqliteKv | PgKv;
export type OwnerStore = OwnerStorage | PgOwnerStore;

export interface OpenedStorage {
	kv: KvStore;
	owners: OwnerStore;
	/** The PostgreSQL pool when STORAGE=postgres. */
	pool: pg.Pool | null;
	accounts: SqlDatabase & { close?(): void };
}

function log(evt: string, fields: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ evt, ...fields }));
}

export async function openStorage(config: NodeConfig, hooks?: PgOwnerOptions["hooks"]): Promise<OpenedStorage> {
	const s = config.storage;
	if (s.kind === "sqlite") {
		return {
			kv: new SqliteKv(join(config.dataDir, "oauth-kv.sqlite")),
			owners: new OwnerStorage(config.dataDir, config.appVars),
			pool: null,
			accounts: sqliteAccountsDb(join(config.dataDir, "accounts.sqlite")),
		};
	}
	const pool = new pg.Pool(s.db.pool);
	pool.on("error", (e) => log("rigorx_error", { where: "pg_pool", error: e.message })); // idle-client errors must not crash the process
	try {
		await assertSchema(pool);
	} catch (e) {
		await pool.end().catch(() => {});
		throw e;
	}
	const owners = new PgOwnerStore(pool, {
		dataDir: config.dataDir, limits: config.appVars, secret: s.ownerKeySecret, previousSecret: s.previousOwnerKeySecret,
		maxSnapshotBytes: s.maxSnapshotBytes, maxAttempts: s.maxAttempts, ...(hooks ? { hooks } : {}),
	});
	return { kv: new PgKv(pool), owners, pool, accounts: pgAccountsDb(pool) };
}
