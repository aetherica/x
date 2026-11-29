// Startup gates for the opt-in hosted Browser MCP runtime: disabled by default, and a deployment
// shape that cannot be safe (multiple replicas, unverified provider egress) is refused before the
// server listens. No secret value is read or printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../config.ts";

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
                PUBLIC_ORIGIN: "https://browser.test.example",
                PORT: "0",
                HOST: "127.0.0.1",
                DATA_DIR: mkdtempSync(join(tmpdir(), "rigorx-browser-config-")),
                GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
                GOOGLE_CLIENT_SECRET: "test-secret-not-real",
                ...extra,
        };
}

test("Browser MCP is disabled by default and needs no provider configuration", () => {
        const config = loadConfig(env());
        assert.equal(config.browserMcp.enabled, false);
        assert.equal(config.browserMcp.replicas, 1);
        assert.deepEqual(config.browserMcp.env, {});
});

test("disabled Browser MCP ignores leftover Browser-only variables, including invalid values", () => {
        const config = loadConfig(env({ AETHERICA_BROWSER_REPLICAS: "not-a-number", WEB_CONCURRENCY: "4", AETHERICA_BROWSER_PROVIDER_EGRESS: "unverified" }));
        assert.equal(config.browserMcp.enabled, false);
        assert.equal(config.browserMcp.replicas, 1);
        assert.deepEqual(config.browserMcp.env, { AETHERICA_BROWSER_PROVIDER_EGRESS: "unverified" });
});

test("enabling Browser MCP requires the provider egress attestation", () => {
        assert.throws(() => loadConfig(env({ AETHERICA_BROWSER_MCP_ENABLED: "true" })), (error: unknown) => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /AETHERICA_BROWSER_PROVIDER_EGRESS/);
                return true;
        });
        assert.throws(() => loadConfig(env({ AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_EGRESS: "unverified" })), /restricted-public-only/);
});

test("the single-process SQLite store refuses multi-replica deployment shapes", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only" };
        assert.throws(() => loadConfig(env({ ...base, AETHERICA_BROWSER_REPLICAS: "2" })), /AETHERICA_BROWSER_REPLICAS must be 1/);
        assert.throws(() => loadConfig(env({ ...base, WEB_CONCURRENCY: "2" })), /WEB_CONCURRENCY must be 1/);
});

test("enabling Browser MCP requires the operator egress proxy and Hyperbrowser-only order", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only" };
        assert.throws(() => loadConfig(env(base)), /HYPERBROWSER_PROXY_SERVER is required/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", AETHERICA_BROWSER_PROVIDER_ORDER: "steel" })), /must be hyperbrowser/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser,browserbase" })), /must be hyperbrowser/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser,hyperbrowser" })), /must be hyperbrowser/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", AETHERICA_BROWSER_PROVIDER_ORDER: "" })), /must be hyperbrowser/);
});

test("the egress proxy must be an absolute http, https or socks5 URL without credentials", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only" };
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "ftp://egress.example:8443" })), /must use http, https or socks5/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "egress.example:8443" })), /must be an absolute proxy URL/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://user:pass@egress.example:8443" })), /must not embed credentials/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443?x=1" })), /must not contain a query string or fragment/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", HYPERBROWSER_PROXY_USERNAME: "ci-user" })), /must be set together or both omitted/);
        assert.throws(() => loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", HYPERBROWSER_PROXY_PASSWORD: "ci-pass" })), /must be set together or both omitted/);
        const config = loadConfig(env({ ...base, HYPERBROWSER_PROXY_SERVER: "socks5://egress.example:1080", HYPERBROWSER_PROXY_USERNAME: "ci-user", HYPERBROWSER_PROXY_PASSWORD: "ci-pass" }));
        assert.equal(config.browserMcp.env.HYPERBROWSER_PROXY_SERVER, "socks5://egress.example:1080");
});

test("browser lifecycle variables are bounded before the server starts", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only", HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443" };
        for (const [name, value] of [
                ["AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER", "0"],
                ["AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER", "11"],
                ["AETHERICA_BROWSER_DAILY_MINUTES", "0"],
                ["AETHERICA_BROWSER_DAILY_MINUTES", "1441"],
                ["AETHERICA_BROWSER_SESSION_TTL_SECONDS", "59"],
                ["AETHERICA_BROWSER_SESSION_TTL_SECONDS", "86401"],
                ["AETHERICA_BROWSER_ACTION_TIMEOUT_MS", "999"],
                ["AETHERICA_BROWSER_ACTION_TIMEOUT_MS", "120001"],
                ["AETHERICA_BROWSER_RECONCILE_INTERVAL_MS", "4999"],
                ["AETHERICA_BROWSER_RECONCILE_INTERVAL_MS", "3600001"],
                ["AETHERICA_BROWSER_ARTIFACT_RETENTION_MS", "59999"],
                ["AETHERICA_BROWSER_ARTIFACT_RETENTION_MS", "86400001"],
                ["AETHERICA_BROWSER_DAILY_MINUTES", "ten"],
        ] as const) {
                assert.throws(() => loadConfig(env({ ...base, [name]: value })), (error: unknown) => {
                        assert.ok(error instanceof ConfigError);
                        assert.match(error.message, new RegExp(name));
                        return true;
                }, `${name}=${value} is refused`);
        }
});

test("valid Browser MCP configuration passes only the documented provider and lifecycle variables", () => {
        const config = loadConfig(env({
                AETHERICA_BROWSER_MCP_ENABLED: "1",
                AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
                AETHERICA_BROWSER_REPLICAS: "1",
                HYPERBROWSER_API_KEY: "test-not-a-real-key",
                HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443",
                AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser",
                AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER: "2",
                AETHERICA_BROWSER_DAILY_MINUTES: "20",
                AETHERICA_BROWSER_SESSION_TTL_SECONDS: "600",
                AETHERICA_BROWSER_ACTION_TIMEOUT_MS: "30000",
                AETHERICA_BROWSER_RECONCILE_INTERVAL_MS: "30000",
                AETHERICA_BROWSER_ARTIFACT_RETENTION_MS: "600000",
        }));
        assert.equal(config.browserMcp.enabled, true);
        assert.deepEqual(config.browserMcp.env, {
                HYPERBROWSER_API_KEY: "test-not-a-real-key",
                HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443",
                AETHERICA_BROWSER_PROVIDER_ORDER: "hyperbrowser",
                AETHERICA_BROWSER_MAX_SESSIONS_PER_OWNER: "2",
                AETHERICA_BROWSER_DAILY_MINUTES: "20",
                AETHERICA_BROWSER_SESSION_TTL_SECONDS: "600",
                AETHERICA_BROWSER_ACTION_TIMEOUT_MS: "30000",
                AETHERICA_BROWSER_RECONCILE_INTERVAL_MS: "30000",
                AETHERICA_BROWSER_ARTIFACT_RETENTION_MS: "600000",
                AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
        });
        assert.equal(JSON.stringify(config.browserMcp).includes("test-secret-not-real"), false);
});
