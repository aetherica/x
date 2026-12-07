// PostgreSQL implementations of the two small storage interfaces the OAuth provider and the
// account registry use. Shared by the Node runtime (deploy/node/pg-kv.ts, accounts-db.ts) and by
// the Cloudflare Worker over Hyperdrive (pg-worker.ts). This module imports no node:fs or
// node:sqlite, so it is safe in the Worker bundle.
//
// KV semantics match Workers KV where the OAuth code depends on them: expirationTtl/expiration
// with the 60-second minimum, expired keys read as missing and are not listed, byte-order listing
// with exact prefix and an opaque cursor, and JSON reads. Writes are immediately consistent.
import type { SqlDatabase, SqlStatement } from "./accounts.ts";
import { SCHEMA, translateSql } from "./pg-schema.ts";

const MIN_TTL_SECONDS = 60;
const MAX_LIST = 1000;
const T = `${SCHEMA}.kv`;

type GetType = "text" | "json";
export interface PutOptions { expirationTtl?: number; expiration?: number; metadata?: unknown }
export interface ListOptions { prefix?: string | null; limit?: number; cursor?: string | null }
export interface ListKey { name: string; expiration?: number; metadata?: unknown }

export interface PgResult { rows: any[]; rowCount: number | null }
export interface PgQueryConfig { text: string; values?: unknown[]; types?: unknown }
export type PgQueryInput = string | PgQueryConfig;
export interface PgQueryable { query(input: PgQueryInput, values?: unknown[]): Promise<PgResult> }
export interface PgConnection extends PgQueryable { release(): void }
export interface PgConnectable extends PgQueryable { connect(): Promise<PgConnection> }

const base64url = {
        encode(text: string): string {
                let binary = "";
                for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
                return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        },
        decode(text: string): string {
                const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
                const binary = atob(padded);
                return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
        },
};

export class PgKv {
        private readonly db: PgQueryable;
        private readonly now: () => number;

        constructor(db: PgQueryable, now: () => number = Date.now) {
                this.db = db;
                this.now = now;
        }

        private seconds(): number {
                return Math.floor(this.now() / 1000);
        }

        async get(key: string, options?: GetType | { type?: GetType; cacheTtl?: number }): Promise<unknown> {
                const type = typeof options === "string" ? options : options?.type ?? "text";
                if (type !== "text" && type !== "json") throw new TypeError(`KV get type "${type}" is not supported on this runtime`);
                const r = await this.db.query(`SELECT value FROM ${T} WHERE key = $1 AND (expiration IS NULL OR expiration > $2)`, [key, this.seconds()]);
                if (!r.rows.length) return null;
                const value = String(r.rows[0].value);
                return type === "json" ? JSON.parse(value) : value;
        }

        async put(key: string, value: string, options: PutOptions = {}): Promise<void> {
                if (typeof key !== "string" || key === "") throw new TypeError("KV key must be a non-empty string");
                if (typeof value !== "string") throw new TypeError("KV value must be a string on the Node runtime");
                let expiration: number | null = null;
                if (options.expirationTtl !== undefined) {
                        if (!(options.expirationTtl >= MIN_TTL_SECONDS)) throw new Error(`Invalid expiration_ttl of ${options.expirationTtl}. Expiration TTL must be at least ${MIN_TTL_SECONDS}.`);
                        expiration = this.seconds() + Math.floor(options.expirationTtl);
                } else if (options.expiration !== undefined) {
                        if (!(options.expiration >= this.seconds() + MIN_TTL_SECONDS)) throw new Error(`Invalid expiration of ${options.expiration}. Expiration times must be at least ${MIN_TTL_SECONDS} seconds in the future.`);
                        expiration = Math.floor(options.expiration);
                }
                await this.write(key, value, expiration, options.metadata);
        }

        /**
         * Writes a key with its exact absolute expiration, without the 60-second minimum. Used only
         * by the one-time legacy OAuth KV migration, which must preserve remaining TTLs verbatim.
         */
        async putImported(key: string, value: string, expiration: number | null, metadata?: unknown): Promise<void> {
                if (typeof key !== "string" || key === "") throw new TypeError("KV key must be a non-empty string");
                if (typeof value !== "string") throw new TypeError("KV value must be a string");
                await this.write(key, value, expiration === null ? null : Math.floor(expiration), metadata);
        }

        private async write(key: string, value: string, expiration: number | null, metadata: unknown): Promise<void> {
                const storedMetadata = metadata === undefined ? null : JSON.stringify(metadata);
                await this.db.query(
                        `INSERT INTO ${T}(key, value, expiration, metadata) VALUES($1, $2, $3, $4) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expiration = EXCLUDED.expiration, metadata = EXCLUDED.metadata`,
                        [key, value, expiration, storedMetadata],
                );
        }

        async delete(key: string): Promise<void> {
                await this.db.query(`DELETE FROM ${T} WHERE key = $1`, [key]);
        }

        async list(options: ListOptions = {}): Promise<{ keys: ListKey[]; list_complete: boolean; cursor?: string }> {
                const limit = Math.min(Math.max(1, options.limit ?? MAX_LIST), MAX_LIST);
                const prefix = options.prefix ?? "";
                const after = options.cursor ? base64url.decode(options.cursor) : "";
                // starts_with: exact prefix ("%" and "_" are literal); COLLATE "C": byte order, as Workers KV lists.
                const r = await this.db.query(
                        `SELECT key, expiration, metadata FROM ${T} WHERE starts_with(key, $1) AND key > $2 AND (expiration IS NULL OR expiration > $3) ORDER BY key LIMIT $4`,
                        [prefix, after, this.seconds(), limit + 1],
                );
                const rows = r.rows as { key: string; expiration: string | null; metadata: string | null }[];
                const page = rows.slice(0, limit);
                const keys = page.map((row) => {
                        const k: ListKey = { name: row.key };
                        if (row.expiration !== null) k.expiration = Number(row.expiration);
                        if (row.metadata !== null) k.metadata = JSON.parse(row.metadata);
                        return k;
                });
                return rows.length <= limit ? { keys, list_complete: true } : { keys, list_complete: false, cursor: base64url.encode(page[page.length - 1]!.key) };
        }

        /** Deletes expired keys; returns how many. Run periodically by the server. */
        async purgeExpired(): Promise<number> {
                const r = await this.db.query(`DELETE FROM ${T} WHERE expiration IS NOT NULL AND expiration <= $1`, [this.seconds()]);
                return r.rowCount ?? 0;
        }

        /** The connection is owned by the caller; nothing to close here. */
        close(): void {}
}

interface Bound extends SqlStatement {
        readonly sql: string;
        readonly values: unknown[];
}

export interface PgTypeParsers { getTypeParser(oid: number, format?: string): (value: string) => unknown }

/**
 * The account registry's tables in PostgreSQL (rigorx_private, migration 2). `types` is the
 * caller's pg type-parser override (bigint results as JS numbers, as the registry expects).
 */
export function pgAccountsDb(db: PgConnectable, types?: PgTypeParsers): SqlDatabase {
        const query = (c: PgQueryable, s: Bound): Promise<PgResult> => c.query({ text: translateSql(s.sql), values: s.values, ...(types ? { types } : {}) });
        const stmt = (sql: string, values: unknown[] = []): Bound => {
                const self: Bound = {
                        sql,
                        values,
                        bind: (...v: unknown[]) => stmt(sql, v),
                        first: async <T>() => ((await query(db, self)).rows[0] as T) ?? null,
                        all: async <T>() => ({ results: (await query(db, self)).rows as T[] }),
                        run: async () => ({ changes: (await query(db, self)).rowCount ?? 0 }),
                };
                return self;
        };
        return {
                prepare: (sql) => stmt(sql),
                batch: async (statements) => {
                        const client = await db.connect();
                        try {
                                await client.query("BEGIN");
                                const out: unknown[] = [];
                                for (const s of statements as Bound[]) out.push({ changes: (await query(client, s)).rowCount ?? 0 });
                                await client.query("COMMIT");
                                return out;
                        } catch (e) {
                                await client.query("ROLLBACK").catch(() => {});
                                throw e;
                        } finally {
                                client.release();
                        }
                },
        };
}
