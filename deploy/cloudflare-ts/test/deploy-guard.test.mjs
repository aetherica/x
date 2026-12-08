import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PLACEHOLDER_HYPERDRIVE_ID, hyperdriveIdFromConfig, resolveHyperdriveConfig } from "../scripts/deploy.mjs";

// `wrangler hyperdrive create` returns 32 hex characters; the guard also keeps accepting UUID-shaped ids.
const REAL_ID = "c43c4e7c879247dc8de024698c97a7ca";
const LEGACY_UUID_ID = "11111111-2222-4333-8444-555555555555";
const config = (id) => `{
  // comment
  "hyperdrive": [
    { "binding": "HYPERDRIVE", "id": "${id}" }
  ]
}`;

function withConfig(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), "rigorx-deploy-"));
  const path = join(dir, "wrangler.jsonc");
  writeFileSync(path, text);
  try {
    return fn(path, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reads the HYPERDRIVE id and refuses the committed placeholder", () => {
  assert.equal(hyperdriveIdFromConfig(config(PLACEHOLDER_HYPERDRIVE_ID)), PLACEHOLDER_HYPERDRIVE_ID);
  withConfig(config(PLACEHOLDER_HYPERDRIVE_ID), (path) => {
    assert.throws(() => resolveHyperdriveConfig({ configPath: path, env: {} }), /placeholder id/);
  });
  withConfig(config("0".repeat(32)), (path) => {
    assert.throws(() => resolveHyperdriveConfig({ configPath: path, env: {} }), /placeholder id/);
  });
});

test("uses a real committed id without writing a temporary config", () => {
  for (const id of [REAL_ID, LEGACY_UUID_ID]) {
    withConfig(config(id), (path) => {
      const resolved = resolveHyperdriveConfig({ configPath: path, env: {} });
      assert.equal(resolved.hyperdriveId, id);
      assert.equal(resolved.configPath, path);
      assert.equal(resolved.temporary, false);
    });
  }
});

test("an operator HYPERDRIVE_ID replaces the placeholder only in a temporary config", () => {
  withConfig(config(PLACEHOLDER_HYPERDRIVE_ID), (path, dir) => {
    const resolved = resolveHyperdriveConfig({ configPath: path, env: { HYPERDRIVE_ID: REAL_ID } });
    assert.equal(resolved.hyperdriveId, REAL_ID);
    assert.equal(resolved.temporary, true);
    assert.notEqual(resolved.configPath, path);
    assert.equal(resolved.configPath.startsWith(dir), true);
    const written = readFileSync(resolved.configPath, "utf8");
    assert.match(written, new RegExp(REAL_ID));
    assert.doesNotMatch(written, new RegExp(PLACEHOLDER_HYPERDRIVE_ID));
    rmSync(resolved.configPath, { force: true });
  });
});

test("a malformed operator HYPERDRIVE_ID is refused", () => {
  withConfig(config(PLACEHOLDER_HYPERDRIVE_ID), (path) => {
    assert.throws(() => resolveHyperdriveConfig({ configPath: path, env: { HYPERDRIVE_ID: "not-a-hyperdrive-id" } }), /configuration id/);
  });
});
