// Sign-in providers: Google, GitHub and OpenAI ("Sign in with ChatGPT"). One shape for all three, so
// the MCP authorization flow, the account page and the approval page share one implementation.
//
// A provider is enabled only when its client ID and secret are configured as Worker secrets:
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET    (OpenID Connect, scope openid)
//   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET    (OAuth app, no scope: the public numeric user ID only)
//   OPENAI_CLIENT_ID / OPENAI_CLIENT_SECRET    (OpenID Connect, scope openid; hosted clients are issued by OpenAI)
//
// Only the provider's stable subject is used (Google/OpenAI `sub`, GitHub numeric `id`), never an e-mail
// address or a user name, so nothing personal is stored in the account registry.
// Pure functions plus fetch; no Workers APIs, so the module runs under the Node test runner.

import { parseIdToken } from "./google.ts";

export type ProviderId = "google" | "github" | "openai";
export const PROVIDER_IDS: readonly ProviderId[] = ["google", "github", "openai"];

export interface ProviderEnv {
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;
	OPENAI_CLIENT_ID?: string;
	OPENAI_CLIENT_SECRET?: string;
}

interface ProviderSpec {
	id: ProviderId;
	label: string;
	callbackPath: string;
	authorizeUrl: string;
	tokenUrl: string;
	scope: string;
	/** OpenID Connect providers return an ID token; GitHub returns an access token for /user. */
	oidc: boolean;
	issuers?: readonly string[];
	/** Fixed HTTPS JWKS endpoint published by the OIDC provider. */
	jwksUrl?: string;
	/** How the client secret is sent to the token endpoint. */
	clientAuth: "post" | "basic";
	extraAuthorizeParams?: Record<string, string>;
}

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
	google: {
		id: "google", label: "Google", callbackPath: "/oauth/google/callback",
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token",
		scope: "openid", oidc: true, issuers: ["https://accounts.google.com", "accounts.google.com"], jwksUrl: "https://www.googleapis.com/oauth2/v3/certs", clientAuth: "post",
		extraAuthorizeParams: { prompt: "select_account" },
	},
	github: {
		id: "github", label: "GitHub", callbackPath: "/oauth/github/callback",
		authorizeUrl: "https://github.com/login/oauth/authorize", tokenUrl: "https://github.com/login/oauth/access_token",
		scope: "", oidc: false, clientAuth: "post", extraAuthorizeParams: { allow_signup: "true" },
	},
	openai: {
		id: "openai", label: "ChatGPT", callbackPath: "/oauth/openai/callback",
		authorizeUrl: "https://auth.openai.com/api/accounts/authorize", tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
		scope: "openid", oidc: true, issuers: ["https://auth.openai.com"], jwksUrl: "https://auth.openai.com/.well-known/jwks.json", clientAuth: "basic",
	},
};

export const isProviderId = (v: unknown): v is ProviderId => typeof v === "string" && (PROVIDER_IDS as readonly string[]).includes(v);

function credentials(env: ProviderEnv, id: ProviderId): { clientId: string; clientSecret: string } | null {
	const key = id.toUpperCase() as "GOOGLE" | "GITHUB" | "OPENAI";
	const clientId = env[`${key}_CLIENT_ID`];
	const clientSecret = env[`${key}_CLIENT_SECRET`];
	return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Providers with credentials, in display order. */
export function enabledProviders(env: ProviderEnv): ProviderId[] {
	return PROVIDER_IDS.filter((id) => credentials(env, id) !== null);
}

export function providerForCallbackPath(pathname: string): ProviderId | null {
	return PROVIDER_IDS.find((id) => PROVIDERS[id].callbackPath === pathname) ?? null;
}

export function authorizeUrl(env: ProviderEnv, id: ProviderId, o: { origin: string; state: string; codeChallenge: string; nonce?: string }): string {
	const spec = PROVIDERS[id];
	const creds = credentials(env, id);
	if (!creds) throw new Error(`${spec.label} sign-in is not configured`);
	const params: Record<string, string> = {
		client_id: creds.clientId,
		redirect_uri: o.origin + spec.callbackPath,
		response_type: "code",
		state: o.state,
		code_challenge: o.codeChallenge,
		code_challenge_method: "S256",
		...(spec.scope ? { scope: spec.scope } : {}),
		...(spec.oidc && o.nonce ? { nonce: o.nonce } : {}),
		...(spec.extraAuthorizeParams ?? {}),
	};
	const url = new URL(spec.authorizeUrl);
	url.search = new URLSearchParams(params).toString();
	return url.toString();
}

/** The stable subject at the provider after a successful code exchange. */
export interface ProviderIdentity { provider: ProviderId; subject: string }

interface CachedJwks {
	keys: JsonWebKey[];
	expiresAt: number;
	fetchedAt: number;
}
const JWKS_CACHE = new Map<string, CachedJwks>();
const JWKS_MAX_BYTES = 256 * 1024;
const JWKS_TIMEOUT_MS = 5_000;
const TOKEN_TIMEOUT_MS = 10_000;

/**
 * Fetch a fixed provider endpoint, treating any redirect as an error. `redirect: "error"` throws in
 * workerd unless the `fetch_redirect_error` compatibility flag is set ("Invalid redirect value"), so
 * use `manual` and reject the response here instead.
 */
async function fetchEndpoint(fetcher: typeof fetch, url: string, init: RequestInit, failure: string): Promise<Response> {
	const response = await fetcher(url, { ...init, redirect: "manual" });
	if ((response.type as string) === "opaqueredirect" || (response.status >= 300 && response.status < 400)) throw new Error(failure);
	return response;
}

/** Reads a response body, refusing to buffer more than `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new Error("Provider signing keys response is too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return new TextDecoder().decode(bytes);
}

function decodeBase64Url(value: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Malformed ID token");
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function parseMaxAge(value: string | null): number {
	if (!value) return 300;
	if (/\b(?:no-store|no-cache)\b/i.test(value)) return 0;
	const match = /(?:^|,)\s*max-age=(\d+)/i.exec(value);
	if (!match) return 300;
	return Math.max(0, Math.min(3600, Number(match[1])));
}

async function loadJwks(url: string, fetcher: typeof fetch, nowSeconds: number, force = false): Promise<CachedJwks> {
	const cached = JWKS_CACHE.get(url);
	if (!force && cached && cached.expiresAt > nowSeconds) return cached;
	const response = await fetchEndpoint(fetcher, url, {
		method: "GET",
		headers: { Accept: "application/json" },
		signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
	}, "Provider signing keys could not be loaded");
	if (!response.ok) throw new Error("Provider signing keys could not be loaded");
	const declared = response.headers.get("content-length");
	if (declared && Number(declared) > JWKS_MAX_BYTES) throw new Error("Provider signing keys response is too large");
	const raw = await readCapped(response, JWKS_MAX_BYTES);
	let document: unknown;
	try { document = JSON.parse(raw); } catch { throw new Error("Provider signing keys response is malformed"); }
	if (!document || typeof document !== "object" || !Array.isArray((document as { keys?: unknown }).keys) || (document as { keys: unknown[] }).keys.length > 32) {
		throw new Error("Provider signing keys response is malformed");
	}
	const keys = (document as { keys: unknown[] }).keys.filter((key): key is JsonWebKey =>
		!!key && typeof key === "object" && (key as JsonWebKey).kty === "RSA" &&
		((key as JsonWebKey & { use?: string }).use === undefined || (key as JsonWebKey & { use?: string }).use === "sig") &&
		((key as JsonWebKey & { alg?: string }).alg === undefined || (key as JsonWebKey & { alg?: string }).alg === "RS256"));
	if (!keys.length) throw new Error("Provider signing keys response contains no supported RSA signing keys");
	const ttl = parseMaxAge(response.headers.get("cache-control"));
	const entry = { keys, expiresAt: nowSeconds + ttl, fetchedAt: nowSeconds };
	JWKS_CACHE.set(url, entry);
	return entry;
}

/** Verify the RS256 signature against the provider's published JWKS before trusting ID-token claims. */
async function verifyIdTokenSignature(idToken: string, jwksUrl: string, fetcher: typeof fetch, nowSeconds: number): Promise<void> {
	const parts = idToken.split(".");
	if (parts.length !== 3 || idToken.length > 16 * 1024) throw new Error("Malformed ID token");
	let header: Record<string, unknown>;
	try { header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]!))) as Record<string, unknown>; }
	catch { throw new Error("Malformed ID token header"); }
	if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.kid.length > 128 || header.b64 === false || (header.typ !== undefined && header.typ !== "JWT") ||
		(header.crit !== undefined && (!Array.isArray(header.crit) || header.crit.length > 0))) {
		throw new Error("ID token uses an unsupported signing header");
	}
	let jwks = await loadJwks(jwksUrl, fetcher, nowSeconds);
	let jwk = jwks.keys.find((key) => (key as JsonWebKey & { kid?: string }).kid === header.kid);
	// Refresh once on a key miss, but avoid turning arbitrary kid values into a JWKS-fetch amplifier.
	if (!jwk && nowSeconds - jwks.fetchedAt >= 30) {
		jwks = await loadJwks(jwksUrl, fetcher, nowSeconds, true);
		jwk = jwks.keys.find((key) => (key as JsonWebKey & { kid?: string }).kid === header.kid);
	}
	if (!jwk) throw new Error("ID token signing key was not found");
	try {
		const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
		const valid = await crypto.subtle.verify(
			{ name: "RSASSA-PKCS1-v1_5" }, publicKey, decodeBase64Url(parts[2]!), new TextEncoder().encode(parts[0] + "." + parts[1]),
		);
		if (!valid) throw new Error("invalid signature");
	} catch {
		throw new Error("ID token signature verification failed");
	}
}


/**
 * Exchanges the authorization code and returns the provider's stable subject. OIDC ID-token
 * signatures are verified against the provider's fixed JWKS endpoint before issuer/audience/expiry/
 * nonce claims are trusted; GitHub's numeric user ID comes from its API with the access token just issued.
 */
export async function exchangeCode(
	env: ProviderEnv, id: ProviderId, o: { origin: string; code: string; verifier: string; nonce?: string },
	fetcher: typeof fetch = fetch, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<ProviderIdentity> {
	const spec = PROVIDERS[id];
	const creds = credentials(env, id);
	if (!creds) throw new Error(`${spec.label} sign-in is not configured`);
	const body = new URLSearchParams({
		grant_type: "authorization_code", code: o.code, redirect_uri: o.origin + spec.callbackPath, code_verifier: o.verifier,
		...(spec.clientAuth === "post" ? { client_id: creds.clientId, client_secret: creds.clientSecret } : {}),
	});
	const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	if (spec.clientAuth === "basic") headers.Authorization = `Basic ${btoa(`${encodeURIComponent(creds.clientId)}:${encodeURIComponent(creds.clientSecret)}`)}`;
	const response = await fetchEndpoint(fetcher, spec.tokenUrl, {
		method: "POST", headers, body,
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
	}, `${spec.label} token exchange failed (provider redirected)`);
	const tokens = (await response.json().catch(() => ({}))) as { id_token?: string; access_token?: string; error?: string; error_description?: string };
	if (!response.ok || tokens.error) throw new Error(`${spec.label} token exchange failed (${response.status}${tokens.error ? ` ${tokens.error}` : ""}${typeof tokens.error_description === "string" ? `: ${tokens.error_description.slice(0, 120)}` : ""})`);
	if (spec.oidc) {
		if (!tokens.id_token) throw new Error(`${spec.label} returned no ID token`);
		if (!o.nonce) throw new Error(`${spec.label} sign-in is missing its OIDC nonce`);
		if (!spec.jwksUrl) throw new Error(`${spec.label} signing-key endpoint is not configured`);
		await verifyIdTokenSignature(tokens.id_token, spec.jwksUrl, fetcher, nowSeconds);
		const { sub } = parseIdToken(tokens.id_token, { issuers: spec.issuers!, clientId: creds.clientId, nowSeconds, expectedNonce: o.nonce });
		return { provider: id, subject: sub };
	}
	if (!tokens.access_token) throw new Error(`${spec.label} returned no access token`);
	const user = await fetchEndpoint(fetcher, "https://api.github.com/user", {
		headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Aetherica", "X-GitHub-Api-Version": "2022-11-28" },
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
	}, "GitHub user lookup was redirected");
	const profile = (await user.json().catch(() => ({}))) as { id?: unknown };
	if (!user.ok || typeof profile.id !== "number" || !Number.isSafeInteger(profile.id) || profile.id <= 0) throw new Error(`GitHub user lookup failed (${user.status})`);
	return { provider: id, subject: String(profile.id) };
}
