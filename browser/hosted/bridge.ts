/**
 * Node-side verifier for the signed Cloudflare `/mcp` -> Browser service bridge.
 *
 * The secret is supplied only by the runtime secret manager. Without a valid HMAC, fresh timestamp,
 * exact path/method, matching body hash and a nonce that has never been used, no tool call reaches
 * the browser registry. Owner and scopes are read only from the signed request.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BRIDGE_DEFAULT_MAX_SKEW_SECONDS,
  BRIDGE_HEADERS,
  BRIDGE_MAX_BODY_BYTES,
  BRIDGE_MAX_MAX_SKEW_SECONDS,
  BRIDGE_MIN_MAX_SKEW_SECONDS,
  BRIDGE_MIN_SECRET_BYTES,
  BRIDGE_NONCE_GRACE_SECONDS,
  BRIDGE_PATH,
  base64UrlDecode,
  bridgeCanonicalString,
  isBrowserScope,
  normalizeBrowserScopes,
} from "./bridge-protocol.ts";
import { BROWSER_TOOL_NAMES } from "./tool-definitions.ts";

export class BridgeAuthError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiredScopes?: string[];
  constructor(code: string, status = 401, requiredScopes?: string[]) {
    super(code);
    this.name = "BridgeAuthError";
    this.status = status;
    this.code = code;
    if (requiredScopes) this.requiredScopes = requiredScopes;
  }
}

/** Persistent single-use nonce store. `true` means the nonce was fresh and is now consumed. */
export interface BridgeNonceStore {
  use(nonce: string, expiresAtMs: number, nowMs: number): boolean | Promise<boolean>;
}

/** Test-only and small-deployment store. The Node runtime uses the SQLite store. */
export class MemoryBridgeNonceStore implements BridgeNonceStore {
  private readonly used = new Map<string, number>();
  use(nonce: string, expiresAtMs: number, nowMs: number): boolean {
    for (const [key, expiry] of this.used) if (expiry <= nowMs) this.used.delete(key);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expiresAtMs);
    return true;
  }
}

/** Durable replay protection for the single-process Node runtime. */
export class SqliteBridgeNonceStore implements BridgeNonceStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS bridge_nonces (
      nonce TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    this.db.exec("CREATE INDEX IF NOT EXISTS bridge_nonces_expiry ON bridge_nonces(expires_at)");
  }

  use(nonce: string, expiresAtMs: number, nowMs: number): boolean {
    if (this.closed) throw new Error("Bridge nonce store is closed.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM bridge_nonces WHERE expires_at <= ?").run(nowMs);
      const result = this.db.prepare("INSERT OR IGNORE INTO bridge_nonces(nonce, expires_at) VALUES (?, ?)").run(nonce, expiresAtMs);
      this.db.exec("COMMIT");
      return result.changes === 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export interface BridgeVerifierOptions {
  secret: string | Uint8Array;
  nonceStore: BridgeNonceStore;
  maxSkewSeconds?: number;
  /** Millisecond clock; tests inject it. */
  now?: () => number;
  path?: string;
}

export interface VerifiedBridgeRequest {
  owner: string;
  scopes: string[];
  tool: string;
  arguments: Record<string, unknown>;
  body: string;
}

function secretBytes(secret: string | Uint8Array): Uint8Array {
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  if (bytes.byteLength < BRIDGE_MIN_SECRET_BYTES) throw new BridgeAuthError("bridge_not_configured", 503);
  return bytes;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function constantTimeHexEqual(actual: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(actual) || !/^[0-9a-f]{64}$/i.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function header(request: Request, name: string): string {
  const value = request.headers.get(name);
  if (value === null || value === "") throw new BridgeAuthError("invalid_request", 400);
  return value;
}

function validOwner(owner: string): boolean {
  return owner.length > 0 && owner.length <= 256 && !/[\u0000-\u001f\u007f]/.test(owner);
}

export async function verifyBridgeRequest(request: Request, rawBody: Uint8Array, options: BridgeVerifierOptions): Promise<VerifiedBridgeRequest> {
  const secret = secretBytes(options.secret);
  const expectedPath = options.path ?? BRIDGE_PATH;
  const skew = Math.max(BRIDGE_MIN_MAX_SKEW_SECONDS, Math.min(options.maxSkewSeconds ?? BRIDGE_DEFAULT_MAX_SKEW_SECONDS, BRIDGE_MAX_MAX_SKEW_SECONDS));
  const nowMs = (options.now ?? Date.now)();

  if (request.method !== "POST") throw new BridgeAuthError("method_not_allowed", 405);
  if (new URL(request.url).pathname !== expectedPath) throw new BridgeAuthError("not_found", 404);
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new BridgeAuthError("invalid_request", 415);
  if (rawBody.byteLength > BRIDGE_MAX_BODY_BYTES) throw new BridgeAuthError("body_too_large", 413);

  const timestamp = header(request, BRIDGE_HEADERS.timestamp);
  if (!/^\d{1,12}$/.test(timestamp)) throw new BridgeAuthError("invalid_request", 400);
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(Math.floor(nowMs / 1000) - timestampSeconds) > skew) {
    throw new BridgeAuthError("stale_timestamp", 401);
  }

  const nonce = header(request, BRIDGE_HEADERS.nonce);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) throw new BridgeAuthError("invalid_request", 400);

  let owner: string;
  let scopes: string[];
  try {
    owner = base64UrlDecode(header(request, BRIDGE_HEADERS.owner));
    const rawScopes = base64UrlDecode(header(request, BRIDGE_HEADERS.scopes)).split(/\s+/).filter(Boolean);
    // Unknown scopes are refused rather than silently dropped, so a caller cannot widen the contract.
    for (const scope of rawScopes) if (!isBrowserScope(scope)) throw new BridgeAuthError("invalid_request", 400);
    scopes = normalizeBrowserScopes(rawScopes);
  } catch (error) {
    if (error instanceof BridgeAuthError) throw error;
    throw new BridgeAuthError("invalid_request", 400);
  }
  if (!validOwner(owner)) throw new BridgeAuthError("invalid_request", 400);

  const signature = header(request, BRIDGE_HEADERS.signature);
  const canonical = bridgeCanonicalString({
    timestamp,
    nonce,
    method: request.method,
    path: expectedPath,
    owner,
    scopes,
    bodySha256: sha256Hex(rawBody),
  });
  const expected = createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
  if (!constantTimeHexEqual(signature, expected)) throw new BridgeAuthError("invalid_signature", 401);

  // Consume the nonce only after the signature is known good: an unauthenticated request must not
  // be able to burn a nonce that a legitimate in-flight request is about to use.
  const expiresAtMs = (timestampSeconds + skew + BRIDGE_NONCE_GRACE_SECONDS) * 1000;
  if (!(await options.nonceStore.use(nonce, expiresAtMs, nowMs))) throw new BridgeAuthError("replayed_nonce", 401);

  if (!scopes.includes("browser:access")) throw new BridgeAuthError("insufficient_scope", 403, ["browser:access"]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    throw new BridgeAuthError("invalid_body", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new BridgeAuthError("invalid_body", 400);
  const envelope = parsed as { tool?: unknown; arguments?: unknown };
  if (typeof envelope.tool !== "string" || !BROWSER_TOOL_NAMES.has(envelope.tool)) throw new BridgeAuthError("unknown_tool", 400);
  if (envelope.arguments !== undefined && (envelope.arguments === null || typeof envelope.arguments !== "object" || Array.isArray(envelope.arguments))) {
    throw new BridgeAuthError("invalid_body", 400);
  }
  return {
    owner,
    scopes,
    tool: envelope.tool,
    arguments: (envelope.arguments as Record<string, unknown> | undefined) ?? {},
    body: new TextDecoder().decode(rawBody),
  };
}
