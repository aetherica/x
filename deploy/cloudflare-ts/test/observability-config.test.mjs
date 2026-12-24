import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

test("production Worker observability never persists invocation payload logs", () => {
  assert.match(config, /"observability"\s*:\s*\{/);
  assert.match(config, /"logs"\s*:\s*\{/);
  assert.match(config, /"enabled"\s*:\s*true/);
  assert.match(config, /"invocation_logs"\s*:\s*false/);
});
