// One-time, idempotent migration of the legacy Cloudflare Workers KV namespace (OAUTH_KV) into the
// shared PostgreSQL rigorx_private.kv. It runs before the Worker serves OAuth traffic from the
// shared store. The legacy binding is only ignored once the marker row is committed in Postgres.
//
// Values are copied byte-for-byte as text, with their exact absolute expiration and metadata. The
// migration never logs or returns key names or values; it returns counts only.
import { PgKv, type PgQueryable } from "./pg-shared.ts";

export const OAUTH_KV_MIGRATION_MARKER = "__rigorx_internal__:oauth_kv_legacy_migrated:v1";
const MIGRATION_LOCK = "482374982374982374";

export interface LegacyKvKey { name: string; expiration?: number; metadata?: unknown }
export interface LegacyKvPage { keys: LegacyKvKey[]; list_complete: boolean; cursor?: string }
export interface LegacyKv {
        list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<LegacyKvPage>;
        get(key: string, type: "text"): Promise<string | null>;
}

export interface LegacyEntry { key: string; value: string; expiration?: number; metadata?: unknown }
export interface MigrationResult { migrated: boolean; copied: number; expired: number }

/** Reads every live key from the legacy namespace. Values stay in memory only until the transaction commits. */
export async function readLegacyKv(kv: LegacyKv): Promise<LegacyEntry[]> {
        const entries: LegacyEntry[] = [];
        let cursor: string | undefined;
        for (;;) {
                const page = await kv.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
                for (const key of page.keys) {
                        const value = await kv.get(key.name, "text");
                        if (value === null) continue; // expired between list and read
                        entries.push({
                                key: key.name,
                                value,
                                ...(key.expiration !== undefined ? { expiration: key.expiration } : {}),
                                ...(key.metadata !== undefined ? { metadata: key.metadata } : {}),
                        });
                }
                if (page.list_complete) return entries;
                if (!page.cursor) throw new Error("legacy OAuth KV list returned no cursor");
                cursor = page.cursor;
        }
}

/**
 * Copies the legacy keys into rigorx_private.kv and commits a marker in the same transaction. A
 * second run (or another isolate) sees the marker and does nothing. The advisory transaction lock
 * serializes concurrent first runs; a failed run rolls back and is retried by the next request.
 */
export async function migrateLegacyOAuthKv(db: PgQueryable, legacy: LegacyKv, now: () => number = Date.now): Promise<MigrationResult> {
        const kv = new PgKv(db, now);
        if ((await kv.get(OAUTH_KV_MIGRATION_MARKER, "text")) !== null) return { migrated: false, copied: 0, expired: 0 };

        const entries = await readLegacyKv(legacy);
        const nowSeconds = Math.floor(now() / 1000);

        await db.query("BEGIN");
        try {
                await db.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK]);
                if ((await kv.get(OAUTH_KV_MIGRATION_MARKER, "text")) !== null) {
                        await db.query("COMMIT");
                        return { migrated: false, copied: 0, expired: 0 };
                }
                let copied = 0;
                let expired = 0;
                for (const entry of entries) {
                        if (entry.expiration !== undefined && entry.expiration <= nowSeconds) {
                                expired++;
                                continue;
                        }
                        await kv.putImported(entry.key, entry.value, entry.expiration ?? null, entry.metadata);
                        copied++;
                }
                await kv.putImported(OAUTH_KV_MIGRATION_MARKER, JSON.stringify({ version: 1, migrated_at: new Date(now()).toISOString(), copied }), null, undefined);
                await db.query("COMMIT");
                return { migrated: true, copied, expired };
        } catch (error) {
                await db.query("ROLLBACK").catch(() => {});
                throw error;
        }
}
