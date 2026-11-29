import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	ADMIN_DEFAULT_DISCOVERY_PREFERENCE,
	DEFAULT_ADMIN_PREFERENCE,
	effectivePreference,
	rankModels,
	resolveAdminDefault,
	selectModel,
	type AdminModelPolicy,
	type ModelCandidate,
} from "../src/model-routing.ts";

const model = (id: string, overrides: Partial<ModelCandidate> = {}): ModelCandidate => ({
	id, provider: id.split("/")[0] ?? "unknown",
	capabilities: { modalities: ["text"], tools: true, structuredOutput: true, contextWindow: 128000, reasoning: true },
	status: "available", discoveredAt: "2026-11-29T00:00:00.000Z",
	latencyMs: 500, costPerMillionInputTokens: 1, costPerMillionOutputTokens: 2, reliability: 0.99,
	...overrides,
});

const policy: AdminModelPolicy = {
	adminDefault: DEFAULT_ADMIN_PREFERENCE,
	userDefault: { mode: "dynamic" },
	perUser: { "user-1": { mode: "pinned", modelId: "provider/model-b" } },
	updatedAt: "2026-11-29T00:00:00.000Z", updatedBy: "owner",
};

const task = {
	intent: "unknown-but-valid",
	modalities: ["text"] as const,
	reasoningDepth: "standard" as const,
	sensitive: false,
};

describe("model routing policy", () => {
	it("does not map task intent to a fixed provider", () => {
		const a = model("provider/a", { reliability: 0.99 });
		const b = model("other/b", { reliability: 0.7, latencyMs: 100 });
		const ranked = rankModels([a, b], task);
		assert.equal(ranked[0]?.model.id, "provider/a");
		assert.ok(ranked.every((x) => x.reason.includes("capability-compatible")));
	});

	it("excludes unavailable and modality-incompatible models", () => {
		const unavailable = model("p/off", { status: "unavailable" });
		const textOnly = model("p/text");
		const ranked = rankModels([unavailable, textOnly], { ...task, modalities: ["video"] });
		assert.deepEqual(ranked, []);
	});

	it("requires discovery to confirm Fable before preferring it for admins", () => {
		const opus = model("opaque-provider-model-1", { displayName: ADMIN_DEFAULT_DISCOVERY_PREFERENCE[1] });
		assert.deepEqual(resolveAdminDefault([opus]), { mode: "pinned", modelId: opus.id });
		const fable = model("opaque-provider-model-2", { displayName: ADMIN_DEFAULT_DISCOVERY_PREFERENCE[0] });
		assert.deepEqual(resolveAdminDefault([opus, fable]), { mode: "pinned", modelId: fable.id });
		assert.deepEqual(resolveAdminDefault([]), DEFAULT_ADMIN_PREFERENCE);
	});

	it("applies per-user admin assignment and preserves dynamic mode", () => {
		assert.deepEqual(effectivePreference({ isAdmin: false, userId: "user-1" }, policy, null), policy.perUser["user-1"]);
		assert.deepEqual(effectivePreference({ isAdmin: false, userId: "user-2" }, policy, { mode: "pinned", modelId: "local/user" }), { mode: "dynamic" });
		assert.deepEqual(effectivePreference({ isAdmin: true, userId: "admin" }, policy, null), policy.adminDefault);
	});

	it("does not silently substitute a different model when a pinned model is unavailable", () => {
		const selected = selectModel({ mode: "pinned", modelId: "p/missing" }, [model("p/other")], task);
		assert.equal(selected, null);
	});

	it("enforces explicit cost and latency ceilings", () => {
		const expensive = model("p/expensive", { costPerMillionInputTokens: 99, latencyMs: 9000 });
		assert.deepEqual(rankModels([expensive], { ...task, maxLatencyMs: 1000, maxCostPerMillionInputTokens: 10 }), []);
	});
});
