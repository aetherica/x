// Production deploy guard: deploy only a clean main checkout, tag the exact source commit, and
// refuse to deploy the shared-storage Worker without a real Hyperdrive configuration.
// Workers Builds exports WORKERS_CI_COMMIT_SHA/WORKERS_CI_BRANCH. Local production deploys
// must satisfy the same provenance checks and may not silently fall back to a "local" tag.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PLACEHOLDER_HYPERDRIVE_ID = "00000000-0000-0000-0000-000000000000";
// `wrangler hyperdrive create` returns 32 hex characters; older configurations may be UUID-shaped.
const HYPERDRIVE_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const isPlaceholder = (id) => id === PLACEHOLDER_HYPERDRIVE_ID || /^0{32}$/.test(id);

function git(args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail || r.status}`);
  }
  return r.stdout.trim();
}

/** Reads the HYPERDRIVE binding id from wrangler.jsonc without needing a JSONC parser. */
export function hyperdriveIdFromConfig(configText) {
  const match = configText.match(/"hyperdrive"\s*:\s*\[\s*\{[\s\S]*?"binding"\s*:\s*"HYPERDRIVE"[\s\S]*?"id"\s*:\s*"([^"]+)"/);
  if (!match || !match[1]) throw new Error("wrangler.jsonc must declare a HYPERDRIVE binding with an id");
  return match[1];
}

/**
 * Returns the config path to deploy and the Hyperdrive id in use. A real id in wrangler.jsonc is
 * used as-is. The committed placeholder is refused unless HYPERDRIVE_ID supplies the operator's
 * configuration; in that case a temporary same-directory config is written and removed after deploy.
 */
export function resolveHyperdriveConfig({ configPath, env }) {
  const text = readFileSync(configPath, "utf8");
  const configured = hyperdriveIdFromConfig(text);
  const override = (env.HYPERDRIVE_ID ?? "").trim();
  if (override && !HYPERDRIVE_ID.test(override)) {
    throw new Error("HYPERDRIVE_ID must be the configuration id returned by `wrangler hyperdrive create`");
  }
  const chosen = override || configured;
  if (isPlaceholder(chosen)) {
    throw new Error(
      "Production deploy blocked: the HYPERDRIVE binding still has the placeholder id. " +
        "Activate the rigorx_cf_worker role, create a caching-disabled Hyperdrive configuration for the shared Supabase database, " +
        "and set the HYPERDRIVE_ID secret (or commit the real id). See docs/infra/shared-oauth-storage-runbook.md.",
    );
  }
  if (!HYPERDRIVE_ID.test(chosen)) throw new Error(`HYPERDRIVE binding id is not a Hyperdrive configuration id: ${chosen}`);
  if (!override) return { configPath, hyperdriveId: chosen, temporary: false };
  const temporary = resolve(configPath, "..", `.wrangler.production-${process.pid}.jsonc`);
  writeFileSync(temporary, text.replace(configured, chosen), { mode: 0o600 });
  return { configPath: temporary, hyperdriveId: chosen, temporary: true };
}

export function deploy() {
  const head = git(["rev-parse", "HEAD"]);
  const branch = process.env.WORKERS_CI_BRANCH || git(["branch", "--show-current"]);
  const sha = process.env.WORKERS_CI_COMMIT_SHA || head;

  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("Production deploy requires a full 40-character commit SHA.");
  }
  if (sha !== head) {
    throw new Error(`Build SHA mismatch: CI reports ${sha}, checkout HEAD is ${head}.`);
  }
  if (branch !== "main") {
    throw new Error(`Production deploy blocked: expected branch main, got ${branch || "(detached/unknown)"}.`);
  }
  const dirty = git(["status", "--porcelain"]);
  if (dirty) {
    throw new Error("Production deploy blocked: checkout is dirty. Commit all source/config changes first.");
  }

  const config = resolveHyperdriveConfig({ configPath: "wrangler.jsonc", env: process.env });
  const tag = sha.slice(0, 12);
  const message = `commit ${sha} (main; provenance-guarded)`;
  console.log(`deploying rigorx-mcp version tag ${tag}: ${message}`);
  console.log(`HYPERDRIVE configuration: ${config.hyperdriveId}`);
  try {
    const r = spawnSync("npx", [
      "wrangler", "deploy",
      "--config", config.configPath,
      "--tag", tag,
      "--message", message,
      ...process.argv.slice(2),
    ], { stdio: "inherit" });
    return r.status ?? 1;
  } finally {
    if (config.temporary) rmSync(config.configPath, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(deploy());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
