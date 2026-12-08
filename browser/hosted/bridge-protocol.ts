/**
 * Wire contract for the signed Cloudflare `/mcp` -> Node Browser service bridge.
 *
 * Dependency-free: the Cloudflare Worker and the Node receiver both import this module, so the
 * canonical string and header names cannot drift. The secret is never part of this module.
 */

import { BROWSER_SCOPES, type BrowserScope } from "./tool-definitions.ts";

export const BRIDGE_PATH = "/internal/browser-bridge";
export const BRIDGE_VERSION = "aetherica-browser-bridge-v1";
/** The bridge carries one tool call; this is far above any browser tool payload. */
export const BRIDGE_MAX_BODY_BYTES = 1_048_576;
export const BRIDGE_MIN_SECRET_BYTES = 32;
export const BRIDGE_DEFAULT_MAX_SKEW_SECONDS = 30;
export const BRIDGE_MIN_MAX_SKEW_SECONDS = 5;
export const BRIDGE_MAX_MAX_SKEW_SECONDS = 120;
/** Extra nonce retention beyond the accepted timestamp window, so a late replay cannot slip in. */
export const BRIDGE_NONCE_GRACE_SECONDS = 300;

export const BRIDGE_HEADERS = {
  timestamp: "x-aetherica-bridge-timestamp",
  nonce: "x-aetherica-bridge-nonce",
  owner: "x-aetherica-bridge-owner",
  scopes: "x-aetherica-bridge-scopes",
  signature: "x-aetherica-bridge-signature",
} as const;

const BROWSER_SCOPE_SET: ReadonlySet<string> = new Set(BROWSER_SCOPES);

export function isBrowserScope(value: string): value is BrowserScope {
  return BROWSER_SCOPE_SET.has(value);
}

/** Keep only known browser scopes, de-duplicated and sorted, so both sides sign the same value. */
export function normalizeBrowserScopes(scopes: readonly string[] | undefined): string[] {
  const unique = new Set<string>();
  for (const scope of scopes ?? []) {
    if (isBrowserScope(scope)) unique.add(scope);
  }
  return [...unique].sort();
}

export interface BridgeCanonicalInput {
  timestamp: string;
  nonce: string;
  method: string;
  path: string;
  owner: string;
  scopes: readonly string[];
  bodySha256: string;
}

/** The exact string covered by the HMAC. Every security-relevant field is included. */
export function bridgeCanonicalString(input: BridgeCanonicalInput): string {
  return [
    BRIDGE_VERSION,
    input.timestamp,
    input.nonce,
    input.method,
    input.path,
    input.owner,
    normalizeBrowserScopes(input.scopes).join(" "),
    input.bodySha256,
  ].join("\n");
}

/** JWT-style base64url for UTF-8 text; available in Node and workerd. */
export function base64UrlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("Invalid base64url value.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
