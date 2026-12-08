import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BridgeAuthError,
  MemoryBridgeNonceStore,
  SqliteBridgeNonceStore,
  verifyBridgeRequest,
  type BridgeNonceStore,
} from "./bridge.ts";
import {
  BRIDGE_HEADERS,
  BRIDGE_PATH,
  base64UrlEncode,
  bridgeCanonicalString,
  normalizeBrowserScopes,
} from "./bridge-protocol.ts";

const SECRET = "test-bridge-secret-that-is-at-least-32-bytes-long";
const NOW_MS = 1_800_000_000_000;

function signed(secret = SECRET, overrides: {
  owner?: string;
  scopes?: string[];
  tool?: string;
  arguments?: Record<string, unknown>;
  timestamp?: string;
  nonce?: string;
  body?: string;
} = {}) {
  const owner = overrides.owner ?? "google:owner-1";
  const scopes = normalizeBrowserScopes(overrides.scopes ?? ["browser:access", "browser:read"]);
  const body = overrides.body ?? JSON.stringify({ tool: overrides.tool ?? "aetherica_browser_read", arguments: overrides.arguments ?? { session_id: "00000000-0000-4000-8000-000000000000" } });
  const timestamp = overrides.timestamp ?? Math.floor(NOW_MS / 1000).toString();
  const nonce = overrides.nonce ?? randomBytes(16).toString("hex");
  const bodySha256 = createHash("sha256").update(body).digest("hex");
  const canonical = bridgeCanonicalString({ timestamp, nonce, method: "POST", path: BRIDGE_PATH, owner, scopes, bodySha256 });
  const signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return {
    body,
    nonce,
    headers: {
      "content-type": "application/json",
      [BRIDGE_HEADERS.timestamp]: timestamp,
      [BRIDGE_HEADERS.nonce]: nonce,
      [BRIDGE_HEADERS.owner]: base64UrlEncode(owner),
      [BRIDGE_HEADERS.scopes]: base64UrlEncode(scopes.join(" ")),
      [BRIDGE_HEADERS.signature]: signature,
    } as Record<string, string>,
  };
}

function request(headers: Record<string, string>, body: string, path = BRIDGE_PATH) {
  return new Request(`https://browser.example.com${path}`, { method: "POST", headers, body });
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof BridgeAuthError);
    assert.equal(error.code, code);
    return true;
  });
}

test("a valid signed request yields the signed owner, scopes, tool and arguments", async () => {
  const signedRequest = signed();
  const verified = await verifyBridgeRequest(request(signedRequest.headers, signedRequest.body), new TextEncoder().encode(signedRequest.body), {
    secret: SECRET,
    nonceStore: new MemoryBridgeNonceStore(),
    now: () => NOW_MS,
  });
  assert.equal(verified.owner, "google:owner-1");
  assert.deepEqual(verified.scopes, ["browser:access", "browser:read"]);
  assert.equal(verified.tool, "aetherica_browser_read");
  assert.deepEqual(verified.arguments, { session_id: "00000000-0000-4000-8000-000000000000" });
});

test("wrong secret, tampered body, owner or scopes are rejected", async () => {
  const wrongSecret = signed("another-bridge-secret-that-is-at-least-32-bytes");
  await rejectsWith(
    verifyBridgeRequest(request(wrongSecret.headers, wrongSecret.body), new TextEncoder().encode(wrongSecret.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "invalid_signature",
  );

  const tampered = signed();
  const changedBody = JSON.stringify({ tool: "aetherica_browser_read", arguments: { session_id: "99999999-9999-4999-8999-999999999999" } });
  await rejectsWith(
    verifyBridgeRequest(request(tampered.headers, changedBody), new TextEncoder().encode(changedBody), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "invalid_signature",
  );

  const changedOwner = signed();
  changedOwner.headers[BRIDGE_HEADERS.owner] = base64UrlEncode("google:attacker");
  await rejectsWith(
    verifyBridgeRequest(request(changedOwner.headers, changedOwner.body), new TextEncoder().encode(changedOwner.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "invalid_signature",
  );

  const changedScopes = signed();
  changedScopes.headers[BRIDGE_HEADERS.scopes] = base64UrlEncode("browser:access browser:write");
  await rejectsWith(
    verifyBridgeRequest(request(changedScopes.headers, changedScopes.body), new TextEncoder().encode(changedScopes.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "invalid_signature",
  );
});

test("stale and future timestamps are rejected, and the exact path is required", async () => {
  const stale = signed(SECRET, { timestamp: (Math.floor(NOW_MS / 1000) - 31).toString() });
  await rejectsWith(
    verifyBridgeRequest(request(stale.headers, stale.body), new TextEncoder().encode(stale.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "stale_timestamp",
  );
  const future = signed(SECRET, { timestamp: (Math.floor(NOW_MS / 1000) + 31).toString() });
  await rejectsWith(
    verifyBridgeRequest(request(future.headers, future.body), new TextEncoder().encode(future.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "stale_timestamp",
  );
  const wrongPath = signed();
  await rejectsWith(
    verifyBridgeRequest(request(wrongPath.headers, wrongPath.body, "/internal/other"), new TextEncoder().encode(wrongPath.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "not_found",
  );
});

test("a nonce is single-use, including across verifier instances with a persistent store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aetherica-bridge-nonce-"));
  const path = join(dir, "nonces.sqlite");
  const first = signed(SECRET, { nonce: "fixed-nonce-0123456789abcdef" });
  const store = new SqliteBridgeNonceStore(path);
  try {
    const verified = await verifyBridgeRequest(request(first.headers, first.body), new TextEncoder().encode(first.body), { secret: SECRET, nonceStore: store, now: () => NOW_MS });
    assert.equal(verified.owner, "google:owner-1");
    await rejectsWith(
      verifyBridgeRequest(request(first.headers, first.body), new TextEncoder().encode(first.body), { secret: SECRET, nonceStore: store, now: () => NOW_MS }),
      "replayed_nonce",
    );
  } finally {
    store.close();
  }
  const reopened = new SqliteBridgeNonceStore(path);
  try {
    await rejectsWith(
      verifyBridgeRequest(request(first.headers, first.body), new TextEncoder().encode(first.body), { secret: SECRET, nonceStore: reopened, now: () => NOW_MS }),
      "replayed_nonce",
    );
  } finally {
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing browser:access and unknown tools are rejected after signature verification", async () => {
  const noAccess = signed(SECRET, { scopes: ["browser:read"] });
  await rejectsWith(
    verifyBridgeRequest(request(noAccess.headers, noAccess.body), new TextEncoder().encode(noAccess.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "insufficient_scope",
  );
  const unknownTool = signed(SECRET, { tool: "rigorx_start_run" });
  await rejectsWith(
    verifyBridgeRequest(request(unknownTool.headers, unknownTool.body), new TextEncoder().encode(unknownTool.body), { secret: SECRET, nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "unknown_tool",
  );
});

test("the verifier fails closed with a short secret", async () => {
  const signedRequest = signed();
  await rejectsWith(
    verifyBridgeRequest(request(signedRequest.headers, signedRequest.body), new TextEncoder().encode(signedRequest.body), { secret: "short", nonceStore: new MemoryBridgeNonceStore(), now: () => NOW_MS }),
    "bridge_not_configured",
  );
});

test("memory nonce store expires old nonces and rejects a replay", () => {
  const store: BridgeNonceStore = new MemoryBridgeNonceStore();
  assert.equal(store.use("nonce-a", NOW_MS + 1000, NOW_MS), true);
  assert.equal(store.use("nonce-a", NOW_MS + 1000, NOW_MS), false);
  assert.equal(store.use("nonce-a", NOW_MS + 5000, NOW_MS + 2000), true);
});
