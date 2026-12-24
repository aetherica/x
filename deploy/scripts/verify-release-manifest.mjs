#!/usr/bin/env node
// Read-only release contract for every deployment provider.
//
// The manifest names the source of truth, the runtime role of each host, the OAuth resource
// boundaries and the version fields to compare. This script validates the manifest offline and,
// with --live, reports the exact commit/version each public endpoint serves. It never deploys,
// mutates provider state, or reads secret values.
import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROLES = new Set([
  "production-control-plane",
  "compatibility-staging",
  "divergent-staging",
  "legacy-duplicate",
  "parked-not-http-mcp",
  "ingress-proxy",
]);
const REQUIRED_CONTRACTS = [
  "contract_version",
  "engine_protocol",
  "gate",
  "core_mcp_protocol",
  "browser_mcp_protocol",
  "core_resource_path",
  "browser_resource_path",
  "browser_admission_scope",
];
const CANONICAL_ROLES = new Set([
  "front-door",
  "canonical-issuer-and-core-resource",
  "gated-browser-resource-and-compatibility",
  "divergent-staging",
  "legacy-duplicate",
  "ingress-only",
]);
const CANONICAL_ISSUER = "https://x.aetherica.workers.dev";

function fail(errors, message) {
  errors.push(message);
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function validateEndpoint(errors, provider, endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    fail(errors, `${provider.id}: endpoint is not a valid URL`);
    return;
  }
  if (url.protocol !== "https:") fail(errors, `${provider.id}: endpoint must use https`);
  if (url.username || url.password) fail(errors, `${provider.id}: endpoint must not contain credentials`);
  if (url.search || url.hash) fail(errors, `${provider.id}: endpoint must not contain a query or fragment`);
  if (url.pathname !== "/" && url.pathname !== "") fail(errors, `${provider.id}: endpoint must be an origin only`);
}

/** Validate the manifest and the files it references. Returns a list of errors. */
export async function validateManifest(manifest, options = {}) {
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return ["manifest must be a JSON object"];
  if (manifest.schema_version !== 1) fail(errors, "schema_version must be 1");
  const source = manifest.source_of_truth;
  if (!source || typeof source !== "object") fail(errors, "source_of_truth is required");
  else {
    if (source.provider !== "github") fail(errors, "source_of_truth.provider must be github");
    if (source.repository !== "aetherica/x") fail(errors, "source_of_truth.repository must be aetherica/x");
    if (source.branch !== "main") fail(errors, "source_of_truth.branch must be main");
  }
  const contracts = manifest.contracts;
  if (!contracts || typeof contracts !== "object") fail(errors, "contracts is required");
  else {
    for (const key of REQUIRED_CONTRACTS) {
      if (typeof contracts[key] !== "string" || !contracts[key].trim()) fail(errors, `contracts.${key} must be a non-empty string`);
    }
    if (!Array.isArray(contracts.browser_operation_scopes) || !contracts.browser_operation_scopes.every((value) => typeof value === "string" && value.trim())) {
      fail(errors, "contracts.browser_operation_scopes must be a non-empty string array");
    }
    for (const key of ["core_resource_path", "browser_resource_path"]) {
      if (typeof contracts[key] === "string" && (!contracts[key].startsWith("/") || contracts[key].startsWith("//"))) {
        fail(errors, `contracts.${key} must be an absolute path`);
      }
    }
    if (contracts.core_resource_path === contracts.browser_resource_path) {
      fail(errors, "core and browser resources must be distinct OAuth audiences");
    }
  }
  const canonical = manifest.canonical;
  if (!canonical || typeof canonical !== "object" || Array.isArray(canonical)) {
    fail(errors, "canonical is required");
  } else {
    if (canonical.oauth_issuer !== CANONICAL_ISSUER) {
      fail(errors, `canonical.oauth_issuer must be ${CANONICAL_ISSUER}`);
    }
    if (typeof canonical.core_resource !== "string" || canonical.core_resource !== `${canonical.oauth_issuer}${contracts?.core_resource_path ?? "/mcp"}`) {
      fail(errors, "canonical.core_resource must be the canonical issuer plus the core resource path");
    }
    const browser = canonical.browser_mcp;
    if (!browser || typeof browser !== "object" || Array.isArray(browser)) {
      fail(errors, "canonical.browser_mcp is required");
    } else {
      if (browser.status !== "gated" && browser.status !== "canonical") {
        fail(errors, "canonical.browser_mcp.status must be gated or canonical");
      }
      if (typeof browser.canonical !== "boolean") fail(errors, "canonical.browser_mcp.canonical must be a boolean");
      if (typeof browser.issuer !== "string" || !browser.issuer.startsWith("https://")) {
        fail(errors, "canonical.browser_mcp.issuer must be an HTTPS origin");
      }
      if (typeof browser.resource !== "string" || browser.resource !== `${browser.issuer}${contracts?.browser_resource_path ?? "/browser-mcp"}`) {
        fail(errors, "canonical.browser_mcp.resource must be its issuer plus the browser resource path");
      }
      if (browser.status === "gated") {
        if (browser.canonical !== false) fail(errors, "a gated Browser MCP resource must set canonical=false");
        if (browser.issuer === canonical.oauth_issuer) fail(errors, "a gated Browser MCP resource must not reuse the canonical issuer");
      }
      if (browser.status === "canonical" && browser.canonical !== true) {
        fail(errors, "a canonical Browser MCP resource must set canonical=true");
      }
    }
  }
  const providers = manifest.providers;
  if (!Array.isArray(providers) || providers.length === 0) {
    fail(errors, "providers must be a non-empty array");
    return errors;
  }
  const ids = new Set();
  const byId = new Map();
  for (const provider of providers) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      fail(errors, "each provider must be an object");
      continue;
    }
    const id = provider.id;
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) {
      fail(errors, "provider id must be lowercase letters, digits and hyphens");
      continue;
    }
    if (ids.has(id)) fail(errors, `duplicate provider id: ${id}`);
    ids.add(id);
    byId.set(id, provider);
    if (typeof provider.display_name !== "string" || !provider.display_name.trim()) fail(errors, `${id}: display_name is required`);
    if (!ROLES.has(provider.role)) fail(errors, `${id}: unknown role ${JSON.stringify(provider.role)}`);
    if (!CANONICAL_ROLES.has(provider.canonical_role)) fail(errors, `${id}: unknown canonical_role ${JSON.stringify(provider.canonical_role)}`);
    if (typeof provider.release_identity !== "string" || !provider.release_identity.trim()) fail(errors, `${id}: release_identity is required`);
    if (provider.oauth_issuer !== null && typeof provider.oauth_issuer !== "string") fail(errors, `${id}: oauth_issuer must be a string or null`);
    if (typeof provider.oauth_issuer === "string") {
      let issuer;
      try { issuer = new URL(provider.oauth_issuer); } catch { issuer = null; }
      if (!issuer || issuer.protocol !== "https:" || issuer.pathname !== "/" || issuer.search || issuer.hash || issuer.username || issuer.password) {
        fail(errors, `${id}: oauth_issuer must be an HTTPS origin`);
      }
    }
    if (typeof provider.runtime !== "string" || !provider.runtime.trim()) fail(errors, `${id}: runtime is required`);
    if (typeof provider.source_branch !== "string" || !provider.source_branch.trim()) fail(errors, `${id}: source_branch is required`);
    if (typeof provider.deploy_mode !== "string" || !provider.deploy_mode.trim()) fail(errors, `${id}: deploy_mode is required`);
    if (typeof provider.http_mcp !== "boolean") fail(errors, `${id}: http_mcp must be a boolean`);
    if (typeof provider.browser_mcp !== "boolean") fail(errors, `${id}: browser_mcp must be a boolean`);
    if (typeof provider.live_check !== "boolean") fail(errors, `${id}: live_check must be a boolean`);
    if (!Array.isArray(provider.resources) || !provider.resources.every((value) => typeof value === "string" && value.startsWith("/"))) {
      fail(errors, `${id}: resources must be an array of absolute paths`);
    }
    if (provider.endpoint !== null && typeof provider.endpoint !== "string") fail(errors, `${id}: endpoint must be a string or null`);
    if (typeof provider.endpoint === "string") validateEndpoint(errors, provider, provider.endpoint);
    if (provider.live_check) {
      if (typeof provider.endpoint !== "string" || !provider.endpoint) fail(errors, `${id}: live_check requires an endpoint`);
      if (provider.http_mcp !== true) fail(errors, `${id}: live_check requires http_mcp=true`);
    }
    if (provider.http_mcp === true && (!Array.isArray(provider.resources) || provider.resources.length === 0)) {
      fail(errors, `${id}: an HTTP MCP runtime must declare at least one resource`);
    }
    if (provider.http_mcp === false && Array.isArray(provider.resources) && provider.resources.length > 0) {
      fail(errors, `${id}: a non-HTTP runtime must not declare HTTP MCP resources`);
    }
    if (provider.browser_mcp === true && !(provider.resources ?? []).includes(contracts?.browser_resource_path)) {
      fail(errors, `${id}: browser_mcp=true must include ${contracts?.browser_resource_path}`);
    }
    if (provider.browser_mcp === false && (provider.resources ?? []).includes(contracts?.browser_resource_path)) {
      fail(errors, `${id}: browser_mcp=false must not include ${contracts?.browser_resource_path}`);
    }
    if (!Array.isArray(provider.config_paths) || provider.config_paths.length === 0) {
      fail(errors, `${id}: config_paths must be a non-empty array`);
    } else {
      for (const path of provider.config_paths) {
        if (typeof path !== "string" || !path.trim()) {
          fail(errors, `${id}: config_paths entries must be strings`);
          continue;
        }
        if (!(await exists(join(repoRoot, path)))) fail(errors, `${id}: referenced config path does not exist: ${path}`);
      }
    }
  }

  const cloudflare = byId.get("cloudflare-core");
  const frontDoor = byId.get("cloudflare-front-door");
  const render = byId.get("render-runtime");
  const staging = byId.get("render-staging");
  const legacy = byId.get("render-browser-mcp-legacy");
  const vercel = byId.get("vercel-project");
  if (!cloudflare) fail(errors, "cloudflare-core provider is required");
  else {
    if (cloudflare.browser_mcp !== false || (cloudflare.resources ?? []).includes(contracts?.browser_resource_path)) {
      fail(errors, "cloudflare-core must not expose the Browser MCP resource");
    }
    if (cloudflare.canonical_role !== "canonical-issuer-and-core-resource") fail(errors, "cloudflare-core must be the canonical issuer and core resource");
    if (cloudflare.oauth_issuer !== canonical?.oauth_issuer) fail(errors, "cloudflare-core oauth_issuer must equal canonical.oauth_issuer");
    if (cloudflare.endpoint !== canonical?.oauth_issuer) fail(errors, "cloudflare-core endpoint must equal canonical.oauth_issuer");
  }
  if (!frontDoor) fail(errors, "cloudflare-front-door provider is required");
  else {
    if (frontDoor.canonical_role !== "front-door") fail(errors, "cloudflare-front-door canonical_role must be front-door");
    if (frontDoor.oauth_issuer !== canonical?.oauth_issuer) fail(errors, "cloudflare-front-door oauth_issuer must equal canonical.oauth_issuer");
  }
  if (!render) fail(errors, "render-runtime provider is required");
  else {
    if (render.browser_mcp !== true) fail(errors, "render-runtime must declare the Browser MCP resource");
    if (render.canonical_role !== "gated-browser-resource-and-compatibility") fail(errors, "render-runtime must be the gated Browser MCP resource");
    if (render.browser_mcp_gated !== true) fail(errors, "render-runtime must mark Browser MCP as gated");
    if (render.browser_mcp_canonical !== false) fail(errors, "render-runtime Browser MCP must not claim to be canonical");
    if (render.oauth_issuer !== canonical?.browser_mcp?.issuer) fail(errors, "render-runtime oauth_issuer must equal canonical.browser_mcp.issuer");
    if (render.oauth_issuer === canonical?.oauth_issuer) fail(errors, "render-runtime must not reuse the canonical issuer for a gated resource");
    if (render.endpoint !== render.oauth_issuer) fail(errors, "render-runtime endpoint must equal its OAuth issuer origin");
  }
  if (!staging) fail(errors, "render-staging provider is required");
  else if (staging.source_branch === "main") fail(errors, "render-staging must not claim to track main");
  if (!legacy) fail(errors, "render-browser-mcp-legacy provider is required");
  if (!vercel) fail(errors, "vercel-project provider is required");
  else {
    if (vercel.role !== "ingress-proxy") fail(errors, "vercel-project role must be ingress-proxy");
    if (vercel.canonical_role !== "ingress-only") fail(errors, "vercel-project canonical_role must be ingress-only");
    if (vercel.oauth_issuer !== null) fail(errors, "vercel-project must not claim an OAuth issuer");
    if (vercel.http_mcp !== false) fail(errors, "vercel-project must not claim an HTTP MCP runtime");
    if (vercel.endpoint !== null) fail(errors, "vercel-project must not claim a public HTTP MCP endpoint");
    if (vercel.entrypoint !== "browser/server.ts") fail(errors, "vercel-project stdio entrypoint must remain browser/server.ts");
    if (vercel.ingress_entrypoint !== "browser/api/ingress.ts") fail(errors, "vercel-project ingress entrypoint must be browser/api/ingress.ts");
    if (vercel.root_directory !== "browser") fail(errors, "vercel-project root_directory must remain browser");
    if (vercel.ingress_canonical_issuer !== canonical?.oauth_issuer) fail(errors, "vercel-project ingress_canonical_issuer must equal canonical.oauth_issuer");
    if (vercel.ingress_browser_mcp_gated !== true) fail(errors, "vercel-project must mark its Browser MCP ingress as gated");
    const verification = vercel.ingress_verification;
    if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
      fail(errors, "vercel-project ingress_verification is required");
    } else {
      if (verification.mode !== "read-only") fail(errors, "vercel-project ingress_verification.mode must be read-only");
      if (verification.script !== "deploy/scripts/verify-vercel-ingress.mjs") fail(errors, "vercel-project ingress_verification.script must be deploy/scripts/verify-vercel-ingress.mjs");
      if (verification.bypass_env !== "VERCEL_AUTOMATION_BYPASS_SECRET") fail(errors, "vercel-project ingress_verification.bypass_env must be VERCEL_AUTOMATION_BYPASS_SECRET");
      if (verification.default_scope !== "canonical-only") fail(errors, "vercel-project ingress_verification.default_scope must be canonical-only");
      if (verification.browser_scope_flag !== "--include-browser") fail(errors, "vercel-project ingress_verification.browser_scope_flag must be --include-browser");
      if (typeof verification.script === "string" && !(await exists(join(repoRoot, verification.script)))) {
        fail(errors, `vercel-project ingress verification script does not exist: ${verification.script}`);
      }
    }
    const routes = vercel.ingress_routes && typeof vercel.ingress_routes === "object" ? vercel.ingress_routes : {};
    const expectedRoutes = {
      "/mcp": canonical?.oauth_issuer,
      "/.well-known/oauth-protected-resource/mcp": canonical?.oauth_issuer,
      "/browser-mcp": canonical?.browser_mcp?.issuer,
      "/.well-known/oauth-protected-resource/browser-mcp": canonical?.browser_mcp?.issuer,
    };
    for (const [path, expected] of Object.entries(expectedRoutes)) {
      if (routes[path] !== expected) fail(errors, `vercel-project ingress_routes[${path}] must be ${expected}`);
    }
  }
  for (const provider of providers) {
    if (provider.source_branch !== "main" && provider.id !== "render-staging") {
      fail(errors, `${provider.id}: only render-staging may track a non-main branch`);
    }
  }
  const liveOrigins = new Set();
  for (const provider of providers) {
    if (!provider.live_check || typeof provider.endpoint !== "string" || !provider.endpoint) continue;
    try { liveOrigins.add(new URL(provider.endpoint).origin); } catch { /* reported by validateEndpoint */ }
  }
  const expectedOrigins = new Set(["https://x.aetherica.workers.dev", "https://x-8xah.onrender.com"]);
  for (const origin of liveOrigins) {
    if (!expectedOrigins.has(origin)) fail(errors, `live endpoint ${origin} is not a documented runtime origin`);
  }

  try {
    const stdio = await readFile(join(repoRoot, "browser/server.ts"), "utf8");
    if (!stdio.includes("node:readline")) fail(errors, "browser/server.ts must remain a stdio entrypoint (node:readline)");
    if (/\bcreateServer\s*\(|node:http|\.listen\s*\(/.test(stdio)) {
      fail(errors, "browser/server.ts must not be presented as an HTTP MCP runtime");
    }
  } catch {
    fail(errors, "browser/server.ts is missing");
  }

  return errors;
}

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "aetherica-release-manifest/1" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON bodies are reported by status only */ }
  return { status: response.status, ok: response.ok, body, text: text.slice(0, 200) };
}

function endpointFor(provider, path) {
  return new URL(path, provider.endpoint).toString();
}

async function checkProvider(provider, options) {
  if (options.skip) {
    return {
      id: provider.id,
      display_name: provider.display_name,
      role: provider.role,
      canonical_role: provider.canonical_role,
      endpoint: provider.endpoint,
      status: "skipped",
      reason: "excluded by --skip-provider (the free staging host must not be woken)",
      identity: null,
      errors: [],
    };
  }
  if (provider.live_check !== true) {
    return {
      id: provider.id,
      display_name: provider.display_name,
      role: provider.role,
      canonical_role: provider.canonical_role,
      endpoint: provider.endpoint,
      status: "not_checked",
      reason: provider.id === "vercel-project"
        ? "ingress proxy is not an HTTP MCP runtime; it forwards to upstream issuers and claims no independent endpoint"
        : "no public endpoint is recorded in the manifest; service identity only",
      identity: null,
      errors: [],
    };
  }
  const timeoutMs = options.timeoutMs;
  const errors = [];
  let health = null;
  let version = null;
  let metadata = null;
  let browserMetadata = null;
  try {
    const response = await fetchJson(endpointFor(provider, provider.health_path ?? "/health"), timeoutMs);
    health = { status: response.status, ok: response.body?.ok === true };
    if (!response.ok || health.ok !== true) errors.push(`health check failed (HTTP ${response.status})`);
  } catch (error) {
    errors.push(`health check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const response = await fetchJson(endpointFor(provider, provider.version_path ?? "/version"), timeoutMs);
    version = response.body;
    if (!response.ok || !version || typeof version !== "object") errors.push(`version check failed (HTTP ${response.status})`);
    else {
      if (version.contract_version !== options.contracts.contract_version) errors.push(`contract_version ${JSON.stringify(version.contract_version)} != ${options.contracts.contract_version}`);
      if (version.engine_protocol !== options.contracts.engine_protocol) errors.push(`engine_protocol ${JSON.stringify(version.engine_protocol)} != ${options.contracts.engine_protocol}`);
      if (version.gate !== options.contracts.gate) errors.push(`gate ${JSON.stringify(version.gate)} != ${options.contracts.gate}`);
    }
  } catch (error) {
    errors.push(`version check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const response = await fetchJson(endpointFor(provider, provider.oauth_metadata_path ?? "/.well-known/oauth-authorization-server"), timeoutMs);
    metadata = response.body;
    if (!response.ok || !metadata || typeof metadata !== "object") errors.push(`OAuth metadata check failed (HTTP ${response.status})`);
    else {
      if (new URL(metadata.issuer).origin !== new URL(provider.endpoint).origin) errors.push("OAuth issuer origin does not match the provider origin");
      const resources = Array.isArray(metadata.protected_resources) ? metadata.protected_resources : [];
      for (const path of provider.resources) {
        if (!resources.includes(endpointFor(provider, path))) errors.push(`OAuth metadata does not list ${path}`);
      }
      if (provider.browser_mcp === false && resources.some((resource) => typeof resource === "string" && resource.endsWith(options.contracts.browser_resource_path))) {
        errors.push("OAuth metadata exposes the Browser MCP resource on a provider that must not have it");
      }
    }
  } catch (error) {
    errors.push(`OAuth metadata check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (provider.browser_mcp === true) {
    try {
      const response = await fetchJson(endpointFor(provider, `/.well-known/oauth-protected-resource${options.contracts.browser_resource_path}`), timeoutMs);
      browserMetadata = response.body;
      if (!response.ok || !browserMetadata || typeof browserMetadata !== "object") errors.push(`Browser MCP resource metadata check failed (HTTP ${response.status})`);
      else {
        if (browserMetadata.resource !== endpointFor(provider, options.contracts.browser_resource_path)) errors.push("Browser MCP resource metadata has the wrong audience");
        if (!Array.isArray(browserMetadata.scopes_supported) || !browserMetadata.scopes_supported.includes(options.contracts.browser_admission_scope)) {
          errors.push(`Browser MCP resource metadata does not require ${options.contracts.browser_admission_scope}`);
        }
      }
    } catch (error) {
      errors.push(`Browser MCP resource metadata check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    try {
      const response = await fetchJson(endpointFor(provider, `/.well-known/oauth-protected-resource${options.contracts.browser_resource_path}`), timeoutMs);
      browserMetadata = { status: response.status };
      if (response.status !== 404) errors.push(`Browser MCP metadata must be absent (HTTP ${response.status})`);
    } catch (error) {
      errors.push(`Browser MCP metadata absence check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const versionTag = typeof version?.worker_version_tag === "string" ? version.worker_version_tag : null;
  const versionMatch = options.expectedSha && versionTag ? versionTag === options.expectedSha.slice(0, 12) : null;
  if (options.expectedSha && !versionTag) errors.push("version response has no worker_version_tag");
  return {
    id: provider.id,
    display_name: provider.display_name,
    role: provider.role,
    canonical_role: provider.canonical_role,
    endpoint: provider.endpoint,
    status: errors.length ? "error" : versionMatch === false ? "drift" : "ok",
    health,
    identity: {
      release_identity: provider.release_identity,
      tag: versionTag,
      health_ok: health?.ok === true,
      version_ok: Boolean(version && typeof version === "object"),
      matches_expected: versionMatch,
    },
    version: version ? {
      server: version.server ?? null,
      contract_version: version.contract_version ?? null,
      engine_protocol: version.engine_protocol ?? null,
      gate: version.gate ?? null,
      worker_version_id: version.worker_version_id ?? null,
      worker_version_tag: versionTag,
      worker_version_timestamp: version.worker_version_timestamp ?? null,
    } : null,
    version_match: versionMatch,
    metadata: metadata ? {
      issuer: metadata.issuer ?? null,
      protected_resources: Array.isArray(metadata.protected_resources) ? metadata.protected_resources : [],
      scopes_supported: Array.isArray(metadata.scopes_supported) ? metadata.scopes_supported : [],
    } : null,
    browser_metadata: browserMetadata,
    errors,
  };
}

export function summarizeIdentity(providers, expectedSha) {
  const expectedTag = expectedSha ? expectedSha.slice(0, 12) : null;
  const live = providers.filter((provider) => provider.identity !== null);
  const tags = Object.fromEntries(live.map((provider) => [provider.id, provider.identity.tag]));
  const present = live.map((provider) => provider.identity.tag).filter((tag) => typeof tag === "string" && tag.length > 0);
  const uniqueTags = [...new Set(present)];
  const unhealthy = live.filter((provider) => provider.identity.health_ok !== true).map((provider) => provider.id);
  const missingTag = live.filter((provider) => typeof provider.identity.tag !== "string" || !provider.identity.tag).map((provider) => provider.id);
  const mismatched = expectedTag
    ? live.filter((provider) => provider.identity.tag !== expectedTag).map((provider) => provider.id)
    : [];
  // A green /health is not synchronization. Every probed host must be healthy, expose a release
  // tag, expose the same tag as every other probed host, and match the expected commit when given.
  const synchronized = live.length > 0
    && unhealthy.length === 0
    && missingTag.length === 0
    && uniqueTags.length === 1
    && (expectedTag === null || mismatched.length === 0);
  return {
    expected_sha: expectedSha,
    expected_tag: expectedTag,
    synchronized,
    scope: live.map((provider) => provider.id),
    tags,
    unique_tags: uniqueTags,
    unhealthy,
    missing_tag: missingTag,
    mismatched,
  };
}

/** Probe every live provider; failures are recorded per provider instead of aborting the report. */
export async function checkLive(manifest, options = {}) {
  const skipProviders = new Set(options.skipProviders ?? []);
  const providers = [];
  for (const provider of manifest.providers) {
    providers.push(await checkProvider(provider, {
      contracts: manifest.contracts,
      expectedSha: options.expectedSha ?? null,
      timeoutMs: options.timeoutMs ?? 15_000,
      skip: skipProviders.has(provider.id),
    }));
  }
  return {
    generated_at: new Date().toISOString(),
    source_of_truth: manifest.source_of_truth,
    contracts: manifest.contracts,
    canonical: manifest.canonical,
    expected_sha: options.expectedSha ?? null,
    skipped_providers: [...skipProviders],
    identity: summarizeIdentity(providers, options.expectedSha ?? null),
    providers,
  };
}

function cell(value) {
  return String(value ?? "—").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Markdown suitable for a GitHub Actions step summary. */
export function renderSummary(report) {
  const lines = [];
  lines.push("# Deployment evidence");
  lines.push("");
  lines.push(`Source of truth: \`${report.source_of_truth.repository}\` \`${report.source_of_truth.branch}\``);
  lines.push("");
  lines.push(`Generated: ${report.generated_at}`);
  lines.push("");
  lines.push(`Expected commit: \`${report.expected_sha ?? "not supplied"}\``);
  lines.push("");
  const identity = report.identity ?? { synchronized: false, scope: [], tags: {}, unhealthy: [], missing_tag: [], mismatched: [] };
  lines.push(`Release identity synchronized: **${identity.synchronized ? "yes" : "no"}**`);
  lines.push("");
  lines.push(`Identity scope: ${identity.scope.length ? identity.scope.map((id) => `\`${id}\``).join(", ") : "none"}`);
  if (identity.unique_tags?.length) lines.push(`Observed tags: ${identity.unique_tags.map((tag) => `\`${tag}\``).join(", ")}`);
  if (identity.unhealthy?.length) lines.push(`Unhealthy in scope: ${identity.unhealthy.map((id) => `\`${id}\``).join(", ")}`);
  if (identity.missing_tag?.length) lines.push(`Missing release tag: ${identity.missing_tag.map((id) => `\`${id}\``).join(", ")}`);
  if (identity.mismatched?.length) lines.push(`Not on the expected commit: ${identity.mismatched.map((id) => `\`${id}\``).join(", ")}`);
  lines.push("");
  lines.push("| Provider | Release identity | Tag | Health | Matches expected |");
  lines.push("|---|---|---|---|---|");
  for (const id of identity.scope) {
    const provider = report.providers.find((candidate) => candidate.id === id);
    const tag = identity.tags?.[id] ?? null;
    lines.push(`| ${cell(id)} | ${cell(provider?.identity?.release_identity)} | ${cell(tag)} | ${cell(provider?.identity?.health_ok)} | ${cell(provider?.identity?.matches_expected)} |`);
  }
  lines.push("");
  lines.push("| Provider | Role | Endpoint | Health | Version tag | Match | Resources | Browser metadata | Status |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const provider of report.providers) {
    const resources = provider.metadata?.protected_resources?.length
      ? provider.metadata.protected_resources.map((value) => new URL(value).pathname).join(", ")
      : "—";
    const browser = provider.id === "vercel-project"
      ? "not an HTTP MCP runtime"
      : provider.browser_metadata?.resource
        ? `\`${provider.browser_metadata.resource}\``
        : provider.browser_metadata?.status === 404
          ? "absent (expected)"
          : provider.browser_metadata?.status
            ? `HTTP ${provider.browser_metadata.status}`
            : "—";
    const match = provider.version_match === true ? "yes" : provider.version_match === false ? "no" : "n/a";
    lines.push(`| ${cell(provider.id)} | ${cell(provider.role)} | ${cell(provider.endpoint)} | ${cell(provider.health?.status)} | ${cell(provider.version?.worker_version_tag)} | ${match} | ${cell(resources)} | ${cell(browser)} | ${cell(provider.status)} |`);
  }
  lines.push("");
  const problems = report.providers.filter((provider) => provider.errors.length > 0);
  if (problems.length === 0) {
    lines.push("No live check errors.");
  } else {
    lines.push("## Errors");
    for (const provider of problems) {
      for (const error of provider.errors) lines.push(`- \`${provider.id}\`: ${error}`);
    }
  }
  const notChecked = report.providers.filter((provider) => provider.status === "not_checked");
  if (notChecked.length) {
    lines.push("");
    lines.push("## Not checked");
    for (const provider of notChecked) lines.push(`- \`${provider.id}\`: ${provider.reason}`);
  }
  const skipped = report.providers.filter((provider) => provider.status === "skipped");
  if (skipped.length) {
    lines.push("");
    lines.push("## Skipped");
    for (const provider of skipped) lines.push(`- \`${provider.id}\`: ${provider.reason}`);
  }
  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const options = {
    manifest: "deploy/release-manifest.json",
    live: false,
    expectedSha: null,
    summary: null,
    strict: false,
    json: false,
    repoRoot: process.cwd(),
    timeoutMs: 15_000,
    skipProviders: [],
    includeStaging: false,
  };
  const takeValue = (argvArray, index, inline, name) => {
    if (inline !== undefined) return [inline, index];
    if (index + 1 >= argvArray.length) throw new Error(`${name} requires a value`);
    return [argvArray[index + 1], index + 1];
  };
  for (let index = 0; index < argv.length; index++) {
    const raw = argv[index];
    const equals = raw.indexOf("=");
    const name = equals >= 0 ? raw.slice(0, equals) : raw;
    const inline = equals >= 0 ? raw.slice(equals + 1) : undefined;
    switch (name) {
      case "--manifest": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.manifest = value;
        index = next;
        break;
      }
      case "--live": options.live = true; break;
      case "--expected-sha": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.expectedSha = value;
        index = next;
        break;
      }
      case "--summary": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.summary = value;
        index = next;
        break;
      }
      case "--strict": options.strict = true; break;
      case "--json": options.json = true; break;
      case "--include-staging": options.includeStaging = true; break;
      case "--skip-provider": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.skipProviders.push(...value.split(",").map((entry) => entry.trim()).filter(Boolean));
        index = next;
        break;
      }
      case "--repo-root": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.repoRoot = value;
        index = next;
        break;
      }
      case "--timeout-ms": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.timeoutMs = Number(value);
        index = next;
        break;
      }
      case "--help":
      case "-h":
        console.log("Usage: verify-release-manifest.mjs [--manifest PATH] [--live] [--expected-sha SHA] [--summary PATH] [--strict] [--json] [--skip-provider ID] [--include-staging] [--repo-root PATH] [--timeout-ms N]");
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${raw}`);
    }
  }
  if (options.expectedSha !== null && !/^[0-9a-f]{40}$/i.test(options.expectedSha)) {
    throw new Error("--expected-sha must be a 40-character hexadecimal commit SHA");
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1_000 || options.timeoutMs > 120_000) {
    throw new Error("--timeout-ms must be an integer from 1000 to 120000");
  }
  if (options.includeStaging) options.skipProviders = options.skipProviders.filter((id) => id !== "render-runtime");
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const manifestPath = resolve(options.manifest);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    console.error(`cannot read release manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  const errors = await validateManifest(manifest, { repoRoot: options.repoRoot });
  if (errors.length) {
    console.error("Release manifest is invalid:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 2;
    return;
  }
  const knownIds = new Set(manifest.providers.map((provider) => provider.id));
  const unknownSkips = options.skipProviders.filter((id) => !knownIds.has(id));
  if (unknownSkips.length) {
    console.error(`Unknown --skip-provider value(s): ${unknownSkips.join(", ")}`);
    process.exitCode = 2;
    return;
  }
  if (!options.live) {
    console.log(`Release manifest valid: ${manifest.providers.length} providers, schema ${manifest.schema_version}.`);
    return;
  }
  const report = await checkLive(manifest, {
    expectedSha: options.expectedSha,
    timeoutMs: options.timeoutMs,
    skipProviders: options.skipProviders,
  });
  const summary = renderSummary(report);
  if (options.summary) await writeFile(options.summary, summary);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(summary);
  if (options.strict && (report.providers.some((provider) => provider.status === "error" || provider.status === "drift") || report.identity.synchronized !== true)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 2;
  });
}
