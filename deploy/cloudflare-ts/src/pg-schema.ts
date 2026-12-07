// The private PostgreSQL schema shared by the Node runtime and the Cloudflare Worker. Kept free of
// node:fs and node:sqlite so the Worker bundle can include it.

export const SCHEMA = "rigorx_private";

/**
 * Translates the account registry's SQLite statements to PostgreSQL: `?` placeholders (outside
 * quotes) to `$n`, `INSERT OR IGNORE INTO t (...) VALUES (...)` to `INSERT ... ON CONFLICT DO
 * NOTHING`, and the registry's two tables to the private schema. Anything else is passed through
 * unchanged.
 */
export function translateSql(sql: string): string {
        let n = 0;
        let out = "";
        let quote: string | null = null;
        for (const ch of sql) {
                if (quote) {
                        if (ch === quote) quote = null;
                        out += ch;
                } else if (ch === "'" || ch === '"') {
                        quote = ch;
                        out += ch;
                } else if (ch === "?") {
                        out += `$${++n}`;
                } else out += ch;
        }
        let ignore = false;
        out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, () => { ignore = true; return "INSERT INTO"; });
        out = out.replace(/\b(FROM|JOIN|INTO|UPDATE)\s+(accounts|identities)\b/gi, (_m, kw: string, table: string) => `${kw} ${SCHEMA}.${table.toLowerCase()}`);
        return ignore ? `${out.trimEnd()} ON CONFLICT DO NOTHING` : out;
}
