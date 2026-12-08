import { requiredScope } from "./tool-definitions.ts";

export const BROWSER_GATEWAY_PATH = "/internal/browser-gateway";
export const BROWSER_GATEWAY_ISSUER = "https://x.aetherica.workers.dev";
export const BROWSER_GATEWAY_AUDIENCE = "https://x-8xah.onrender.com/internal/browser-gateway";
export const BROWSER_GATEWAY_TTL_SECONDS = 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface BrowserGatewayClaims {
  ownerId: string;
  tool: string;
  scope: string;
  scopes: string[];
  issuedAt: number;
  expiresAt: number;
  jti: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url value.");
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeObject(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(decoder.decode(fromBase64Url(value)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid assertion payload.");
  return parsed as Record<string, unknown>;
}

async function hmacKey(secret: string, usages: Array<"sign" | "verify">): Promise<CryptoKey> {
  if (typeof secret !== "string" || encoder.encode(secret).byteLength < 32) {
    throw new Error("Browser gateway secret must contain at least 32 UTF-8 bytes.");
  }
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

async function bodyDigest(body: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body))));
}

export async function signBrowserGatewayAssertion(
  secret: string, ownerId: string, tool: string, body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const scope = requiredScope(tool);
  if (!scope) throw new Error("Unknown Browser tool.");
  if (typeof ownerId !== "string" || ownerId.length < 1 || ownerId.length > 256) throw new Error("Invalid Browser owner identity.");
  if (!Number.isInteger(nowSeconds) || nowSeconds < 1) throw new Error("Invalid assertion time.");
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const claims = {
    iss: BROWSER_GATEWAY_ISSUER,
    aud: BROWSER_GATEWAY_AUDIENCE,
    sub: ownerId,
    tool,
    scope,
    scopes: ["browser:access", scope],
    iat: nowSeconds,
    exp: nowSeconds + BROWSER_GATEWAY_TTL_SECONDS,
    jti: crypto.randomUUID(),
    body_sha256: await bodyDigest(body),
  };
  const payload = base64Url(encoder.encode(JSON.stringify(claims)));
  const signingInput = header + "." + payload;
  const key = await hmacKey(secret, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput)));
  return signingInput + "." + base64Url(signature);
}

export async function verifyBrowserGatewayAssertion(
  secret: string, assertion: string, body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<BrowserGatewayClaims | null> {
  try {
    if (typeof assertion !== "string" || assertion.length > 8192 || !Number.isInteger(nowSeconds)) return null;
    const parts = assertion.split(".");
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
    const header = decodeObject(encodedHeader);
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;
    const key = await hmacKey(secret, ["verify"]);
    const signatureBytes = fromBase64Url(encodedSignature);
    const signatureBuffer = new ArrayBuffer(signatureBytes.byteLength);
    new Uint8Array(signatureBuffer).set(signatureBytes);
    const verified = await crypto.subtle.verify("HMAC", key, signatureBuffer, encoder.encode(encodedHeader + "." + encodedPayload));
    if (!verified) return null;
    const claims = decodeObject(encodedPayload);
    const ownerId = claims.sub;
    const tool = claims.tool;
    const scope = claims.scope;
    const scopes = claims.scopes;
    const issuedAt = claims.iat;
    const expiresAt = claims.exp;
    const jti = claims.jti;
    if (claims.iss !== BROWSER_GATEWAY_ISSUER || claims.aud !== BROWSER_GATEWAY_AUDIENCE) return null;
    if (typeof ownerId !== "string" || ownerId.length < 1 || ownerId.length > 256) return null;
    if (typeof tool !== "string" || typeof scope !== "string" || requiredScope(tool) !== scope) return null;
    if (!Array.isArray(scopes) || scopes.length !== 2 || scopes[0] !== "browser:access" || scopes[1] !== scope) return null;
    if (typeof issuedAt !== "number" || !Number.isInteger(issuedAt) || issuedAt > nowSeconds + 5 || issuedAt < nowSeconds - 30) return null;
    if (typeof expiresAt !== "number" || !Number.isInteger(expiresAt) || expiresAt <= nowSeconds || expiresAt > issuedAt + BROWSER_GATEWAY_TTL_SECONDS) return null;
    if (typeof jti !== "string" || !/^[0-9a-f-]{36}$/i.test(jti)) return null;
    if (claims.body_sha256 !== await bodyDigest(body)) return null;
    return { ownerId, tool, scope, scopes: [...scopes] as string[], issuedAt, expiresAt, jti };
  } catch {
    return null;
  }
}

/** Per-process replay cache. Render must run one instance, matching the Browser SQLite session store. */
export class BrowserGatewayReplayGuard {
  private readonly consumed = new Map<string, number>();
  private readonly maxEntries: number;
  constructor(maxEntries = 10_000) {
    if (!Number.isInteger(maxEntries) || maxEntries < 100 || maxEntries > 100_000) throw new Error("Invalid replay-cache capacity.");
    this.maxEntries = maxEntries;
  }
  consume(jti: string, expiresAt: number, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
    for (const [key, expiry] of this.consumed) if (expiry <= nowSeconds) this.consumed.delete(key);
    if (!/^[0-9a-f-]{36}$/i.test(jti) || !Number.isInteger(expiresAt) || expiresAt <= nowSeconds) return false;
    if (this.consumed.has(jti) || this.consumed.size >= this.maxEntries) return false;
    this.consumed.set(jti, expiresAt);
    return true;
  }
}
