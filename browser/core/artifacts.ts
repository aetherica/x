import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/** Root for private browser artifacts (screenshots, downloads); never served over HTTP. */
export function artifactRoot(): string {
  return join(tmpdir(), "aetherica-browser");
}

export async function artifactDir(...segments: string[]): Promise<string> {
  const dir = join(artifactRoot(), ...segments);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Delete artifacts older than `maxAgeMs`. The MCP registry deletes an artifact after embedding it;
 * this sweep removes files left by a crash, a client disconnect or a failed read.
 */
export async function sweepArtifacts(options: { root?: string; maxAgeMs?: number; now?: number } = {}): Promise<{ removed: number }> {
  const root = options.root ?? artifactRoot();
  const maxAgeMs = Math.max(60_000, options.maxAgeMs ?? 15 * 60_000);
  const cutoff = (options.now ?? Date.now()) - maxAgeMs;
  let removed = 0;
  async function walk(dir: string): Promise<void> {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      try {
        if (entry.isDirectory()) { await walk(path); continue; }
        const info = await stat(path);
        if (info.mtimeMs <= cutoff) { await rm(path, { force: true }); removed++; }
      } catch { /* a file removed concurrently is already gone */ }
    }
  }
  await walk(root);
  return { removed };
}
