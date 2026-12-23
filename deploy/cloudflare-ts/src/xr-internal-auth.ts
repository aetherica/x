// Authenticated contract for the private X -> XR dispatch path.
//
// The X Worker calls the private rigorx-xr Worker over the XR_INTERNAL service binding.
// Every dispatch request carries an HMAC-SHA256 signature over a short-lived, canonical
// xr-internal-v1 envelope matching XR's verifyXrInternalDispatch contract.
//
// The shared secret (XR_INTERNAL_DISPATCH_SECRET) is provisioned out of band as a Worker
// secret binding on both Workers. It is never a repository variable or a log field.

export const XR_INTERNAL_DISPATCH_PATH = "/_internal/dispatch";
export const XR_INTERNAL_PROTOCOL = "xr-internal-v1";
export const XR_INTERNAL_CALLER = "rigorx-mcp";
export const XR_INTERNAL_MIN_SECRET_BYTES = 32;

export const XR_INTERNAL_PROTOCOL_HEADER = "x-xr-internal-protocol";
export const XR_INTERNAL_CALLER_HEADER = "x-xr-internal-caller";
export const XR_INTERNAL_TIMESTAMP_HEADER = "x-xr-internal-timestamp";
export const XR_INTERNAL_SIGNATURE_HEADER = "x-xr-internal-signature";

const encoder = new TextEncoder();

export function isXrInternalDispatchSecretConfigured(secret: string | undefined): secret is string {
	return typeof secret === "string" && encoder.encode(secret).byteLength >= XR_INTERNAL_MIN_SECRET_BYTES;
}

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret: string): Promise<CryptoKey> {
	if (!isXrInternalDispatchSecretConfigured(secret)) {
		throw new Error(`XR internal dispatch secret must contain at least ${XR_INTERNAL_MIN_SECRET_BYTES} UTF-8 bytes.`);
	}
	return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function signingInput(caller: string, timestamp: number, body: string): Promise<string> {
	return `${XR_INTERNAL_PROTOCOL}\n${caller}\n${timestamp}\n${await sha256Hex(body)}`;
}

/** Sign a private X -> XR dispatch body using the xr-internal-v1 HMAC-SHA256 envelope. */
export async function signXrInternalDispatch(
	secret: string,
	body: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
	if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 1) throw new RangeError("Invalid dispatch timestamp.");
	const key = await hmacKey(secret);
	const signature = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, encoder.encode(await signingInput(XR_INTERNAL_CALLER, nowSeconds, body))),
	);
	return {
		[XR_INTERNAL_PROTOCOL_HEADER]: XR_INTERNAL_PROTOCOL,
		[XR_INTERNAL_CALLER_HEADER]: XR_INTERNAL_CALLER,
		[XR_INTERNAL_TIMESTAMP_HEADER]: String(nowSeconds),
		[XR_INTERNAL_SIGNATURE_HEADER]: [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
	};
}
