// Private X -> XR client (2026-12-24). Every call is an authenticated xr-internal-v1 envelope with a
// unique request ID and a body hash. The first call is a capability handshake: X learns what XR can
// actually do (and on which contract) before advertising or using it, instead of assuming parity.
import { EngineError } from "./text.ts";
import { CONTRACT_VERSION } from "./contracts.generated.ts";
import {
        XR_INTERNAL_CAPABILITIES_PATH, XR_INTERNAL_DISPATCH_PATH, XR_INTERNAL_PROTOCOL, XR_INTERNAL_RESPONSE_CALLER,
        isXrInternalDispatchSecretConfigured, newXrRequestId, signXrInternalDispatch, verifyXrInternalDispatch,
} from "./xr-internal-auth.ts";
import type { JsonObject } from "./text.ts";

export interface XrService {
        fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface XrCapabilities {
        protocol: string;
        contract_version: string;
        capabilities: string[];
        semantic_review: boolean;
        vector_memory: boolean;
        model_inference: boolean;
}

export interface XrClientOptions {
        now?: () => Date;
        fetcher?: typeof fetch;
}

const TIMEOUT_MS = 8_000;

export class XrInternalClient {
        private readonly service: XrService;
        private readonly secret: string | undefined;
        private readonly now: () => Date;
        constructor(service: XrService, secret: string | undefined, options: XrClientOptions = {}) {
                this.service = service;
                this.secret = secret;
                this.now = options.now ?? (() => new Date());
        }

        private assertConfigured(): string {
                if (!isXrInternalDispatchSecretConfigured(this.secret)) throw new EngineError("Private XR runtime is not configured", "VECTOR_MEMORY_UNAVAILABLE");
                return this.secret;
        }

        private async post(path: string, payload: JsonObject, timeoutMs = TIMEOUT_MS): Promise<JsonObject> {
                const secret = this.assertConfigured();
                const body = JSON.stringify(payload);
                const requestId = newXrRequestId();
                const authHeaders = await signXrInternalDispatch(secret, body, { requestId, nowSeconds: Math.floor(this.now().getTime() / 1000) });
                let response: Response;
                try {
                        response = await this.service.fetch(`https://xr-internal${path}`, {
                                method: "POST",
                                headers: { "content-type": "application/json", ...authHeaders },
                                body,
                                signal: AbortSignal.timeout(timeoutMs),
                        });
                } catch {
                        throw new EngineError("Private XR runtime is unavailable", "VECTOR_MEMORY_UNAVAILABLE");
                }
                const raw = await response.text();
                // The response is authenticated too: same protocol, the XR caller identity, the echoed
                // request ID and a signature over its own body hash.
                const verified = await verifyXrInternalDispatch(secret, response.headers, raw, {
                        expectedCaller: XR_INTERNAL_RESPONSE_CALLER, nowSeconds: Math.floor(this.now().getTime() / 1000),
                });
                if (!verified.ok) throw new EngineError(`Private XR runtime returned an unauthenticated response (${verified.code})`, "VECTOR_MEMORY_UNAVAILABLE");
                if (verified.requestId !== requestId) throw new EngineError("Private XR runtime answered a different request ID", "VECTOR_MEMORY_UNAVAILABLE");
                let parsed: unknown;
                try { parsed = JSON.parse(raw); } catch { throw new EngineError("Private XR runtime returned invalid JSON", "VECTOR_MEMORY_UNAVAILABLE"); }
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new EngineError("Private XR runtime returned an invalid response", "VECTOR_MEMORY_UNAVAILABLE");
                const envelope = parsed as { ok?: unknown; result?: unknown; error?: unknown };
                if (envelope.ok !== true) {
                        const code = typeof envelope.error === "string" ? envelope.error : "VECTOR_MEMORY_UNAVAILABLE";
                        throw new EngineError("Private XR runtime request failed", code);
                }
                if (!response.ok || !envelope.result || typeof envelope.result !== "object" || Array.isArray(envelope.result)) {
                        throw new EngineError("Private XR runtime returned an invalid response", "VECTOR_MEMORY_UNAVAILABLE");
                }
                return envelope.result as JsonObject;
        }

        /** Handshake: what XR supports, on which contract. A different contract major is refused. */
        async capabilities(): Promise<XrCapabilities> {
                const result = await this.post(XR_INTERNAL_CAPABILITIES_PATH, {
                        document: "capabilities", protocol: XR_INTERNAL_PROTOCOL, contract_version: CONTRACT_VERSION,
                });
                const capabilities = Array.isArray(result.capabilities) ? result.capabilities.filter((x): x is string => typeof x === "string") : null;
                if (!capabilities) throw new EngineError("Private XR capability document is malformed", "VECTOR_MEMORY_UNAVAILABLE");
                const version = typeof result.contract_version === "string" ? result.contract_version : "";
                const major = (v: string) => /^([0-9]+)\./.exec(v)?.[1] ?? null;
                if (major(version) !== major(CONTRACT_VERSION)) {
                        throw new EngineError(`XR speaks contract ${version || "unknown"}, this Worker speaks ${CONTRACT_VERSION}`, "CONTRACT_INCOMPATIBLE");
                }
                return {
                        protocol: typeof result.protocol === "string" ? result.protocol : XR_INTERNAL_PROTOCOL,
                        contract_version: version,
                        capabilities,
                        semantic_review: result.semantic_review === true,
                        vector_memory: result.vector_memory === true || capabilities.includes("vector_memory"),
                        model_inference: result.model_inference === true || capabilities.includes("model_inference"),
                };
        }

        async dispatch(ownerId: string, operation: string, args: JsonObject): Promise<JsonObject> {
                try {
                        return await this.post(XR_INTERNAL_DISPATCH_PATH, { owner_id: ownerId, operation, args }, operation === "model_infer" ? 90_000 : TIMEOUT_MS);
                } catch (error) {
                        if (operation === "model_infer" && error instanceof EngineError && error.code === "VECTOR_MEMORY_UNAVAILABLE") {
                                throw new EngineError("Private XR model inference is unavailable", "MODEL_INFERENCE_UNAVAILABLE");
                        }
                        throw error;
                }
        }
}
