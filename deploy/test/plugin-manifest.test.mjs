import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const plugin = await readJson("../../plugins/rigor-x/plugin.json");
const codex = await readJson("../../plugins/rigor-x/.codex-plugin/plugin.json");
const mcp = await readJson("../../plugins/rigor-x/mcp.json");
const codexMcp = await readJson("../../plugins/rigor-x/.mcp.json");
const canonicalEndpoint = "https://x.aetherica.workers.dev/mcp";
const authEndpoints = {
  authorizationUrl: "https://x.aetherica.workers.dev/authorize",
  tokenUrl: "https://x.aetherica.workers.dev/token",
};

test("release-controlled plugin manifests share one semantic version", () => {
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(codex.version, plugin.version);
  assert.equal(codex.name, plugin.name);
});

test("both package formats use the canonical X Streamable HTTP OAuth/CIMD endpoint", () => {
  const server = mcp.mcpServers?.rigorx;
  assert.ok(server);
  assert.equal(server.type, "streamable-http");
  assert.equal(server.url, canonicalEndpoint);
  assert.equal(server.extensions?.["com.openai"]?.auth?.type, "oauth");
  assert.equal(server.extensions?.["com.openai"]?.auth?.client?.mode, "cimd");
  assert.deepEqual(
    {
      authorizationUrl: server.extensions["com.openai"].auth.authorizationUrl,
      tokenUrl: server.extensions["com.openai"].auth.tokenUrl,
    },
    authEndpoints,
  );
  const codexServer = codexMcp.mcpServers?.rigorx;
  assert.equal(codexServer?.type, "http");
  assert.equal(codexServer?.url, canonicalEndpoint);
  assert.deepEqual(
    {
      authorizationUrl: codexServer.extensions?.["com.openai"]?.auth?.authorizationUrl,
      tokenUrl: codexServer.extensions?.["com.openai"]?.auth?.tokenUrl,
    },
    authEndpoints,
  );
  assert.equal(codexServer.extensions["com.openai"].auth.type, "oauth");
  assert.equal(codexServer.extensions["com.openai"].auth.client.mode, "cimd");
  assert.equal(codexMcp.mcpServers?.rigorx?.url, canonicalEndpoint);
  assert.equal(new URL(codexMcp.mcpServers.rigorx.url).hostname, "x.aetherica.workers.dev");
});

test("the release README states the package's semantic version", async () => {
  const readme = await readFile(new URL("../../plugins/rigor-x/README.md", import.meta.url), "utf8");
  assert.match(readme, /\*\*Release version:\*\*\s*`1\.0\.4`/);
  assert.doesNotMatch(readme, /1\.0\.3/);
});

test("root and Codex plugin manifests have identical user-facing capability metadata", () => {
  assert.deepEqual(codex.interface.capabilities, plugin.extensions["com.openai"].interface.capabilities);
  assert.equal(codex.interface.longDescription, plugin.extensions["com.openai"].interface.longDescription);
});

test("the published package declares persistent vector-memory search and delete capabilities", () => {
  const rootCapabilities = plugin.extensions?.["com.openai"]?.interface?.capabilities ?? [];
  const codexCapabilities = codex.interface?.capabilities ?? [];
  for (const phrase of [
    "Store and search persistent multilingual vector memory with hybrid semantic and lexical retrieval",
    "Delete individual vector-memory records within the authenticated account"
  ]) {
    assert.ok(rootCapabilities.includes(phrase), "root manifest missing capability: " + phrase);
    assert.ok(codexCapabilities.includes(phrase), "Codex manifest missing capability: " + phrase);
  }
});
