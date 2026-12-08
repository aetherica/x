/**
 * Cloudflare Worker client for the signed service-to-service browser bridge.
 *
 * The Worker never runs a browser. It validates the `/mcp` OAuth context, signs one browser tool
 * call, and sends it to the Node Browser service. The secret is read from the Worker environment
 * (runtime secret manager) and never logged, serialized or returned.
 */

import type { JsonObject } from "./pipeline.ts";
import type { BrowserToolBridge } from "./mcp.ts";
import {
  BRIDGE_DEFAULT_MAX_SKEW_SECONDS,
  BRIDGE_HEADERS,
  BRIDGE_MAX_MAX_SKEW_SECONDS,
  BRIDGE_MIN_MAX_SKEW_SECONDS,
  BRIDGE_MIN_SECRET_BYTES,
  BRIDGE_PATH,
  base64UrlEncode,
  bridgeCanonicalString,
  isBrowserScope,
  normalizeBrowserScopes,
} from "../../../browser/hosted/bridge-protocol.ts";
import { BROWSER_ACCESS_SCOPE, requiredScope } from "../../../browser/hosted/tool-definitions.ts";
import { browserScopeChallenge, browserUnavailableResult, rewriteBrowserScopeChallenge } from "../../../browser/hosted/scope-challenge.ts";

export interface BrowserBridgeEnvironment {
  AETHERICA_BROWSER_BRIDGE_ENABLED?: string;
  AETHERICA_BROWSER_BRIDGE_URL?: string;
  AETHERICA_BROWSER_BRIDGE_SECRET?: string;
  AETHERICA_BROWSER_BRIDGE_TIMEOUT_MS?: string;
  [key: string]: unknown;
}

export interface BrowserBridgeConfig {
  /** Origin of the Node Browser service, for example https://x-8xah.onrender.com. */
  bridgeOrigin: string;
  secret: string;
  timeoutMs: number;
  /** The public `/mcp` protected-resource metadata URL the challenge must point at. */
  resourceMetadataUrl: string;
}

export interface BrowserBridgeConfigResult {
  config: BrowserBridgeConfig | null;
  /** Sanitized configuration problem; never contains a secret. */
  error: string | null;
}

function parseOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
  return null;
}

function timeoutFromEnv(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 60_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1_000 || value > 120_000) return null;
  return value;
}

/** Default-off, fail-closed configuration. A partial or invalid configuration yields no bridge. */
export function loadBrowserBridgeConfig(env: BrowserBridgeEnvironment, publicOrigin: string): BrowserBridgeConfigResult {
  const flag = (env.AETHERICA_BROWSER_BRIDGE_ENABLED ?? "false").trim().toLowerCase();
  if (!["true", "false", "1", "0"].includes(flag)) {
    return { config: null, error: "AETHERICA_BROWSER_BRIDGE_ENABLED must be true, false, 1 or 0" };
  }
  if (flag !== "true" && flag !== "1") return { config: null, error: null };

  const bridgeOrigin = parseOrigin(env.AETHERICA_BROWSER_BRIDGE_URL);
  if (!bridgeOrigin) {
    return { config: null, error: "AETHERICA_BROWSER_BRIDGE_URL must be an HTTPS origin (or a localhost HTTP origin for tests)" };
  }
  const secret = env.AETHERICA_BROWSER_BRIDGE_SECRET ?? "";
  if (new TextEncoder().encode(secret).byteLength < BRIDGE_MIN_SECRET_BYTES) {
    return { config: null, error: `AETHERICA_BROWSER_BRIDGE_SECRET must be at least ${BRIDGE_MIN_SECRET_BYTES} bytes` };
  }
  const timeoutMs = timeoutFromEnv(env.AETHERICA_BROWSER_BRIDGE_TIMEOUT_MS);
  if (timeoutMs === null) {
    return { config: null, error: "AETHERICA_BROWSER_BRIDGE_TIMEOUT_MS must be an integer from 1000 to 120000" };
  }
  const origin = parseOrigin(publicOrigin);
  if (!origin) return { config: null, error: "The public origin is not a valid HTTPS origin" };
  return {
    config: {
      bridgeOrigin,
      secret,
      timeoutMs,
      resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp`,
    },
    error: null,
  };
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, canonical: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface SignBridgeInput {
  owner: string;
  scopes: readonly string[];
  tool: string;
  arguments: JsonObject;
  /** Test hooks; production always generates a fresh nonce and current timestamp. */
  nonce?: string;
  timestamp?: string;
  nowMs?: number;
}

export interface SignedBridgeRequest {
  body: string;
  headers: Record<string, string>;
}

/** Sign one bridge call. Exported so tests exercise the exact bytes the Worker sends. */
export async function signBridgeRequest(config: BrowserBridgeConfig, input: SignBridgeInput): Promise<SignedBridgeRequest> {
  const body = JSON.stringify({ tool: input.tool, arguments: input.arguments });
  const timestamp = input.timestamp ?? Math.floor((input.nowMs ?? Date.now()) / 1000).toString();
  const nonce = input.nonce ?? randomNonce();
  const scopes = normalizeBrowserScopes(input.scopes);
  const bodySha256 = await sha256Hex(new TextEncoder().encode(body));
  const canonical = bridgeCanonicalString({
    timestamp,
    nonce,
    method: "POST",
    path: BRIDGE_PATH,
    owner: input.owner,
    scopes,
    bodySha256,
  });
  const signature = await hmacHex(config.secret, canonical);
  return {
    body,
    headers: {
      "content-type": "application/json",
      [BRIDGE_HEADERS.timestamp]: timestamp,
      [BRIDGE_HEADERS.nonce]: nonce,
      [BRIDGE_HEADERS.owner]: base64UrlEncode(input.owner),
      [BRIDGE_HEADERS.scopes]: base64UrlEncode(scopes.join(" ")),
      [BRIDGE_HEADERS.signature]: signature,
    },
  };
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(ms) : undefined;
}

async function safeJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createBrowserBridgeClient(config: BrowserBridgeConfig): BrowserToolBridge {
  return {
    async call(owner: string, scopes: readonly string[], name: string, args: JsonObject): Promise<JsonObject> {
      if (typeof owner !== "string" || !owner || owner.length > 256) return browserUnavailableResult();
      const scope = requiredScope(name);
      if (!scope) return { content: [{ type: "text", text: "Unknown browser tool." }], isError: true };
      const normalized = normalizeBrowserScopes(scopes);
      if (!normalized.includes(BROWSER_ACCESS_SCOPE)) {
        return browserScopeChallenge([BROWSER_ACCESS_SCOPE], config.resourceMetadataUrl, BROWSER_ACCESS_SCOPE) as unknown as JsonObject;
      }
      if (!normalized.includes(scope)) {
        return browserScopeChallenge([scope], config.resourceMetadataUrl, scope) as unknown as JsonObject;
      }
      try {
        const signed = await signBridgeRequest(config, { owner, scopes: normalized, tool: name, arguments: args });
        const response = await fetch(`${config.bridgeOrigin}${BRIDGE_PATH}`, {
          method: "POST",
          headers: signed.headers,
          body: signed.body,
          redirect: "manual",
          ...(timeoutSignal(config.timeoutMs) ? { signal: timeoutSignal(config.timeoutMs) } : {}),
        });
        if (response.status >= 300 && response.status < 400) return browserUnavailableResult();
        if (response.status === 403) {
          const body = await safeJson(response);
          if (body?.error === "insufficient_scope" && Array.isArray(body.required)) {
            const required = body.required.filter((value): value is string => typeof value === "string" && isBrowserScope(value));
            return browserScopeChallenge(required.length ? required : [scope], config.resourceMetadataUrl, required[required.length - 1]) as unknown as JsonObject;
          }
          return browserUnavailableResult();
        }
        if (response.status !== 200) return browserUnavailableResult();
        const body = await safeJson(response);
        if (!body || body.ok !== true || !body.result || typeof body.result !== "object" || Array.isArray(body.result)) {
          return browserUnavailableResult();
        }
        return rewriteBrowserScopeChallenge(body.result as Record<string, unknown>, config.resourceMetadataUrl) as JsonObject;
      } catch {
        // No transport detail, URL, signature or secret is returned to the model.
        return browserUnavailableResult();
      }
    },
  };
}

/** The bridge's maximum accepted clock skew; exported for operator documentation and tests. */
export const BROWSER_BRIDGE_SKEW_BOUNDS = {
  min: BRIDGE_MIN_MAX_SKEW_SECONDS,
  default: BRIDGE_DEFAULT_MAX_SKEW_SECONDS,
  max: BRIDGE_MAX_MAX_SKEW_SECONDS,
} as const;
