import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, EngineError, GATE_VERSION, HostEngine } from "../src/engine.ts";
import { handleHttp, handleMessage, SERVER_INSTRUCTIONS, TOOLS, type EngineBackend } from "../src/mcp.ts";
import { DurableObjectRunStore } from "../src/store.ts";
import { memorySql } from "./sqlite-fake.ts";
import { localBackend } from "./backend.ts";

const call = (id: number, name: string, args: Record<string, unknown> = {}) =>
	({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("initialize negotiates a supported version and advertises tools", async () => {
	const b = localBackend();
	const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, b, null);
	assert.equal((r!.result as any).protocolVersion, "2025-06-18");
	assert.deepEqual((r!.result as any).capabilities, { tools: { listChanged: false }, resources: { listChanged: false } });
	const latest = await handleMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } }, b, null);
	assert.equal((latest!.result as any).protocolVersion, "2025-11-25");
});

test("notifications get no response; discover and unknown methods are method-not-found", async () => {
	const b = localBackend();
	assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, b, null), null);
	assert.equal(((await handleMessage({ jsonrpc: "2.0", id: 3, method: "server/discover" }, b, null))!.error as any).code, -32601);
	assert.equal(((await handleMessage({ jsonrpc: "2.0", id: 4, method: "nope" }, b, null))!.error as any).code, -32601);
	assert.equal(((await handleMessage({ id: 5, method: "ping" }, b, null))!.error as any).code, -32600);
});

test("tools/list is the user-facing surface: complete, ordered, annotated, plain titles, no account-management or internal tools", async () => {
	const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, localBackend(), null);
	const tools = (r!.result as any).tools as any[];
	assert.deepEqual(tools.map((t) => t.name), [
		"rigorx_route", "rigorx_resolve_commands", "rigorx_start_run", "rigorx_get_run", "rigorx_submit_stage",
		"rigorx_record_evidence", "rigorx_report_action", "rigorx_verify", "rigorx_deliver", "rigorx_readiness", "rigorx_recover_run", "rigorx_contract", "rigorx_reenter", "rigorx_cancel_run",
		"rigorx_list_runs", "rigorx_compute", "rigorx_check_source", "rigorx_verify_claim", "rigorx_assess_sources",
		"rigorx_memory_topic", "rigorx_memory_write", "rigorx_memory_recall", "rigorx_request_approval", "rigorx_profile",
	]);
	for (const t of tools) {
		assert.doesNotMatch(t.title, /RIGOR-X|run|stage|gate|ledger|host|evidence|memory/i, t.name); // plain words in the user-facing title
		assert.doesNotMatch(t.description, /humou?r/i, t.name);
	}
	assert.deepEqual(tools.map((t) => t.name), TOOLS.filter((t) => !t.operation?.startsWith("vector_memory_") && t.operation !== "model_infer").map((t) => t.name));
	assert.equal(tools.some((t) => t.name.startsWith("rigorx_vector_memory_")), false);
	const readOnly = new Set(["rigorx_route", "rigorx_resolve_commands", "rigorx_get_run", "rigorx_list_runs", "rigorx_verify_claim", "rigorx_assess_sources", "rigorx_memory_recall", "rigorx_vector_memory_search", "rigorx_profile", "rigorx_readiness", "rigorx_contract"]);
	const destructive = new Set(["rigorx_cancel_run"]);
	for (const t of tools) {
		assert.ok(t.title && t.description, t.name);
		// All four MCP hints must be present as explicit booleans on every tool.
		assert.equal(typeof t.annotations.readOnlyHint, "boolean", t.name);
		assert.equal(typeof t.annotations.destructiveHint, "boolean", t.name);
		assert.equal(typeof t.annotations.idempotentHint, "boolean", t.name);
		assert.equal(typeof t.annotations.openWorldHint, "boolean", t.name);
		assert.equal(t.annotations.openWorldHint, t.name === "rigorx_check_source" || t.name === "rigorx_verify_claim", t.name); // only the source checks fetch from the internet
		assert.equal(t.annotations.readOnlyHint, readOnly.has(t.name));
		assert.equal(t.annotations.destructiveHint, destructive.has(t.name));
		// Only pure read operations are safe to repeat without an idempotency key.
		assert.equal(t.annotations.idempotentHint, readOnly.has(t.name));
		assert.equal(t.inputSchema.type, "object");
	}
	assert.deepEqual(tools.find((t) => t.name === "rigorx_profile")._meta, { "openai/profile": true });
	const verify = tools.find((t) => t.name === "rigorx_verify");
	assert.ok(verify.description.includes(`gate (${GATE_VERSION})`), "tool description must track the canonical gate version");
	const requirementSchema = verify.inputSchema.properties.requirements.items;
	assert.deepEqual(requirementSchema.required, ["id", "met", "evidence_ids"]);
	assert.equal(requirementSchema.additionalProperties, false);
	assert.deepEqual(requirementSchema.properties.met.enum, [true, false, "partial"]);
	const itemSchema = requirementSchema.properties.items.items;
	assert.deepEqual(itemSchema.required, ["id", "evidence_ids"]);
	assert.equal(itemSchema.additionalProperties, false);
	assert.match(SERVER_INSTRUCTIONS, /rigorx_readiness/);
	assert.match(SERVER_INSTRUCTIONS, /independent_origins/);
});

test("the canonical MCP exposes Browser tools only when its authenticated gateway is wired", async () => {
	const calls: Array<{ owner: string; tool: string; args: Record<string, unknown> }> = [];
	const b: EngineBackend = {
		...localBackend(),
		browserCall: async (owner, tool, args) => {
			calls.push({ owner, tool, args });
			return { content: [{ type: "text", text: "page read" }], isError: false };
		},
	};
	const listed = await handleMessage({ jsonrpc: "2.0", id: 30, method: "tools/list" }, b, "google:owner");
	const browserTools = ((listed!.result as any).tools as any[]).filter((tool) => tool.name.startsWith("aetherica_browser_"));
	assert.equal(browserTools.length, 10);
	assert.equal(browserTools.some((tool) => tool.securitySchemes !== undefined), false);
	const anonymous = await handleMessage(call(31, "aetherica_browser_create_session"), b, null);
	assert.match((anonymous!.result as any).content[0].text, /^AUTH_REQUIRED/);
	const result = await handleMessage(call(32, "aetherica_browser_read", { session_id: "12345678-1234-1234-1234-123456789012" }), b, "google:owner");
	assert.equal((result!.result as any).content[0].text, "page read");
	assert.deepEqual(calls, [{ owner: "google:owner", tool: "aetherica_browser_read", args: { session_id: "12345678-1234-1234-1234-123456789012" } }]);
});

test("Browser gateway failures are sanitized before returning to the MCP caller", async () => {
	const b: EngineBackend = {
		...localBackend(),
		browserCall: async () => { throw new Error("private upstream credential must not leak"); },
	};
	const result = await handleMessage(call(33, "aetherica_browser_read", {
		session_id: "12345678-1234-1234-1234-123456789012",
	}), b, "google:owner");
	const response = (result!.result as any);
	assert.equal(response.isError, true);
	assert.equal(response.content[0].text, "Browser gateway request failed or the Browser runtime is unavailable.");
	assert.doesNotMatch(response.content[0].text, /private upstream credential/);
});

test("XR vector-memory tools dispatch through the private adapter with the authenticated owner", async () => {
	const calls: Array<{ owner: string; operation: string; args: Record<string, unknown> }> = [];
	const b: EngineBackend = {
		...localBackend(),
		vectorMemoryCall: async (owner, operation, args) => {
			calls.push({ owner, operation, args });
			return { accepted: true, operation };
		},
	};
	const listed = await handleMessage({ jsonrpc: "2.0", id: 34, method: "tools/list" }, b, "owner-x");
	const names = ((listed!.result as any).tools as any[]).filter((tool) => tool.name.startsWith("rigorx_vector_memory_")).map((tool) => tool.name);
	assert.deepEqual(names, ["rigorx_vector_memory_write", "rigorx_vector_memory_search", "rigorx_vector_memory_delete"]);
	const vectorTools = ((listed!.result as any).tools as any[]).filter((tool) => tool.name.startsWith("rigorx_vector_memory_"));
	for (const tool of vectorTools) {
		assert.equal(tool.strict, true, tool.name);
		assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
	}
	const saved = await handleMessage(call(35, "rigorx_vector_memory_write", { scope: "user", record_type: "note", content: "XR private dispatch integration test" }), b, "owner-x");
	assert.equal((saved!.result as any).structuredContent.accepted, true);
	const found = await handleMessage(call(36, "rigorx_vector_memory_search", { query: "private memory" }), b, "owner-x");
	assert.equal((found!.result as any).structuredContent.accepted, true);
	const removed = await handleMessage(call(37, "rigorx_vector_memory_delete", { record_id: "123e4567-e89b-12d3-a456-426614174000" }), b, "owner-x");
	assert.equal((removed!.result as any).structuredContent.accepted, true);
	assert.deepEqual(calls, [
		{ owner: "owner-x", operation: "vector_memory_write", args: { scope: "user", record_type: "note", content: "XR private dispatch integration test" } },
		{ owner: "owner-x", operation: "vector_memory_search", args: { query: "private memory" } },
		{ owner: "owner-x", operation: "vector_memory_delete", args: { record_id: "123e4567-e89b-12d3-a456-426614174000" } },
	]);
	const anonymous = await handleMessage(call(38, "rigorx_vector_memory_search", { query: "private memory" }), b, null);
	assert.match((anonymous!.result as any).content[0].text, /^AUTH_REQUIRED/);
	const unavailable = await handleMessage(call(39, "rigorx_vector_memory_search", { query: "private memory" }), localBackend(), "owner-x");
	assert.match((unavailable!.result as any).content[0].text, /^NOT_AVAILABLE/);
});

test("anonymous callers get stateless tools only; owners run the engine", async () => {
	const b = localBackend();
	const routed = await handleMessage(call(1, "rigorx_route", { task: "Debug this code" }), b, null);
	assert.equal((routed!.result as any).structuredContent.profile.intent, "TECHNICAL");
	const denied = await handleMessage(call(2, "rigorx_start_run", { task: "x" }), b, null);
	assert.equal((denied!.result as any).isError, true);
	assert.match((denied!.result as any).content[0].text, /^AUTH_REQUIRED/);
	const started = await handleMessage(call(3, "rigorx_start_run", { task: "Explain gravity" }), b, "owner-a");
	const runId = (started!.result as any).structuredContent.run_id;
	assert.match(runId, /^rx_[A-Za-z0-9_-]{32}$/);
	const other = await handleMessage(call(4, "rigorx_get_run", { run_id: runId }), b, "owner-b");
	assert.match((other!.result as any).content[0].text, /^RUN_NOT_FOUND/);
	const wrong = await handleMessage(call(5, "rigorx_submit_stage", { run_id: runId, stage: "CLASSIFY", outcome: "completed", summary: "x" }), b, "owner-a");
	assert.match((wrong!.result as any).content[0].text, /^STAGE_CONFLICT/);
	const missing = await handleMessage(call(6, "rigorx_get_run", {}), b, "owner-a");
	assert.match((missing!.result as any).content[0].text, /^INVALID_REQUEST/);
	const profile = await handleMessage(call(7, "rigorx_profile"), b, "owner-a");
	assert.equal((profile!.result as any).structuredContent.id.length, 32);
	const unknown = await handleMessage(call(8, "nope"), b, "owner-a");
	assert.equal((unknown!.error as any).code, -32602);
});

test("HTTP layer: POST only, 202 for notifications, version and batch checks", async () => {
	const b = localBackend();
	const post = (body: unknown, headers: Record<string, string> = {}) =>
		new Request("https://x/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
	assert.equal((await handleHttp(new Request("https://x/mcp"), b, null)).status, 405);
	assert.equal((await handleHttp(post({ jsonrpc: "2.0", method: "notifications/initialized" }), b, null)).status, 202);
	assert.equal((await handleHttp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "1999-01-01" }), b, null)).status, 400);
	// A stateless-era request without the per-request envelope is rejected (details: modern.test.ts).
	const probe = await handleHttp(post({ jsonrpc: "2.0", id: 2, method: "server/discover" }, { "MCP-Protocol-Version": "2026-07-28" }), b, null);
	assert.equal(probe.status, 400);
	assert.equal(((await probe.json()) as any).error.code, -32602);
	assert.equal((await handleHttp(post([{ jsonrpc: "2.0", id: 1, method: "ping" }]), b, null)).status, 400);
	const bad = new Request("https://x/mcp", { method: "POST", body: "{not json" });
	assert.equal((await handleHttp(bad, b, null)).status, 400);
});

test("deleting a topic is the user's job on the account page, not a tool action", async () => {
	const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rigorx_memory_topic", arguments: { action: "delete", topic_id: "tp_1", decided_by: "user" } } }, localBackend(), "google:1", "https://example.test");
	assert.equal((r!.result as any).isError, true);
	assert.match((r!.result as any).content[0].text, /^USER_ACTION_REQUIRED: .*https:\/\/example\.test\/account$/);
});

test("private hybrid model inference is advertised only when the XR adapter is configured and uses the authenticated owner", async () => {
  const calls: Array<{ owner: string; args: Record<string, unknown> }> = [];
  const b: EngineBackend = {
    ...localBackend(),
    modelInferenceCall: async (owner, args) => {
      calls.push({ owner, args });
      return { provider: "workers_ai", model: "test-model", output: "untrusted proposal", fallback_used: false };
    },
  };
  const listed = await handleMessage({ jsonrpc: "2.0", id: 340, method: "tools/list" }, b, "owner-x");
  const tool = ((listed!.result as any).tools as any[]).find((x) => x.name === "rigorx_model_execute");
  assert.ok(tool);
  assert.equal(tool.strict, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const result = await handleMessage(call(341, "rigorx_model_execute", { task: "classify this request" }), b, "owner-x");
  assert.equal((result!.result as any).structuredContent.provider, "workers_ai");
  assert.deepEqual(calls, [{ owner: "owner-x", args: { task: "classify this request" } }]);
  const unavailable = await handleMessage({ jsonrpc: "2.0", id: 342, method: "tools/list" }, localBackend(), "owner-x");
  assert.ok(!((unavailable!.result as any).tools as any[]).some((x) => x.name === "rigorx_model_execute"));
});
