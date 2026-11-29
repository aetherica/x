// Grants the least-privilege Neon runtime role access to the private application schema.
// Run only after the versioned migrations, using the staging database owner connection.
import pg from "pg";

const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const ca = process.env.DATABASE_CA_CERT ? process.env.DATABASE_CA_CERT.replace(/\\n/g, "\n") : undefined;
const client = new Client({
  connectionString: databaseUrl,
  // Full verification, like the server; Neon's public CA needs no DATABASE_CA_CERT.
  ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  application_name: "aetherica-neon-staging-access",
});

const schema = "rigorx_private";
const runtimeRole = "x_staging_app";

await client.connect();
try {
  await client.query("BEGIN");
  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${runtimeRole}`);
  const { rows } = await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename",
    [schema],
  );
  for (const { tablename } of rows) {
    const table = `${schema}."${String(tablename).replaceAll('"', '""')}"`;
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${table} TO ${runtimeRole}`);
    await client.query(`DROP POLICY IF EXISTS x_staging_app_access ON ${table}`);
    await client.query(
      `CREATE POLICY x_staging_app_access ON ${table} TO ${runtimeRole} USING (true) WITH CHECK (true)`,
    );
  }
  await client.query("COMMIT");
  console.log(JSON.stringify({ evt: "neon_staging_runtime_access", ok: true, tables: rows.length }));
} catch (error) {
  await client.query("ROLLBACK");
  console.error(JSON.stringify({ evt: "neon_staging_runtime_access", ok: false, error: error.message }));
  process.exitCode = 1;
} finally {
  await client.end();
}
