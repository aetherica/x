import test from "node:test";
import assert from "node:assert/strict";
import { egressProxyFromEnv, hyperbrowserProxyFields, requireEgressProxy, EgressProxyError } from "./egress-proxy.ts";

test("proxy settings are validated from the documented Hyperbrowser proxy variables", () => {
  assert.deepEqual(egressProxyFromEnv({}), null);
  assert.deepEqual(
    egressProxyFromEnv({ HYPERBROWSER_PROXY_SERVER: "https://egress.example:8443", HYPERBROWSER_PROXY_USERNAME: "user", HYPERBROWSER_PROXY_PASSWORD: "pass" }),
    { server: "https://egress.example:8443", username: "user", password: "pass" },
  );
  assert.deepEqual(
    egressProxyFromEnv({ HYPERBROWSER_PROXY_SERVER: "socks5://10.20.0.5:1080" }),
    { server: "socks5://10.20.0.5:1080" },
  );
});

test("invalid proxy configurations fail closed with the responsible variable", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ HYPERBROWSER_PROXY_SERVER: "ftp://proxy.example" }, /must use http, https or socks5/],
    [{ HYPERBROWSER_PROXY_SERVER: "not a url" }, /absolute proxy URL/],
    [{ HYPERBROWSER_PROXY_SERVER: "https://user:pass@proxy.example" }, /must not embed credentials/],
    [{ HYPERBROWSER_PROXY_SERVER: "https://proxy.example/path?x=1" }, /query string or fragment/],
    [{ HYPERBROWSER_PROXY_SERVER: "https://proxy.example", HYPERBROWSER_PROXY_USERNAME: "user" }, /must be set together/],
    [{ HYPERBROWSER_PROXY_SERVER: "https://proxy.example", HYPERBROWSER_PROXY_PASSWORD: "pass" }, /must be set together/],
    [{ HYPERBROWSER_PROXY_USERNAME: "user", HYPERBROWSER_PROXY_PASSWORD: "pass" }, /without HYPERBROWSER_PROXY_SERVER/],
  ];
  for (const [env, expected] of cases) {
    assert.throws(() => egressProxyFromEnv(env), (error: unknown) => {
      assert.ok(error instanceof EgressProxyError);
      assert.match(error.message, expected);
      return true;
    });
  }
});

test("Browser MCP refuses to run without a proxy and sends the documented session fields", () => {
  assert.throws(() => requireEgressProxy({}), /HYPERBROWSER_PROXY_SERVER is required/);
  assert.deepEqual(hyperbrowserProxyFields({ server: "https://egress.example:8443" }), {
    useProxy: true,
    proxyServer: "https://egress.example:8443",
  });
  assert.deepEqual(hyperbrowserProxyFields({ server: "https://egress.example:8443", username: "user", password: "pass" }), {
    useProxy: true,
    proxyServer: "https://egress.example:8443",
    proxyServerUsername: "user",
    proxyServerPassword: "pass",
  });
});
