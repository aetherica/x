// PostgreSQL over Cloudflare Hyperdrive: the Worker's binding of the shared PostgreSQL adapters.
//
// The Worker must use the same Supabase database and the same rigorx_private.kv / accounts /
// identities tables as the Render Node runtime. There is deliberately no fallback to Workers KV or
// D1 for OAuth or account identity: two independent stores would split grants, tokens and accounts
// across runtimes. If HYPERDRIVE is missing the Worker fails closed.
//
// Hyperdrive query caching must be disabled for this binding (`wrangler hyperdrive create ...
// --caching-disabled` or `wrangler hyperdrive update ... --caching-disabled`). OAuth grants and
// tokens are read-after-write data; a cached SELECT would be unsafe.
import pg from "pg";
import type { Client } from "pg";
import { PgKv, pgAccountsDb as sharedPgAccountsDb, type PgConnectable, type PgConnection, type PgQueryable } from "./pg-shared.ts";
import type { SqlDatabase } from "./accounts.ts";

export interface HyperdriveBinding { connectionString: string }
export interface HyperdriveEnv { HYPERDRIVE?: HyperdriveBinding }

export class HyperdriveMissingError extends Error {}

/** The connection string, or a fail-closed error. Never falls back to another store. */
export function requireHyperdrive(env: HyperdriveEnv): string {
        const connectionString = env.HYPERDRIVE?.connectionString;
        if (typeof connectionString !== "string" || connectionString.trim() === "") {
                throw new HyperdriveMissingError("HYPERDRIVE is required: OAuth and account storage are shared with the Render runtime through this binding");
        }
        return connectionString;
}

// COUNT(*) and other bigint results come back as JS numbers (the account registry expects numbers).
const types = { getTypeParser: (oid: number, format?: string) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format as "text")) };

const queryable = (client: Client): PgQueryable => ({
        query: (input, values) => client.query(input as never, values as never) as never,
});

export interface WorkerPg {
        kv: PgKv;
        accounts: SqlDatabase;
        /** A dedicated connection for a transaction (the legacy KV migration). */
        withConnection<T>(fn: (db: PgConnectable) => Promise<T>): Promise<T>;
        close(): Promise<void>;
}

/**
 * One lazily connected pg Client per request. Hyperdrive keeps the real database connection warm;
 * this client only speaks to Hyperdrive. `withConnection` opens a separate client for a transaction
 * so it cannot interleave with the request's KV reads.
 */
export function createWorkerPg(connectionString: string, now: () => number = Date.now): WorkerPg {
        if (typeof connectionString !== "string" || connectionString.trim() === "") throw new HyperdriveMissingError("HYPERDRIVE connection string is empty");
        let client: Client | null = null;
        const get = async (): Promise<Client> => {
                if (!client) {
                        const c = new pg.Client({ connectionString });
                        await c.connect();
                        client = c;
                }
                return client;
        };
        const root: PgQueryable = { query: async (input, values) => queryable(await get()).query(input, values) };
        const connectable: PgConnectable = {
                query: root.query,
                connect: async (): Promise<PgConnection> => {
                        // A batch is one transaction; use its own connection so a concurrent KV read
                        // cannot join the transaction on the request's shared client.
                        const c = new pg.Client({ connectionString });
                        await c.connect();
                        return {
                                query: (input, values) => c.query(input as never, values as never) as never,
                                release: () => { void c.end().catch(() => {}); },
                        };
                },
        };
        return {
                kv: new PgKv(root, now),
                accounts: sharedPgAccountsDb(connectable, types),
                async withConnection<T>(fn: (db: PgConnectable) => Promise<T>): Promise<T> {
                        const c = new pg.Client({ connectionString });
                        await c.connect();
                        const db: PgConnectable = {
                                query: (input, values) => c.query(input as never, values as never) as never,
                                connect: async () => ({ query: (input, values) => c.query(input as never, values as never) as never, release: () => {} }),
                        };
                        try {
                                return await fn(db);
                        } finally {
                                await c.end().catch(() => {});
                        }
                },
                async close(): Promise<void> {
                        const c = client;
                        client = null;
                        if (c) await c.end().catch(() => {});
                },
        };
}
