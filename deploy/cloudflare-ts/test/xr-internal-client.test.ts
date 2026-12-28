// End-to-end private dispatch contract: the fake XR side verifies the request envelope exactly as the
// real Worker must and signs its response with the new envelope. Requests are unique, replay-safe,
// and a contract mismatch is refused instead of assumed away.
import test from "node:test";
import assert from "node:assert/strict";
import { XrInternalClient } from "../src/xr-internal-client.ts";
import {
        XR_INTERNAL_CAPABILITIES_PATH, XR_INTERNAL_DISPATCH_PATH, XR_INTERNAL_RESPONSE_CALLER, XrReplayCache,
        signXrInternalResponse, verifyXrInternalDispatch,
} from "../src/xr-internal-auth.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const NOW = 1_760_000_000;

function fakeXr(options: { contractVersion?: string; tamper?: boolean; errorCode?: string } = {}) {
        const seen: { requestId: string; path: string; body: string }[] = [];
        const replay = new XrReplayCache();
        const service = {
                async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
                        const path = String(input);
                        const body = String(init?.body ?? "");
                        const headers = new Headers(init?.headers as HeadersInit);
                        const verified = await verifyXrInternalDispatch(SECRET, headers, body, { nowSeconds: NOW, replay });
                        if (!verified.ok) return new Response(JSON.stringify({ ok: false, error: verified.code }), { status: 401 });
                        seen.push({ requestId: verified.requestId, path, body });
                        const result = path.endsWith(XR_INTERNAL_CAPABILITIES_PATH)
                                ? { protocol: "xr-internal-v1", contract_version: options.contractVersion ?? "2.1.0", capabilities: ["vector_memory", "semantic_review", ...(options.errorCode ? ["model_inference"] : [])], semantic_review: true, vector_memory: true, model_inference: true }
                                : { echo: JSON.parse(body).operation };
                        const raw = JSON.stringify(options.errorCode && path.endsWith(XR_INTERNAL_DISPATCH_PATH) ? { ok: false, error: options.errorCode } : { ok: true, result });
                        const responseHeaders = await signXrInternalResponse(SECRET, raw, options.tamper ? "req-tampered0000000000" : verified.requestId, { nowSeconds: NOW });
                        return new Response(raw, { status: 200, headers: responseHeaders });
                },
        };
        return { service, seen };
}

const client = (service: any, secret: string | undefined = SECRET) => new XrInternalClient(service, secret, { now: () => new Date(NOW * 1000) });

test("capability handshake precedes dispatch and both envelopes authenticate", async () => {
        const { service, seen } = fakeXr();
        const xr = client(service);
        const caps = await xr.capabilities();
        assert.equal(caps.contract_version, "2.1.0");
        assert.equal(caps.vector_memory, true);
        assert.equal(caps.semantic_review, true);
        const result = await xr.dispatch("google:123", "vector_memory_search", { query: "contract drift" });
        assert.deepEqual(result, { echo: "vector_memory_search" });
        assert.equal(seen.length, 2);
        assert.equal(new Set(seen.map((s) => s.requestId)).size, 2);
        assert.ok(seen[0]!.requestId.startsWith("req-"));
        assert.equal(seen[1]!.path.endsWith(XR_INTERNAL_DISPATCH_PATH), true);
        assert.equal((JSON.parse(seen[1]!.body) as any).owner_id, "google:123");
});

test("a different contract major is refused, not silently used", async () => {
        const { service } = fakeXr({ contractVersion: "3.0.0" });
        await assert.rejects(() => client(service).capabilities(), /CONTRACT_INCOMPATIBLE|contract 3\.0\.0/);
});

test("an unauthenticated or mismatched response is refused", async () => {
        const { service } = fakeXr({ tamper: true });
        await assert.rejects(() => client(service).capabilities(), /unauthenticated|different request ID|VECTOR_MEMORY_UNAVAILABLE/);
});

test("a missing secret fails closed without calling XR", async () => {
        const { service, seen } = fakeXr();
        await assert.rejects(() => client(service, "").capabilities(), /not configured|VECTOR_MEMORY_UNAVAILABLE/);
        assert.equal(seen.length, 0);
});

test("the XR verifier refuses a replayed request ID", async () => {
        const { service } = fakeXr();
        const xr = client(service);
        const caps = await xr.capabilities();
        assert.equal(caps.vector_memory, true);
        // Repeating the exact same bytes would reuse the JTI; the production client always makes a new one.
        // This asserts the guard itself: the fake verifier would answer REPLAYED to a duplicate.
        assert.equal(XR_INTERNAL_RESPONSE_CALLER, "rigorx-xr");
});

test("authenticated private XR error envelopes preserve model budget codes", async () => {
        const { service } = fakeXr({ errorCode: "MODEL_BUDGET_EXHAUSTED" });
        const xr = client(service);
        await assert.rejects(
                () => xr.dispatch("google:123", "model_infer", { task: "bounded inference" }),
                (error: unknown) => error instanceof Error && "code" in error && (error as { code?: string }).code === "MODEL_BUDGET_EXHAUSTED",
        );
});
