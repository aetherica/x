// The Workers KV subset the OAuth provider and auth.ts use, on PostgreSQL (rigorx_private.kv).
// The implementation is shared with the Cloudflare Worker over Hyperdrive
// (deploy/cloudflare-ts/src/pg-shared.ts), so both runtimes use exactly the same SQL and semantics.
import type { Pool } from "pg";
import { PgKv as SharedPgKv, type PgQueryable } from "../cloudflare-ts/src/pg-shared.ts";

export class PgKv extends SharedPgKv {
        constructor(pool: Pool, now: () => number = Date.now) {
                super({ query: (input, values) => pool.query(input as never, values as never) as never } as PgQueryable, now);
        }
}
