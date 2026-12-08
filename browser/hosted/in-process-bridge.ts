/**
 * In-process same-plugin bridge used by the Node runtime's own `/mcp` endpoint.
 *
 * It mirrors the Cloudflare client's scope checks and challenge rewriting so the two deployments
 * expose identical browser tool behavior, without a network hop.
 */

import { BROWSER_ACCESS_SCOPE, requiredScope } from "./tool-definitions.ts";
import { browserScopeChallenge, browserUnavailableResult, rewriteBrowserScopeChallenge } from "./scope-challenge.ts";

export interface BrowserToolCaller {
  callTool(ownerId: string, scopes: readonly string[], name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface InProcessBrowserBridge {
  call(owner: string, scopes: readonly string[], name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function createInProcessBrowserBridge(caller: BrowserToolCaller, resourceMetadataUrl: string): InProcessBrowserBridge {
  return {
    async call(owner, scopes, name, args) {
      if (typeof owner !== "string" || !owner || owner.length > 256) return browserUnavailableResult();
      const scope = requiredScope(name);
      if (!scope) return { content: [{ type: "text", text: "Unknown browser tool." }], isError: true };
      if (!scopes.includes(BROWSER_ACCESS_SCOPE)) {
        return browserScopeChallenge([BROWSER_ACCESS_SCOPE], resourceMetadataUrl, BROWSER_ACCESS_SCOPE);
      }
      if (!scopes.includes(scope)) {
        return browserScopeChallenge([scope], resourceMetadataUrl, scope);
      }
      const result = await caller.callTool(owner, scopes, name, args);
      return rewriteBrowserScopeChallenge(result, resourceMetadataUrl);
    },
  };
}
