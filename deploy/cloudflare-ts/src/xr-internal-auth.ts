// Authenticated contract for the private X -> XR dispatch path.
//
// X calls the private rigorx-xr Worker over the XR_INTERNAL service binding. Every request and
// response carries an HMAC-SHA256 signature over a short-lived, canonical xr-internal-v1 envelope:
//
//   protocol \n caller \n timestamp \n request_id \n body_sha256
//
// The request ID (JTI) makes every envelope unique and is covered by the signature, so a captured
// envelope cannot be replayed and two calls with identical bodies cannot be confused. The four-field
// envelope (no request ID) is legacy, is never produced by this module, and is refused by default.
//
// The shared secret (XR_INTERNAL_DISPATCH_SECRET) is provisioned out of band as a Worker secret
// binding on both Workers. It is never a repository variable or a log field.
import { XR_INTERNAL_CONTRACT } from "./contracts.generated.ts";

export const XR_INTERNAL_PROTOCOL = XR_INTERNAL_CONTRACT.protocol;
export const XR_INTERNAL_ENVELOPE_VERSION = XR_INTERNAL_CONTRACT.envelopeVersion;
export const XR_INTERNAL_CALLER = XR_INTERNAL_CONTRACT.caller;
export const XR_INTERNAL_RESPONSE_CALLER = XR_INTERNAL_CONTRACT.responseCaller;
export const XR_INTERNAL_DISPATCH_PATH = XR_INTERNAL_CONTRACT.dispatchPath;
export const XR_INTERNAL_CAPABILITIES_PATH = XR_INTERNAL_CONTRACT.capabilitiesPath;
export const XR_INTERNAL_MIN_SECRET_BYTES = XR_INTERNAL_CONTRACT.minimumSecretBytes;
export const XR_INTERNAL_TIMESTAMP_SKEW_SECONDS = XR_INTERNAL_CONTRACT.timestampSkewSeconds;

export const XR_INTERNAL_PROTOCOL_HEADER = XR_INTERNAL_CONTRACT.headers.protocol;
export const XR_INTERNAL_CALLER_HEADER = XR_INTERNAL_CONTRACT.headers.caller;
export const XR_INTERNAL_ENVELOPE_HEADER = XR_INTERNAL_CONTRACT.headers.envelope;
export const XR_INTERNAL_TIMESTAMP_HEADER = XR_INTERNAL_CONTRACT.headers.timestamp;
export const XR_INTERNAL_REQUEST_ID_HEADER = XR_INTERNAL_CONTRACT.headers.request_id;
export const XR_INTERNAL_SIGNATURE_HEADER = XR_INTERNAL_CONTRACT.headers.signature;

const encoder = new TextEncoder();
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$/;

export function isXrInternalDispatchSecretConfigured(secret: string | undefined): secret is string {
        return typeof secret === "string" && encoder.encode(secret).byteLength >= XR_INTERNAL_MIN_SECRET_BYTES;
}

export function newXrRequestId(): string {
        if (typeof crypto.randomUUID === "function") return `req-${crypto.randomUUID()}`;
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return `req-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function sha256Hex(value: string): Promise<string> {
        const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
        return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret: string): Promise<CryptoKey> {
        if (!isXrInternalDispatchSecretConfigured(secret)) {
                throw new Error(`XR internal dispatch secret must contain at least ${XR_INTERNAL_MIN_SECRET_BYTES} UTF-8 bytes.`);
        }
        return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function signingInput(caller: string, timestamp: number, requestId: string, bodyHash: string): string {
        return `${XR_INTERNAL_PROTOCOL}\n${caller}\n${timestamp}\n${requestId}\n${bodyHash}`;
}

function legacySigningInput(caller: string, timestamp: number, bodyHash: string): string {
        return `${XR_INTERNAL_PROTOCOL}\n${caller}\n${timestamp}\n${bodyHash}`;
}

function constantTimeEqualHex(a: string, b: string): boolean {
        if (a.length !== b.length || a.length % 2 !== 0) return false;
        let diff = 0;
        for (let i = 0; i < a.length; i += 2) {
                diff |= Number.parseInt(a.slice(i, i + 2), 16) ^ Number.parseInt(b.slice(i, i + 2), 16);
        }
        return diff === 0;
}

export interface SignOptions {
        nowSeconds?: number;
        requestId?: string;
}

/** Sign a private X -> XR dispatch body using the xr-internal-v1 (envelope 2) HMAC-SHA256 envelope. */
export async function signXrInternalDispatch(
        secret: string,
        body: string,
        options: number | SignOptions = {},
): Promise<Record<string, string>> {
        const opts: SignOptions = typeof options === "number" ? { nowSeconds: options } : options;
        const nowSeconds = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
        if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 1) throw new RangeError("Invalid dispatch timestamp.");
        const requestId = opts.requestId ?? newXrRequestId();
        if (!REQUEST_ID.test(requestId)) throw new RangeError("Invalid dispatch request ID.");
        const bodyHash = await sha256Hex(body);
        const key = await hmacKey(secret);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput(XR_INTERNAL_CALLER, nowSeconds, requestId, bodyHash))));
        return {
                [XR_INTERNAL_PROTOCOL_HEADER]: XR_INTERNAL_PROTOCOL,
                [XR_INTERNAL_CALLER_HEADER]: XR_INTERNAL_CALLER,
                [XR_INTERNAL_ENVELOPE_HEADER]: XR_INTERNAL_ENVELOPE_VERSION,
                [XR_INTERNAL_TIMESTAMP_HEADER]: String(nowSeconds),
                [XR_INTERNAL_REQUEST_ID_HEADER]: requestId,
                [XR_INTERNAL_SIGNATURE_HEADER]: [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
        };
}

/** Sign an XR -> X response. It echoes the request ID so the caller can correlate the answer. */
export async function signXrInternalResponse(
        secret: string,
        body: string,
        requestId: string,
        options: { nowSeconds?: number } = {},
): Promise<Record<string, string>> {
        const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
        if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 1) throw new RangeError("Invalid dispatch timestamp.");
        if (!REQUEST_ID.test(requestId)) throw new RangeError("Invalid dispatch request ID.");
        const bodyHash = await sha256Hex(body);
        const key = await hmacKey(secret);
        const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput(XR_INTERNAL_RESPONSE_CALLER, nowSeconds, requestId, bodyHash))));
        return {
                [XR_INTERNAL_PROTOCOL_HEADER]: XR_INTERNAL_PROTOCOL,
                [XR_INTERNAL_CALLER_HEADER]: XR_INTERNAL_RESPONSE_CALLER,
                [XR_INTERNAL_ENVELOPE_HEADER]: XR_INTERNAL_ENVELOPE_VERSION,
                [XR_INTERNAL_TIMESTAMP_HEADER]: String(nowSeconds),
                [XR_INTERNAL_REQUEST_ID_HEADER]: requestId,
                [XR_INTERNAL_SIGNATURE_HEADER]: [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
        };
}

/** Bounded in-memory replay guard. A Durable Object can hold it across requests; isolate memory is best effort. */
export class XrReplayCache {
        private readonly seen = new Map<string, number>();
        private readonly ttlSeconds: number;
        constructor(ttlSeconds = XR_INTERNAL_TIMESTAMP_SKEW_SECONDS * 2) { this.ttlSeconds = ttlSeconds; }
        /** True when the ID was not seen before; records it until the TTL passes. */
        accept(requestId: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
                for (const [id, expiry] of this.seen) if (expiry <= nowSeconds) this.seen.delete(id);
                if (this.seen.has(requestId)) return false;
                this.seen.set(requestId, nowSeconds + this.ttlSeconds);
                return true;
        }
}

export type VerifyFailure = "MISSING_HEADER" | "BAD_PROTOCOL" | "BAD_CALLER" | "BAD_ENVELOPE" | "STALE_TIMESTAMP" | "BAD_REQUEST_ID" | "BAD_SIGNATURE" | "REPLAYED";

export interface VerifyOptions {
        nowSeconds?: number;
        maxSkewSeconds?: number;
        expectedCaller?: string;
        replay?: XrReplayCache;
        /** Accept the legacy four-field envelope. Off by default; never enable for a new deployment. */
        allowLegacyEnvelope?: boolean;
}

export type VerifyResult =
        | { ok: true; requestId: string; caller: string; legacy: boolean }
        | { ok: false; code: VerifyFailure; message: string };

type HeaderSource = Headers | Record<string, string | undefined>;

function header(headers: HeaderSource, name: string): string | null {
        if (headers instanceof Headers) return headers.get(name);
        const lower = name.toLowerCase();
        for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower && typeof value === "string") return value;
        return null;
}

/**
 * Verify an xr-internal-v1 envelope. HMAC is checked before any payload is used, the timestamp must be
 * within the skew window, and the request ID must be unique when a replay cache is supplied.
 */
export async function verifyXrInternalDispatch(
        secret: string,
        headers: HeaderSource,
        body: string,
        options: VerifyOptions = {},
): Promise<VerifyResult> {
        const protocol = header(headers, XR_INTERNAL_PROTOCOL_HEADER);
        const caller = header(headers, XR_INTERNAL_CALLER_HEADER);
        const envelope = header(headers, XR_INTERNAL_ENVELOPE_HEADER);
        const timestamp = header(headers, XR_INTERNAL_TIMESTAMP_HEADER);
        const requestId = header(headers, XR_INTERNAL_REQUEST_ID_HEADER);
        const signature = header(headers, XR_INTERNAL_SIGNATURE_HEADER);
        const expectedCaller = options.expectedCaller ?? XR_INTERNAL_CALLER;
        if (!protocol || !caller || !timestamp || !signature) return { ok: false, code: "MISSING_HEADER", message: "the envelope is missing a required header" };
        if (protocol !== XR_INTERNAL_PROTOCOL) return { ok: false, code: "BAD_PROTOCOL", message: `unsupported protocol ${protocol}` };
        if (caller !== expectedCaller) return { ok: false, code: "BAD_CALLER", message: `unexpected caller ${caller}` };
        const legacy = envelope !== XR_INTERNAL_ENVELOPE_VERSION || !requestId;
        if (legacy && !options.allowLegacyEnvelope) {
                return { ok: false, code: "BAD_ENVELOPE", message: "a four-field envelope without an authenticated request ID is not accepted" };
        }
        if (!legacy && !REQUEST_ID.test(requestId!)) return { ok: false, code: "BAD_REQUEST_ID", message: "the request ID is malformed" };
        const seconds = Number(timestamp);
        if (!/^[1-9][0-9]{8,12}$/.test(timestamp) || !Number.isSafeInteger(seconds)) return { ok: false, code: "STALE_TIMESTAMP", message: "the timestamp is malformed" };
        const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
        const skew = options.maxSkewSeconds ?? XR_INTERNAL_TIMESTAMP_SKEW_SECONDS;
        if (Math.abs(now - seconds) > skew) return { ok: false, code: "STALE_TIMESTAMP", message: `the envelope is outside the ${skew}s window` };
        const bodyHash = await sha256Hex(body);
        const input = legacy ? legacySigningInput(caller, seconds, bodyHash) : signingInput(caller, seconds, requestId!, bodyHash);
        const key = await hmacKey(secret);
        const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(input)));
        const expectedHex = [...expected].map((b) => b.toString(16).padStart(2, "0")).join("");
        if (!constantTimeEqualHex(expectedHex, signature.toLowerCase())) return { ok: false, code: "BAD_SIGNATURE", message: "the signature does not match the body and envelope" };
        if (!legacy && options.replay && !options.replay.accept(requestId!, now)) return { ok: false, code: "REPLAYED", message: "this request ID was already used" };
        return { ok: true, requestId: requestId ?? "", caller, legacy };
}
