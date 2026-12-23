import test from "node:test";
import assert from "node:assert/strict";
import {
	XR_INTERNAL_CALLER,
	XR_INTERNAL_CALLER_HEADER,
	XR_INTERNAL_MIN_SECRET_BYTES,
	XR_INTERNAL_PROTOCOL,
	XR_INTERNAL_PROTOCOL_HEADER,
	XR_INTERNAL_SIGNATURE_HEADER,
	XR_INTERNAL_TIMESTAMP_HEADER,
	isXrInternalDispatchSecretConfigured,
	signXrInternalDispatch,
} from "../src/xr-internal-auth.ts";

const TEST_SECRET = "0123456789abcdef0123456789abcdef";

test("isXrInternalDispatchSecretConfigured requires at least 32 UTF-8 bytes", () => {
	assert.equal(isXrInternalDispatchSecretConfigured(undefined), false);
	assert.equal(isXrInternalDispatchSecretConfigured(""), false);
	assert.equal(isXrInternalDispatchSecretConfigured("x".repeat(XR_INTERNAL_MIN_SECRET_BYTES - 1)), false);
	assert.equal(isXrInternalDispatchSecretConfigured(TEST_SECRET), true);
	// Multi-byte UTF-8 characters count by byte length, not JS string length.
	assert.equal(isXrInternalDispatchSecretConfigured("ক".repeat(11)), true);
});

test("signXrInternalDispatch produces a valid xr-internal-v1 HMAC-SHA256 envelope", async () => {
	const body = JSON.stringify({ ownerId: "google:123", operation: "memory_search", args: { query: "test" } });
	const now = 1_760_000_000;
	const headers = await signXrInternalDispatch(TEST_SECRET, body, now);

	assert.equal(headers[XR_INTERNAL_PROTOCOL_HEADER], XR_INTERNAL_PROTOCOL);
	assert.equal(headers[XR_INTERNAL_CALLER_HEADER], XR_INTERNAL_CALLER);
	assert.equal(headers[XR_INTERNAL_TIMESTAMP_HEADER], String(now));
	assert.match(headers[XR_INTERNAL_SIGNATURE_HEADER] ?? "", /^[0-9a-f]{64}$/);

	// Independently verify using WebCrypto HMAC-SHA256 over the canonical XR envelope.
	const encoder = new TextEncoder();
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
	const bodyHash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
	const input = `${XR_INTERNAL_PROTOCOL}\n${XR_INTERNAL_CALLER}\n${now}\n${bodyHash}`;
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(TEST_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const sigHex = headers[XR_INTERNAL_SIGNATURE_HEADER] ?? "";
	const sigBytes = new Uint8Array(sigHex.length / 2);
	for (let i = 0; i < sigBytes.length; i++) {
		sigBytes[i] = Number.parseInt(sigHex.slice(i * 2, i * 2 + 2), 16);
	}
	assert.equal(await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(input)), true);

	// Tampered body must not verify against the original signature.
	const tamperedInput = `${XR_INTERNAL_PROTOCOL}\n${XR_INTERNAL_CALLER}\n${now}\n${"0".repeat(64)}`;
	assert.equal(await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(tamperedInput)), false);
});

test("signXrInternalDispatch rejects short secrets and invalid timestamps", async () => {
	await assert.rejects(() => signXrInternalDispatch("too-short", "{}"), /at least 32 UTF-8 bytes/);
	await assert.rejects(() => signXrInternalDispatch(TEST_SECRET, "{}", 0), RangeError);
	await assert.rejects(() => signXrInternalDispatch(TEST_SECRET, "{}", 1.5), RangeError);
});
