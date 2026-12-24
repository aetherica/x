import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
        XR_INTERNAL_CALLER, XR_INTERNAL_CALLER_HEADER, XR_INTERNAL_ENVELOPE_HEADER, XR_INTERNAL_ENVELOPE_VERSION,
        XR_INTERNAL_MIN_SECRET_BYTES, XR_INTERNAL_PROTOCOL, XR_INTERNAL_PROTOCOL_HEADER, XR_INTERNAL_REQUEST_ID_HEADER,
        XR_INTERNAL_SIGNATURE_HEADER, XR_INTERNAL_TIMESTAMP_HEADER, XrReplayCache,
        isXrInternalDispatchSecretConfigured, newXrRequestId, signXrInternalDispatch, verifyXrInternalDispatch,
} from "../src/xr-internal-auth.ts";

const TEST_SECRET = "0123456789abcdef0123456789abcdef";
const vector = JSON.parse(readFileSync(new URL("../../../contracts/protocol-v2/vectors/xr-internal-v1.json", import.meta.url), "utf8"));

test("isXrInternalDispatchSecretConfigured requires at least 32 UTF-8 bytes", () => {
        assert.equal(isXrInternalDispatchSecretConfigured(undefined), false);
        assert.equal(isXrInternalDispatchSecretConfigured(""), false);
        assert.equal(isXrInternalDispatchSecretConfigured("x".repeat(XR_INTERNAL_MIN_SECRET_BYTES - 1)), false);
        assert.equal(isXrInternalDispatchSecretConfigured(TEST_SECRET), true);
        assert.equal(isXrInternalDispatchSecretConfigured("ক".repeat(11)), true);
});

test("the shared vector reproduces exactly (X signer and XR verifier cannot drift)", async () => {
        const headers = await signXrInternalDispatch(vector.secret_utf8, vector.body, { nowSeconds: vector.timestamp, requestId: vector.request_id });
        assert.deepEqual(headers, vector.headers);
        const verified = await verifyXrInternalDispatch(vector.secret_utf8, headers, vector.body, { nowSeconds: vector.timestamp });
        assert.equal(verified.ok, true);
        assert.equal((verified as any).requestId, vector.request_id);
});

test("a valid envelope verifies; tampered body, caller, timestamp and request ID do not", async () => {
        const body = JSON.stringify({ owner_id: "google:123", operation: "memory_search", args: { query: "test" } });
        const now = 1_760_000_000;
        const headers = await signXrInternalDispatch(TEST_SECRET, body, { nowSeconds: now, requestId: "req-0123456789abcdef" });
        assert.equal(headers[XR_INTERNAL_PROTOCOL_HEADER], XR_INTERNAL_PROTOCOL);
        assert.equal(headers[XR_INTERNAL_CALLER_HEADER], XR_INTERNAL_CALLER);
        assert.equal(headers[XR_INTERNAL_ENVELOPE_HEADER], XR_INTERNAL_ENVELOPE_VERSION);
        assert.match(headers[XR_INTERNAL_SIGNATURE_HEADER] ?? "", /^[0-9a-f]{64}$/);
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, headers, body, { nowSeconds: now })).ok, true);
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, headers, body + " ", { nowSeconds: now }) as any).code, "BAD_SIGNATURE");
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, { ...headers, [XR_INTERNAL_REQUEST_ID_HEADER]: "req-fedcba9876543210" }, body, { nowSeconds: now }) as any).code, "BAD_SIGNATURE");
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, { ...headers, [XR_INTERNAL_TIMESTAMP_HEADER]: String(now + 1) }, body, { nowSeconds: now }) as any).code, "BAD_SIGNATURE");
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, { ...headers, [XR_INTERNAL_CALLER_HEADER]: "rigorx-xr" }, body, { nowSeconds: now }) as any).code, "BAD_CALLER");
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, headers, body, { nowSeconds: now + 10_000 }) as any).code, "STALE_TIMESTAMP");
});

test("the old four-field envelope is refused unless explicitly opted in", async () => {
        const body = "{}";
        const now = 1_760_000_000;
        const encoder = new TextEncoder();
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
        const bodyHash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
        const key = await crypto.subtle.importKey("raw", encoder.encode(TEST_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${XR_INTERNAL_PROTOCOL}\n${XR_INTERNAL_CALLER}\n${now}\n${bodyHash}`)));
        const legacy = {
                [XR_INTERNAL_PROTOCOL_HEADER]: XR_INTERNAL_PROTOCOL,
                [XR_INTERNAL_CALLER_HEADER]: XR_INTERNAL_CALLER,
                [XR_INTERNAL_TIMESTAMP_HEADER]: String(now),
                [XR_INTERNAL_SIGNATURE_HEADER]: [...signature].map((b) => b.toString(16).padStart(2, "0")).join(""),
        };
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, legacy, body, { nowSeconds: now }) as any).code, "BAD_ENVELOPE");
        const accepted = await verifyXrInternalDispatch(TEST_SECRET, legacy, body, { nowSeconds: now, allowLegacyEnvelope: true });
        assert.equal(accepted.ok, true);
        assert.equal((accepted as any).legacy, true);
});

test("every request ID is unique and a replay cache refuses the second use", async () => {
        const ids = new Set(Array.from({ length: 50 }, () => newXrRequestId()));
        assert.equal(ids.size, 50);
        const one = newXrRequestId();
        const body = "{}";
        const headers = await signXrInternalDispatch(TEST_SECRET, body, { nowSeconds: 1_760_000_000, requestId: one });
        const replay = new XrReplayCache();
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, headers, body, { nowSeconds: 1_760_000_000, replay })).ok, true);
        assert.equal((await verifyXrInternalDispatch(TEST_SECRET, headers, body, { nowSeconds: 1_760_000_000, replay }) as any).code, "REPLAYED");
        assert.equal(replay.accept(one, 1_760_000_000 + 10_000), true);
});

test("signing rejects short secrets, invalid timestamps and malformed request IDs", async () => {
        await assert.rejects(() => signXrInternalDispatch("too-short", "{}"), /at least 32 UTF-8 bytes/);
        await assert.rejects(() => signXrInternalDispatch(TEST_SECRET, "{}", 0), RangeError);
        await assert.rejects(() => signXrInternalDispatch(TEST_SECRET, "{}", 1.5), RangeError);
        await assert.rejects(() => signXrInternalDispatch(TEST_SECRET, "{}", { requestId: "short" }), RangeError);
});
