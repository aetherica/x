#!/usr/bin/env node
// Read-only verification of the Vercel ingress proxy.
//
// The Vercel deployment is an allowlisted reverse proxy, not an MCP runtime, OAuth issuer,
// token store, owner store or failover. This script checks that the deployment reports that
// role honestly and that the two protected-resource metadata documents still point at their
// upstream issuers. It never deploys, mutates provider state, sends an access token, or prints
// the optional Vercel automation-bypass value.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CANONICAL_ISSUER = "https://x.aetherica.workers.dev";
export const CANONICAL_CORE_RESOURCE = `${CANONICAL_ISSUER}/mcp`;
export const BROWSER_MCP_ISSUER = "https://x-8xah.onrender.com";
export const BROWSER_MCP_RESOURCE = `${BROWSER_MCP_ISSUER}/browser-mcp`;
export const BYPASS_ENV = "VERCEL_AUTOMATION_BYPASS_SECRET";

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function addError(errors, message) {
  errors.push(message);
}

export function validateIngressUrl(value) {
  if (typeof value !== "string" || !value.trim()) return { error: "ingress URL is required" };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { error: "ingress URL is not a valid URL" };
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return { error: "ingress URL must use https (http is allowed only for localhost tests)" };
  }
  if (url.username || url.password) return { error: "ingress URL must not contain credentials" };
  if (url.pathname !== "/" && url.pathname !== "") return { error: "ingress URL must be an origin only" };
  if (url.search || url.hash) return { error: "ingress URL must not contain a query or fragment" };
  return { url };
}

async function request(fetchImpl, base, path, init, timeoutMs) {
  const response = await fetchImpl(new URL(path, base), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // A non-JSON body is reported by status and a short text sample.
  }
  return {
    status: response.status,
    ok: response.ok,
    location: response.headers.get("location"),
    wwwAuthenticate: response.headers.get("www-authenticate"),
    body,
    text: text.slice(0, 200),
  };
}

async function observe(fetchImpl, base, path, headers, timeoutMs, init = {}) {
  try {
    const merged = { accept: "application/json", ...(init.headers ?? {}), ...headers };
    return await request(fetchImpl, base, path, { ...init, headers: merged }, timeoutMs);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function isVercelProtection(response) {
  if ([301, 302, 303, 307, 308].includes(response.status)
    && typeof response.location === "string"
    && /vercel\.com\/(?:sso|login)/.test(response.location)) return true;
  if (response.status !== 401 && response.status !== 403) return false;
  // Vercel returns a JSON 401 for some protected deployments instead of an SSO redirect.
  const text = `${response.text ?? ""} ${JSON.stringify(response.body ?? "")}`;
  return /protected by vercel authentication|protected deployment|vercel_auth_callback/i.test(text);
}

function checkIdentity(body, label, errors, expectedSha) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    addError(errors, `${label} did not return a JSON object`);
    return;
  }
  if (body.role !== "vercel-ingress") addError(errors, `${label}.role must be vercel-ingress`);
  if (body.synchronized_runtime !== false) addError(errors, `${label}.synchronized_runtime must remain false`);
  if (body.canonical?.issuer !== CANONICAL_ISSUER) addError(errors, `${label}.canonical.issuer must be ${CANONICAL_ISSUER}`);
  if (body.canonical?.resource !== CANONICAL_CORE_RESOURCE) addError(errors, `${label}.canonical.resource must be ${CANONICAL_CORE_RESOURCE}`);
  if (body.browser_mcp?.status !== "gated") addError(errors, `${label}.browser_mcp.status must be gated`);
  if (body.browser_mcp?.canonical !== false) addError(errors, `${label}.browser_mcp.canonical must be false`);
  if (body.browser_mcp?.issuer !== BROWSER_MCP_ISSUER) addError(errors, `${label}.browser_mcp.issuer must be ${BROWSER_MCP_ISSUER}`);
  if (body.browser_mcp?.resource !== BROWSER_MCP_RESOURCE) addError(errors, `${label}.browser_mcp.resource must be ${BROWSER_MCP_RESOURCE}`);
  if (body.browser_mcp?.runtime_synchronized !== false) addError(errors, `${label}.browser_mcp.runtime_synchronized must remain false`);
  if (typeof body.commit_sha !== "string" || !SHA_PATTERN.test(body.commit_sha)) {
    addError(errors, `${label}.commit_sha must be a 40-character commit SHA`);
  } else if (expectedSha && body.commit_sha.toLowerCase() !== expectedSha.toLowerCase()) {
    addError(errors, `${label}.commit_sha ${body.commit_sha.slice(0, 12)} does not match expected ${expectedSha.slice(0, 12)}`);
  }
}

function record(checks, name, ok, status, detail) {
  checks.push({ name, ok, status: status ?? null, detail: detail ?? null });
}

export async function checkVercelIngress(options = {}) {
  const errors = [];
  const checks = [];
  const parsed = validateIngressUrl(options.url);
  if (parsed.error) {
    return {
      generated_at: new Date().toISOString(),
      ingress_url: null,
      protected: false,
      bypass_used: false,
      scope: options.includeBrowser ? "canonical-and-gated-browser" : "canonical-only",
      expected_sha: options.expectedSha ?? null,
      ok: false,
      checks,
      errors: [parsed.error],
    };
  }
  const expectedSha = options.expectedSha ?? null;
  if (expectedSha !== null && !SHA_PATTERN.test(expectedSha)) {
    return {
      generated_at: new Date().toISOString(),
      ingress_url: parsed.url.origin,
      protected: false,
      bypass_used: false,
      scope: options.includeBrowser ? "canonical-and-gated-browser" : "canonical-only",
      expected_sha: expectedSha,
      ok: false,
      checks,
      errors: ["expected SHA must be a 40-character hexadecimal commit SHA"],
    };
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const bypass = typeof options.bypass === "string" ? options.bypass.trim() : "";
  const headers = bypass ? { "x-vercel-protection-bypass": bypass } : {};
  const base = parsed.url.origin;
  let protectedDeployment = false;

  for (const [name, path] of [["health", "/health"], ["version", "/version"]]) {
    const response = await observe(fetchImpl, base, path, headers, timeoutMs);
    if (response.error) {
      addError(errors, `${name} request failed: ${response.error}`);
      record(checks, name, false, null, response.error);
      continue;
    }
    if (isVercelProtection(response)) {
      protectedDeployment = true;
      addError(errors, `${name} is behind Vercel Authentication (HTTP ${response.status}); set ${BYPASS_ENV} or disable protection for this preview before verification`);
      record(checks, name, false, response.status, "protected by Vercel Authentication");
      continue;
    }
    if (!response.ok) {
      addError(errors, `${name} returned HTTP ${response.status}`);
      record(checks, name, false, response.status, response.text);
      continue;
    }
    checkIdentity(response.body, name, errors, expectedSha);
    record(checks, name, true, response.status, null);
  }

  const coreMetadata = await observe(fetchImpl, base, "/.well-known/oauth-protected-resource/mcp", headers, timeoutMs);
  if (coreMetadata.error) {
    addError(errors, `canonical metadata request failed: ${coreMetadata.error}`);
    record(checks, "canonical_metadata", false, null, coreMetadata.error);
  } else if (isVercelProtection(coreMetadata)) {
    protectedDeployment = true;
    addError(errors, `canonical metadata is behind Vercel Authentication (HTTP ${coreMetadata.status})`);
    record(checks, "canonical_metadata", false, coreMetadata.status, "protected by Vercel Authentication");
  } else if (!coreMetadata.ok) {
    addError(errors, `canonical metadata returned HTTP ${coreMetadata.status}`);
    record(checks, "canonical_metadata", false, coreMetadata.status, coreMetadata.text);
  } else if (coreMetadata.body?.resource !== CANONICAL_CORE_RESOURCE) {
    addError(errors, `canonical metadata resource must be ${CANONICAL_CORE_RESOURCE}`);
    record(checks, "canonical_metadata", false, coreMetadata.status, coreMetadata.body?.resource ?? "missing");
  } else {
    record(checks, "canonical_metadata", true, coreMetadata.status, null);
  }

  if (options.includeBrowser) {
    // This is opt-in because it wakes the free Render Browser MCP service.
    const browserMetadata = await observe(fetchImpl, base, "/.well-known/oauth-protected-resource/browser-mcp", headers, timeoutMs);
    if (browserMetadata.error) {
      addError(errors, `browser metadata request failed: ${browserMetadata.error}`);
      record(checks, "browser_metadata", false, null, browserMetadata.error);
    } else if (isVercelProtection(browserMetadata)) {
      protectedDeployment = true;
      addError(errors, `browser metadata is behind Vercel Authentication (HTTP ${browserMetadata.status})`);
      record(checks, "browser_metadata", false, browserMetadata.status, "protected by Vercel Authentication");
    } else if (!browserMetadata.ok) {
      addError(errors, `browser metadata returned HTTP ${browserMetadata.status}`);
      record(checks, "browser_metadata", false, browserMetadata.status, browserMetadata.text);
    } else if (browserMetadata.body?.resource !== BROWSER_MCP_RESOURCE) {
      addError(errors, `browser metadata resource must be ${BROWSER_MCP_RESOURCE}`);
      record(checks, "browser_metadata", false, browserMetadata.status, browserMetadata.body?.resource ?? "missing");
    } else {
      record(checks, "browser_metadata", true, browserMetadata.status, null);
    }

    const unauth = await observe(fetchImpl, base, "/browser-mcp", headers, timeoutMs, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    if (unauth.error) {
      addError(errors, `unauthenticated Browser MCP probe failed: ${unauth.error}`);
      record(checks, "browser_unauthenticated", false, null, unauth.error);
    } else if (unauth.status !== 401) {
      addError(errors, `unauthenticated Browser MCP probe must return 401, got HTTP ${unauth.status}`);
      record(checks, "browser_unauthenticated", false, unauth.status, unauth.text);
    } else if (!/oauth-protected-resource\/browser-mcp/.test(unauth.wwwAuthenticate ?? "")) {
      addError(errors, "unauthenticated Browser MCP challenge does not point at the Browser protected-resource metadata");
      record(checks, "browser_unauthenticated", false, unauth.status, unauth.wwwAuthenticate ?? "missing WWW-Authenticate");
    } else {
      record(checks, "browser_unauthenticated", true, unauth.status, null);
    }
  }

  return {
    generated_at: new Date().toISOString(),
    ingress_url: base,
    protected: protectedDeployment,
    bypass_used: Boolean(bypass),
    scope: options.includeBrowser ? "canonical-and-gated-browser" : "canonical-only",
    expected_sha: expectedSha,
    ok: errors.length === 0,
    checks,
    errors,
  };
}

function cell(value) {
  return String(value ?? "—").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderSummary(report) {
  const lines = [];
  lines.push("# Vercel ingress verification");
  lines.push("");
  lines.push("Read-only check of the Vercel ingress proxy. This is not a deployment.");
  lines.push("");
  lines.push(`Ingress: \`${report.ingress_url ?? "invalid"}\``);
  lines.push("");
  lines.push(`Scope: \`${report.scope}\``);
  lines.push("");
  lines.push(`Expected commit: \`${report.expected_sha ?? "not supplied"}\``);
  lines.push("");
  lines.push(`Result: **${report.ok ? "PASS" : "FAIL"}**`);
  lines.push("");
  lines.push("| Check | Result | HTTP | Detail |");
  lines.push("|---|---|---|---|");
  for (const check of report.checks) {
    lines.push(`| ${cell(check.name)} | ${check.ok ? "pass" : "fail"} | ${cell(check.status)} | ${cell(check.detail)} |`);
  }
  if (report.errors.length) {
    lines.push("");
    lines.push("## Errors");
    for (const error of report.errors) lines.push(`- ${error}`);
  }
  if (report.protected) {
    lines.push("");
    lines.push(`This deployment is protected by Vercel Authentication. Provide \`${BYPASS_ENV}\` from the Vercel project's Protection Bypass for Automation setting, or disable protection for the preview. The value is never printed or written to the report.`);
  }
  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const options = {
    url: null,
    expectedSha: null,
    includeBrowser: false,
    timeoutMs: 15_000,
    summary: null,
    json: false,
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
      case "--url": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.url = value;
        index = next;
        break;
      }
      case "--expected-sha": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.expectedSha = value;
        index = next;
        break;
      }
      case "--include-browser": options.includeBrowser = true; break;
      case "--timeout-ms": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.timeoutMs = Number(value);
        index = next;
        break;
      }
      case "--summary": {
        const [value, next] = takeValue(argv, index, inline, name);
        options.summary = value;
        index = next;
        break;
      }
      case "--json": options.json = true; break;
      case "--help":
      case "-h":
        console.log(`Usage: verify-vercel-ingress.mjs --url URL [--expected-sha SHA] [--include-browser] [--timeout-ms N] [--summary PATH] [--json]\n\n${BYPASS_ENV} is read from the environment when set; it is never accepted on the command line or printed.`);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${raw}`);
    }
  }
  if (!options.url) throw new Error("--url is required");
  if (options.expectedSha !== null && !SHA_PATTERN.test(options.expectedSha)) {
    throw new Error("--expected-sha must be a 40-character hexadecimal commit SHA");
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < MIN_TIMEOUT_MS || options.timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`--timeout-ms must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
  }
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
  const report = await checkVercelIngress({
    url: options.url,
    expectedSha: options.expectedSha,
    includeBrowser: options.includeBrowser,
    timeoutMs: options.timeoutMs,
    bypass: process.env[BYPASS_ENV],
  });
  const summary = renderSummary(report);
  if (options.summary) await writeFile(options.summary, summary);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(summary);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 2;
  });
}
