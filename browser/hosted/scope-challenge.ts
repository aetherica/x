/**
 * MCP `insufficient_scope` challenge helpers for browser tools exposed through `/mcp`.
 * Dependency-free so the Worker and Node runtime share the exact shape.
 */

export interface BrowserScopeChallengeResult {
  content: Array<{ type: "text"; text: string }>;
  _meta: { "mcp/www_authenticate": string[] };
  isError: true;
}

function unique(scopes: readonly string[]): string[] {
  return [...new Set(scopes.filter(Boolean))];
}

/** Build the same result shape the standalone Browser MCP transport uses for a scope denial. */
export function browserScopeChallenge(requiredScopes: readonly string[], resourceMetadataUrl: string, missingScope?: string): BrowserScopeChallengeResult {
  const scopes = unique(["browser:access", ...requiredScopes]);
  const missing = missingScope ?? requiredScopes[requiredScopes.length - 1] ?? "browser:access";
  const challenge = `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", error_description="Additional authorization is required for this browser operation.", scope="${scopes.join(" ")}"`;
  return {
    content: [{ type: "text", text: `Additional authorization required: ${missing}.` }],
    _meta: { "mcp/www_authenticate": [challenge] },
    isError: true,
  };
}

/**
 * Replace the Browser MCP resource metadata pointer with the `/mcp` metadata pointer. The caller's
 * token belongs to `/mcp`; a challenge that points at `/browser-mcp` would be unusable there.
 */
export function rewriteBrowserScopeChallenge<T extends Record<string, unknown>>(result: T, resourceMetadataUrl: string): T {
  const meta = result._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return result;
  const challenges = (meta as Record<string, unknown>)["mcp/www_authenticate"];
  if (!Array.isArray(challenges)) return result;
  const rewritten = challenges.map((challenge) =>
    typeof challenge === "string"
      ? challenge.replace(/resource_metadata="[^"]*"/, `resource_metadata="${resourceMetadataUrl}"`)
      : challenge,
  );
  return { ...result, _meta: { ...(meta as Record<string, unknown>), "mcp/www_authenticate": rewritten } };
}

export function browserUnavailableResult(): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [{ type: "text", text: "Browser service is unavailable; no browser action was performed." }],
    isError: true,
  };
}
