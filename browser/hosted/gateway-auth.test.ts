import test from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_GATEWAY_AUDIENCE, BROWSER_GATEWAY_ISSUER, BROWSER_GATEWAY_TTL_SECONDS,
  BrowserGatewayReplayGuard, signBrowserGatewayAssertion, verifyBrowserGatewayAssertion,
} from "./gateway-auth.ts";

const secret = "test-only-secret-value-with-at-least-32-bytes";
const owner = "google:opaque-subject";
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aetherica_browser_read", arguments: { session_id: "12345678-1234-1234-1234-123456789012" } } });

test("gateway assertion is audience-bound, body-bound and grants one Browser scope", async () => {
  const now = 1_800_000_000;
  const token = await signBrowserGatewayAssertion(secret, owner, "aetherica_browser_read", body, now);
  const claims = await verifyBrowserGatewayAssertion(secret, token, body, now);
  assert.ok(claims);
  assert.equal(claims.ownerId, owner);
  assert.equal(claims.tool, "aetherica_browser_read");
  assert.equal(claims.scope, "browser:read");
  assert.deepEqual(claims.scopes, ["browser:access", "browser:read"]);
  assert.equal(claims.issuedAt, now);
  assert.equal(claims.expiresAt, now + BROWSER_GATEWAY_TTL_SECONDS);
  assert.equal(BROWSER_GATEWAY_ISSUER, "https://x.aetherica.workers.dev");
  assert.equal(BROWSER_GATEWAY_AUDIENCE, "https://x-8xah.onrender.com/internal/browser-gateway");
});

test("wrong secret, altered body and token tampering are refused", async () => {
  const now = 1_800_000_000;
  const token = await signBrowserGatewayAssertion(secret, owner, "aetherica_browser_read", body, now);
  assert.equal(await verifyBrowserGatewayAssertion(secret + "-wrong", token, body, now), null);
  assert.equal(await verifyBrowserGatewayAssertion(secret, token, body + " ", now), null);
  const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
  assert.equal(await verifyBrowserGatewayAssertion(secret, tampered, body, now), null);
});

test("expired, future-dated and unknown-scope assertions are refused", async () => {
  const now = 1_800_000_000;
  const submitBody = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "aetherica_browser_submit", arguments: { confirm: true } } });
  const token = await signBrowserGatewayAssertion(secret, owner, "aetherica_browser_submit", submitBody, now);
  assert.equal(await verifyBrowserGatewayAssertion(secret, token, submitBody, now + 21), null);
  assert.equal(await verifyBrowserGatewayAssertion(secret, token, submitBody, now - 31), null);
  await assert.rejects(() => signBrowserGatewayAssertion(secret, owner, "unknown_browser_tool", body, now), /Unknown Browser tool/);
});

test("the replay guard accepts a jti once and expires it", () => {
  const guard = new BrowserGatewayReplayGuard(100);
  assert.equal(guard.consume("12345678-1234-1234-1234-123456789012", 200, 100), true);
  assert.equal(guard.consume("12345678-1234-1234-1234-123456789012", 200, 100), false);
  assert.equal(guard.consume("12345678-1234-1234-1234-123456789012", 201, 200), true);
});
