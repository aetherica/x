import { BROWSER_TOOLS, requiredScope } from "./tool-definitions.ts";
import { BROWSER_GATEWAY_AUDIENCE, signBrowserGatewayAssertion } from "./gateway-auth.ts";

const GATEWAY_URL = BROWSER_GATEWAY_AUDIENCE;

export async function callBrowserGateway(
  secret: string, ownerId: string, tool: string, args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!BROWSER_TOOLS.some((candidate) => candidate.name === tool) || !requiredScope(tool)) {
    throw new Error("Unknown Browser tool.");
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
  const assertion = await signBrowserGatewayAssertion(secret, ownerId, tool, body);
  let response: Response;
  try {
    response = await fetch(GATEWAY_URL, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: "Bearer " + assertion,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
      signal: AbortSignal.timeout(55_000),
    });
  } catch {
    throw new Error("Browser gateway is unreachable or timed out.");
  }
  if (response.status >= 300 && response.status < 400) throw new Error("Browser gateway redirects are refused.");
  if (!response.ok) throw new Error("Browser gateway rejected the request or is unavailable.");
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new Error("Browser gateway returned an invalid response."); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Browser gateway returned an invalid response.");
  const envelope = payload as Record<string, unknown>;
  if (envelope.error) throw new Error("Browser gateway returned a protocol error.");
  if (!envelope.result || typeof envelope.result !== "object" || Array.isArray(envelope.result)) {
    throw new Error("Browser gateway omitted the tool result.");
  }
  return envelope.result as Record<string, unknown>;
}
