import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderSummary, summarizeIdentity, validateManifest } from "../scripts/verify-release-manifest.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(await readFile(new URL("../release-manifest.json", import.meta.url), "utf8"));
const clone = () => structuredClone(manifest);
const provider = (value, id) => value.providers.find((entry) => entry.id === id);

test("the release manifest is valid and names the source of truth and provider roles", async () => {
        assert.deepEqual(await validateManifest(manifest, { repoRoot }), []);
        assert.deepEqual(manifest.source_of_truth, { provider: "github", repository: "aetherica/x", branch: "main" });
        assert.equal(manifest.schema_version, 1);
        assert.equal(manifest.contracts.contract_version, "2.1.0");
        assert.equal(manifest.contracts.gate, "2.3.0");
        assert.equal(manifest.canonical.oauth_issuer, "https://x.aetherica.workers.dev");
        assert.equal(manifest.canonical.core_resource, "https://x.aetherica.workers.dev/mcp");
        assert.equal(provider(manifest, "cloudflare-core").role, "production-control-plane");
        assert.equal(provider(manifest, "cloudflare-core").canonical_role, "canonical-issuer-and-core-resource");
        assert.equal(provider(manifest, "render-runtime").role, "compatibility-staging");
        assert.equal(provider(manifest, "render-runtime").canonical_role, "gated-browser-resource-and-compatibility");
        assert.equal(provider(manifest, "render-staging").role, "divergent-staging");
        assert.equal(provider(manifest, "render-browser-mcp-legacy").role, "legacy-duplicate");
        assert.equal(provider(manifest, "vercel-project").role, "ingress-proxy");
        assert.equal(provider(manifest, "vercel-project").canonical_role, "ingress-only");
});

test("one canonical issuer owns /mcp; Render Browser MCP is a declared gated resource", async () => {
        const cloudflare = provider(manifest, "cloudflare-core");
        const render = provider(manifest, "render-runtime");
        assert.equal(manifest.canonical.browser_mcp.status, "gated");
        assert.equal(manifest.canonical.browser_mcp.canonical, false);
        assert.equal(manifest.canonical.browser_mcp.issuer, render.endpoint);
        assert.equal(manifest.canonical.browser_mcp.resource, `${render.endpoint}${manifest.contracts.browser_resource_path}`);
        assert.equal(cloudflare.browser_mcp, false);
        assert.deepEqual(cloudflare.resources, [manifest.contracts.core_resource_path]);
        assert.equal(render.browser_mcp, true);
        assert.equal(render.browser_mcp_gated, true);
        assert.equal(render.browser_mcp_canonical, false);
        assert.deepEqual(render.resources.sort(), [manifest.contracts.core_resource_path, manifest.contracts.browser_resource_path].sort());
        assert.notEqual(manifest.contracts.core_resource_path, manifest.contracts.browser_resource_path);
        assert.notEqual(render.oauth_issuer, cloudflare.oauth_issuer);
});

test("Vercel is not claimed as an HTTP MCP runtime", async () => {
        const vercel = provider(manifest, "vercel-project");
        assert.equal(vercel.http_mcp, false);
        assert.equal(vercel.endpoint, null);
        assert.equal(vercel.root_directory, "browser");
        assert.equal(vercel.entrypoint, "browser/server.ts");
        assert.equal(vercel.ingress_entrypoint, "browser/api/ingress.ts");
        assert.deepEqual(vercel.ingress_verification, {
                mode: "read-only",
                script: "deploy/scripts/verify-vercel-ingress.mjs",
                bypass_env: "VERCEL_AUTOMATION_BYPASS_SECRET",
                default_scope: "canonical-only",
                browser_scope_flag: "--include-browser",
        });
        assert.deepEqual(vercel.ingress_routes, {
                "/mcp": "https://x.aetherica.workers.dev",
                "/.well-known/oauth-protected-resource/mcp": "https://x.aetherica.workers.dev",
                "/browser-mcp": "https://x-8xah.onrender.com",
                "/.well-known/oauth-protected-resource/browser-mcp": "https://x-8xah.onrender.com",
        });
        const source = await readFile(new URL("../../browser/server.ts", import.meta.url), "utf8");
        assert.match(source, /node:readline/);
        assert.doesNotMatch(source, /\bcreateServer\s*\(|node:http|\.listen\s*\(/);
});

test("duplicate provider IDs and non-main source branches are refused", async () => {
        const duplicate = clone();
        duplicate.providers.push(structuredClone(duplicate.providers[0]));
        assert.match((await validateManifest(duplicate, { repoRoot })).join("\n"), /duplicate provider id/);

        const wrongSource = clone();
        wrongSource.source_of_truth.branch = "staging";
        assert.match((await validateManifest(wrongSource, { repoRoot })).join("\n"), /source_of_truth\.branch must be main/);

        const wrongProviderBranch = clone();
        provider(wrongProviderBranch, "render-runtime").source_branch = "staging";
        assert.match((await validateManifest(wrongProviderBranch, { repoRoot })).join("\n"), /only render-staging may track a non-main branch/);
});

test("audience and runtime-role violations are refused", async () => {
        const cloudflareBrowser = clone();
        const cloudflare = provider(cloudflareBrowser, "cloudflare-core");
        cloudflare.browser_mcp = true;
        cloudflare.resources.push(cloudflareBrowser.contracts.browser_resource_path);
        assert.match((await validateManifest(cloudflareBrowser, { repoRoot })).join("\n"), /cloudflare-core must not expose/);

        const sharedAudience = clone();
        sharedAudience.contracts.browser_resource_path = sharedAudience.contracts.core_resource_path;
        assert.match((await validateManifest(sharedAudience, { repoRoot })).join("\n"), /distinct OAuth audiences/);

        const vercelHttp = clone();
        const vercel = provider(vercelHttp, "vercel-project");
        vercel.http_mcp = true;
        vercel.endpoint = "https://example.invalid";
        vercel.resources = ["/mcp"];
        vercel.live_check = false;
        assert.match((await validateManifest(vercelHttp, { repoRoot })).join("\n"), /vercel-project must not claim an HTTP MCP runtime/);
});

test("canonical issuer and ingress-route violations are refused", async () => {
        const wrongIssuer = clone();
        wrongIssuer.canonical.oauth_issuer = "https://evil.example";
        assert.match((await validateManifest(wrongIssuer, { repoRoot })).join("\n"), /canonical\.oauth_issuer must be/);

        const gatedReusesCanonical = clone();
        gatedReusesCanonical.canonical.browser_mcp.issuer = gatedReusesCanonical.canonical.oauth_issuer;
        gatedReusesCanonical.canonical.browser_mcp.resource = `${gatedReusesCanonical.canonical.oauth_issuer}/browser-mcp`;
        assert.match((await validateManifest(gatedReusesCanonical, { repoRoot })).join("\n"), /must not reuse the canonical issuer/);

        const renderClaimsCanonical = clone();
        provider(renderClaimsCanonical, "render-runtime").oauth_issuer = renderClaimsCanonical.canonical.oauth_issuer;
        assert.match((await validateManifest(renderClaimsCanonical, { repoRoot })).join("\n"), /render-runtime oauth_issuer must equal canonical\.browser_mcp\.issuer/);

        const wrongRoute = clone();
        provider(wrongRoute, "vercel-project").ingress_routes["/mcp"] = "https://evil.example";
        assert.match((await validateManifest(wrongRoute, { repoRoot })).join("\n"), /ingress_routes\[\/mcp\] must be/);

        const vercelIssuer = clone();
        provider(vercelIssuer, "vercel-project").oauth_issuer = vercelIssuer.canonical.oauth_issuer;
        assert.match((await validateManifest(vercelIssuer, { repoRoot })).join("\n"), /vercel-project must not claim an OAuth issuer/);

        const writableVerification = clone();
        provider(writableVerification, "vercel-project").ingress_verification.mode = "deploy";
        assert.match((await validateManifest(writableVerification, { repoRoot })).join("\n"), /ingress_verification\.mode must be read-only/);

        const missingVerificationScript = clone();
        provider(missingVerificationScript, "vercel-project").ingress_verification.script = "deploy/scripts/does-not-exist.mjs";
        assert.match((await validateManifest(missingVerificationScript, { repoRoot })).join("\n"), /ingress verification script does not exist/);
});

test("identity summary never treats green health alone as synchronization", () => {
        const entry = (id, tag, health = true) => ({ id, identity: { tag, health_ok: health, release_identity: "worker_version_tag", matches_expected: null } });
        const expected = "a".repeat(40);
        assert.equal(summarizeIdentity([entry("cloudflare-core", "aaaaaaaaaaaa"), entry("render-runtime", "aaaaaaaaaaaa")], expected).synchronized, true);
        assert.equal(summarizeIdentity([entry("cloudflare-core", "aaaaaaaaaaaa"), entry("render-runtime", "bbbbbbbbbbbb")], expected).synchronized, false);
        assert.equal(summarizeIdentity([entry("cloudflare-core", "aaaaaaaaaaaa"), entry("render-runtime", "aaaaaaaaaaaa", false)], expected).synchronized, false);
        assert.equal(summarizeIdentity([entry("cloudflare-core", "aaaaaaaaaaaa"), entry("render-runtime", null)], expected).synchronized, false);
        const mismatch = summarizeIdentity([entry("cloudflare-core", "bbbbbbbbbbbb")], expected);
        assert.equal(mismatch.synchronized, false);
        assert.deepEqual(mismatch.mismatched, ["cloudflare-core"]);
        assert.equal(summarizeIdentity([], expected).synchronized, false);
});

test("missing referenced configuration is refused", async () => {
        const broken = clone();
        provider(broken, "render-runtime").config_paths.push("deploy/node/does-not-exist");
        assert.match((await validateManifest(broken, { repoRoot })).join("\n"), /referenced config path does not exist/);
});

test("the evidence summary renders version and not-checked reasons", () => {
        const summary = renderSummary({
                generated_at: "2026-12-07T00:00:00.000Z",
                source_of_truth: { provider: "github", repository: "aetherica/x", branch: "main" },
                contracts: manifest.contracts,
                expected_sha: "a".repeat(40),
                identity: {
                        synchronized: false,
                        scope: ["cloudflare-core"],
                        tags: { "cloudflare-core": "bbbbbbbbbbbb" },
                        unique_tags: ["bbbbbbbbbbbb"],
                        unhealthy: [],
                        missing_tag: [],
                        mismatched: ["cloudflare-core"],
                },
                providers: [
                        {
                                id: "cloudflare-core",
                                role: "production-control-plane",
                                canonical_role: "canonical-issuer-and-core-resource",
                                endpoint: "https://x.aetherica.workers.dev",
                                status: "drift",
                                health: { status: 200, ok: true },
                                version: { worker_version_tag: "b".repeat(12) },
                                version_match: false,
                                identity: { release_identity: "worker_version_tag", tag: "b".repeat(12), health_ok: true, version_ok: true, matches_expected: false },
                                metadata: { issuer: "https://x.aetherica.workers.dev", protected_resources: ["https://x.aetherica.workers.dev/mcp"], scopes_supported: [] },
                                browser_metadata: { status: 404 },
                                errors: [],
                        },
                        {
                                id: "vercel-project",
                                role: "ingress-proxy",
                                canonical_role: "ingress-only",
                                endpoint: null,
                                status: "not_checked",
                                reason: "ingress proxy is not an HTTP MCP runtime; it forwards to upstream issuers and claims no independent endpoint",
                                identity: null,
                                errors: [],
                        },
                ],
        });
        assert.match(summary, /Release identity synchronized: \*\*no\*\*/);
        assert.match(summary, /Not on the expected commit: `cloudflare-core`/);
        assert.match(summary, /cloudflare-core/);
        assert.match(summary, /bbbbbbbbbbbb/);
        assert.match(summary, /absent \(expected\)/);
        assert.match(summary, /vercel-project/);
        assert.match(summary, /not an HTTP MCP runtime/);
});
