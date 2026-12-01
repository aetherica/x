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
});

test("Firefox/Tor provider requires loopback SOCKS5h and loopback GeckoDriver", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_ORDER: "geckodriver", TOR_ENABLED: "1", TOR_SOCKS_URL: "socks5h://127.0.0.1:9050" };
        const config = loadConfig(env(base));
        assert.equal(config.browserMcp.enabled, true);
        assert.equal(config.browserMcp.env.TOR_SOCKS_URL, "socks5h://127.0.0.1:9050");
        assert.throws(() => loadConfig(env({ ...base, TOR_ENABLED: "0" })), /TOR_ENABLED=1/);
        assert.throws(() => loadConfig(env({ ...base, TOR_SOCKS_URL: "socks5://127.0.0.1:9050" })), /TOR_ENABLED=1/);
        assert.throws(() => loadConfig(env({ ...base, TOR_SOCKS_URL: "socks5h://proxy.example:9050" })), /loopback-local/);
        assert.throws(() => loadConfig(env({ ...base, AETHERICA_GECKODRIVER_URL: "http://0.0.0.0:4444" })), /loopback HTTP only/);
        assert.throws(() => loadConfig(env({ ...base, AETHERICA_BROWSER_PROVIDER_ORDER: "geckodriver,hyperbrowser" })), /geckodriver alone/);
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
                AETHERICA_BROWSER_SESSION_TTL_SECONDS: "600",
                AETHERICA_BROWSER_ACTION_TIMEOUT_MS: "30000",
                AETHERICA_BROWSER_RECONCILE_INTERVAL_MS: "30000",
                AETHERICA_BROWSER_ARTIFACT_RETENTION_MS: "600000",
                AETHERICA_BROWSER_PROVIDER_EGRESS: "restricted-public-only",
        });
        assert.equal(JSON.stringify(config.browserMcp).includes("test-secret-not-real"), false);
});

test("Firefox clearnet provider requires the managed-proxy boundary and passes it through", () => {
        const base = { AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_ORDER: "geckodriver", AETHERICA_BROWSER_EGRESS_MODE: "managed-proxy" };
        const config = loadConfig(env(base));
        assert.equal(config.browserMcp.enabled, true);
        assert.equal(config.browserMcp.env.AETHERICA_BROWSER_EGRESS_MODE, "managed-proxy");
        assert.throws(() => loadConfig(env({ ...base, AETHERICA_BROWSER_EGRESS_MODE: "unknown" })), /AETHERICA_BROWSER_EGRESS_MODE/);
        assert.throws(() => loadConfig(env({ AETHERICA_BROWSER_MCP_ENABLED: "true", AETHERICA_BROWSER_PROVIDER_ORDER: "geckodriver" })), /AETHERICA_BROWSER_EGRESS_MODE/);
        assert.throws(() => loadConfig(env({ ...base, AETHERICA_GECKODRIVER_URL: "http://10.0.0.5:4444" })), /loopback HTTP only/);
});
