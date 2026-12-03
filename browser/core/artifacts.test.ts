import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sweepArtifacts } from "./artifacts.ts";

test("artifact sweep removes only artifacts older than the retention window", async () => {
  const root = await mkdtemp(join(tmpdir(), "aetherica-artifacts-"));
  try {
    await mkdir(join(root, "downloads"), { recursive: true });
    const oldFile = join(root, "downloads", "old.txt");
    const newFile = join(root, "screenshots.png");
    await writeFile(oldFile, "old");
    await writeFile(newFile, "new");
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(oldFile, old, old);
    const result = await sweepArtifacts({ root, maxAgeMs: 15 * 60_000 });
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(join(root, "downloads"))).length, 0);
    assert.deepEqual((await readdir(root)).sort(), ["downloads", "screenshots.png"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
