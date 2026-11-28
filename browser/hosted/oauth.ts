import type { BrowserTokenClaims, BrowserTokenVerifier } from "./http-mcp.ts";

export type BrowserSigningKey =
  | { kid: string; alg: "ES256"; publicKey: CryptoKey | JsonWebKey }
  | { kid: string; alg: "HS256"; secret: Uint8Array };

export interface BrowserOAuthVerifierOptions {
  issuer: string;
  audience: string;
  rejectedAudiences?: string[];
  keys: BrowserSigningKey[];
  requiredScope?: string;
  leewaySeconds?: number;
  maxLifetimeSeconds?: number;
}

const encoder = new TextEncoder();
const asArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;
const decodeBase64Url = (value: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("bad");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};
function decodeJsonPart(value: string): Record<string, unknown> {
  const parsed = JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad");
  return parsed as Record<string, unknown>;
}
function audienceList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((x) => typeof x === "string")) return value as string[];
  return [];
}
function bytesToBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function assertDistinctFromRigorXSecret(browserSecret: Uint8Array, rigorXSecret: Uint8Array): void {
  if (browserSecret.length < 32 || rigorXSecret.length < 32 || constantTimeEqual(browserSecret, rigorXSecret)) {
    throw new Error("Browser MCP and RIGOR-X signing secrets must be distinct, at least 32 bytes, and independently provisioned.");
  }
}

/** Dedicated Browser MCP JWT access-token verifier. It never accepts caller-provided owner IDs. */
export function createBrowserTokenVerifier(options: BrowserOAuthVerifierOptions): BrowserTokenVerifier {
  const issuer = new URL(options.issuer).origin;
  const audience = new URL(options.audience).origin + new URL(options.audience).pathname.replace(/\/$/, "");
  if (!issuer || !audience.startsWith("https://")) throw new Error("Browser MCP issuer and resource must be HTTPS.");
  const rejected = new Set(options.rejectedAudiences ?? []);
  if (rejected.has(audience)) throw new Error("Browser MCP audience cannot be in the rejected-audience list.");
  const leeway = Math.max(0, Math.min(options.leewaySeconds ?? 30, 120));
  const maxLifetime = Math.max(60, Math.min(options.maxLifetimeSeconds ?? 3600, 86_400));
  const keys = new Map<string, BrowserSigningKey>();
  for (const key of options.keys) {
    if (!key.kid || keys.has(key.kid)) throw new Error("Browser MCP signing keys require unique non-empty key IDs.");
    if (key.alg === "HS256" && key.secret.length < 32) throw new Error("Browser MCP HS256 key must contain at least 32 bytes.");
    keys.set(key.kid, key);
  }
  if (!keys.size) throw new Error("At least one Browser MCP verification key is required.");

  return async (token, expectedAudience): Promise<BrowserTokenClaims | null> => {
    try {
      const parts = token.split(".");
      if (parts.length !== 3 || parts.some((part) => !part)) return null;
      const header = decodeJsonPart(parts[0]!);
      if (header.alg !== "HS256" && header.alg !== "ES256") return null;
      if (header.typ !== "at+jwt" || header.crit !== undefined || typeof header.kid !== "string") return null;
      const key = keys.get(header.kid);
      if (!key || key.alg !== header.alg) return null;
      const signingInput = encoder.encode(parts[0] + "." + parts[1]);
      const signature = decodeBase64Url(parts[2]!);
      let valid = false;
      if (key.alg === "HS256") {
        const imported = await crypto.subtle.importKey("raw", asArrayBuffer(key.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
        valid = await crypto.subtle.verify("HMAC", imported, asArrayBuffer(signature), asArrayBuffer(signingInput));
      } else {
        const publicKey = key.publicKey instanceof CryptoKey
          ? key.publicKey
          : await crypto.subtle.importKey("jwk", key.publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        // JWT ES256 uses a 64-byte IEEE-P1363 signature, the WebCrypto representation.
        if (signature.length !== 64) return null;
        valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, asArrayBuffer(signature), asArrayBuffer(signingInput));
      }
      if (!valid) return null;

      const claims = decodeJsonPart(parts[1]!);
      const now = Math.floor(Date.now() / 1000);
      if (claims.iss !== issuer || !Number.isFinite(claims.exp) || typeof claims.exp !== "number") return null;
      if (claims.exp <= now - leeway || claims.exp > now + maxLifetime + leeway) return null;
      if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > now + leeway)) return null;
      if (claims.iat !== undefined && (typeof claims.iat !== "number" || claims.iat > now + leeway || claims.exp - claims.iat > maxLifetime)) return null;
      const audiences = audienceList(claims.aud);
      if (!audiences.includes(audience) || audiences.some((a) => rejected.has(a))) return null;
      if (expectedAudience !== audience) return null;
      if (options.requiredScope && !(typeof claims.scope === "string" && claims.scope.split(/\s+/).includes(options.requiredScope))) return null;
      if (typeof claims.sub !== "string" || !claims.sub.trim()) return null;
      const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
      return { ownerId: claims.sub, audience, expiresAt: claims.exp, scopes };
    } catch {
      // Deliberately generic: no token, claim, key or parsing material is returned to the caller.
      return null;
    }
  };
}

/** Test helper: JWT-compatible base64url encoding. */
export const encodeBrowserJwtPart = (value: unknown): string => bytesToBase64Url(encoder.encode(JSON.stringify(value)));
