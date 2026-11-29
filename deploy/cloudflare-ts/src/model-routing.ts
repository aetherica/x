/**
 * Aetherica model-selection policy primitives.
 *
 * IMPORTANT: task labels are signals, never provider-routing rules. The catalog is populated by
 * provider discovery/adapters; this module never invents models or treats a configured name as
 * proof that a model is available.
 */

export type ModelPreference =
	| { mode: "dynamic" }
	| { mode: "pinned"; modelId: string }
	| { mode: "preferred"; displayNames: readonly string[] };

export interface ModelCapabilities {
	modalities: readonly ("text" | "image" | "audio" | "video" | "document")[];
	tools: boolean;
	structuredOutput: boolean;
	contextWindow?: number;
	maxOutputTokens?: number;
	reasoning?: boolean;
}

export interface ModelCandidate {
	id: string;
	provider: string;
	displayName?: string;
	capabilities: ModelCapabilities;
	status: "available" | "degraded" | "unavailable" | "deprecated";
	/** Provider-reported metadata timestamp; discovery freshness is checked by the caller. */
	discoveredAt: string;
	/** Normalized, measured service metrics; null means unknown, not zero. */
	latencyMs: number | null;
	costPerMillionInputTokens: number | null;
	costPerMillionOutputTokens: number | null;
	reliability: number | null; // 0..1, based on observed successful calls
}

export interface TaskProfile {
	intent: string;
	modalities: readonly ModelCapabilities["modalities"][number][];
	requiresTools?: boolean;
	requiresStructuredOutput?: boolean;
	reasoningDepth: "low" | "standard" | "high" | "critical";
	minimumContextTokens?: number;
	maxLatencyMs?: number;
	maxCostPerMillionInputTokens?: number;
	maxCostPerMillionOutputTokens?: number;
	/** Risk/policy checks are performed by Aetherica before and after model invocation. */
	sensitive: boolean;
}

export interface RoutingConstraints {
	allowedProviders?: readonly string[];
	blockedModelIds?: readonly string[];
	maxInputCost?: number;
	maxOutputCost?: number;
	preferReliability?: boolean;
}

export interface ModelSelection {
	model: ModelCandidate;
	reason: string[];
	score: number;
}

export interface AdminModelPolicy {
	/** Default for administrators. */
	adminDefault: ModelPreference;
	/** Default for ordinary users when no per-user policy exists. */
	userDefault: ModelPreference;
	/** Per-user admin-assigned default. Absence means inherit userDefault. */
	perUser: Readonly<Record<string, ModelPreference>>;
	/** Optional admin-only model catalog allow/deny controls. */
	allowedProviders?: readonly string[];
	blockedModelIds?: readonly string[];
	updatedAt: string;
	updatedBy: string;
}

export const DEFAULT_ADMIN_PREFERENCE: ModelPreference = { mode: "preferred", displayNames: ["Fable 5.2", "Claude Opus 5.5"] };
export const DEFAULT_USER_PREFERENCE: ModelPreference = { mode: "dynamic" };

/**
 * Fable 5.2 is a preferred admin default only if discovery confirms it is usable.
 * This preference list is an ordered hint, not a fabricated catalog entry.
 */
export const ADMIN_DEFAULT_DISCOVERY_PREFERENCE = ["Fable 5.2", "Claude Opus 5.5"] as const;

export function resolveAdminDefault(catalog: readonly ModelCandidate[]): ModelPreference {
	for (const displayName of ADMIN_DEFAULT_DISCOVERY_PREFERENCE) {
		const candidate = catalog.find((m) => m.displayName?.toLowerCase() === displayName.toLowerCase() && m.status === "available");
		if (candidate) return { mode: "pinned", modelId: candidate.id };
	}
	// Preserve the requested Opus preference even if it is not currently discoverable.
	// The dispatch layer must report NOT_CONFIGURED and fail closed, never silently impersonate it.
	return DEFAULT_ADMIN_PREFERENCE;
}

/** Admin policy takes precedence over a user's own preference. Dynamic remains a first-class value. */
export function effectivePreference(
	actor: { isAdmin: boolean; userId: string },
	policy: AdminModelPolicy,
	userPreference: ModelPreference | null,
): ModelPreference {
	if (actor.isAdmin) return policy.adminDefault;
	const assigned = policy.perUser[actor.userId];
	if (assigned) return assigned;
	return policy.userDefault ?? userPreference ?? { mode: "dynamic" };
}

function usable(m: ModelCandidate, task: TaskProfile, c: RoutingConstraints): boolean {
	if (m.status !== "available") return false;
	if (c.allowedProviders && !c.allowedProviders.includes(m.provider)) return false;
	if (c.blockedModelIds?.includes(m.id)) return false;
	if (task.modalities.some((x) => !m.capabilities.modalities.includes(x))) return false;
	if (task.requiresTools && !m.capabilities.tools) return false;
	if (task.requiresStructuredOutput && !m.capabilities.structuredOutput) return false;
	if (task.minimumContextTokens && (m.capabilities.contextWindow ?? 0) < task.minimumContextTokens) return false;
	if (task.maxLatencyMs && (m.latencyMs === null || m.latencyMs > task.maxLatencyMs)) return false;
	const inputLimit = task.maxCostPerMillionInputTokens ?? c.maxInputCost;
	const outputLimit = task.maxCostPerMillionOutputTokens ?? c.maxOutputCost;
	if (inputLimit !== undefined && (m.costPerMillionInputTokens === null || m.costPerMillionInputTokens > inputLimit)) return false;
	if (outputLimit !== undefined && (m.costPerMillionOutputTokens === null || m.costPerMillionOutputTokens > outputLimit)) return false;
	if (task.reasoningDepth === "critical" && m.capabilities.reasoning !== true) return false;
	return true;
}

/**
 * Rank every eligible model against the actual task profile. Intent is recorded for audit but is
 * deliberately not mapped to a provider. Weights are transparent defaults and can be tuned using
 * measured production telemetry, not vendor marketing claims.
 */
export function rankModels(
	catalog: readonly ModelCandidate[],
	task: TaskProfile,
	constraints: RoutingConstraints = {},
): ModelSelection[] {
	const eligible = catalog.filter((m) => usable(m, task, constraints));
	const scored = eligible.map((model) => {
		const reasons: string[] = ["capability-compatible", "available"];
		let score = 0;
		if (model.reliability !== null) {
			score += Math.max(0, Math.min(1, model.reliability)) * 40;
			reasons.push("measured-reliability");
		}
		if (model.latencyMs !== null) {
			score += 20 / (1 + model.latencyMs / 1000);
			reasons.push("measured-latency");
		}
		if (model.costPerMillionInputTokens !== null && model.costPerMillionOutputTokens !== null) {
			const cost = model.costPerMillionInputTokens + model.costPerMillionOutputTokens;
			score += 20 / (1 + cost);
			reasons.push("known-cost");
		}
		if (task.reasoningDepth === "high" || task.reasoningDepth === "critical") {
			if (model.capabilities.reasoning) { score += 15; reasons.push("reasoning-capability"); }
		}
		if (task.requiresTools && model.capabilities.tools) { score += 5; reasons.push("tool-capability"); }
		return { model, reason: reasons, score };
	});
	return scored.sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id));
}

/** Resolve a pinned preference only against a currently available, task-compatible catalog entry. */
export function selectModel(
	preference: ModelPreference,
	catalog: readonly ModelCandidate[],
	task: TaskProfile,
	constraints: RoutingConstraints = {},
): ModelSelection | null {
	if (preference.mode === "preferred") {
		for (const displayName of preference.displayNames) {
			const preferred = catalog.find((m) => m.displayName?.toLowerCase() === displayName.toLowerCase() && usable(m, task, constraints));
			if (preferred) return { model: preferred, reason: ["admin-default-preference", "catalog-confirmed", "capability-compatible", "available"], score: Number.POSITIVE_INFINITY };
		}
		return null;
	}
	if (preference.mode === "pinned") {
		const pinned = catalog.find((m) => m.id === preference.modelId);
		if (!pinned || !usable(pinned, task, constraints)) return null;
		return { model: pinned, reason: ["admin-or-user-pinned", "capability-compatible", "available"], score: Number.POSITIVE_INFINITY };
	}
	return rankModels(catalog, task, constraints)[0] ?? null;
}
