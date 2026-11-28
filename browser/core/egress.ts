import { lookup } from "node:dns/promises";
import type { Resolver } from "../../deploy/cloudflare-ts/src/source.ts";

export type HostResolver = (host: string) => Promise<{ addresses: string[]; error: string | null }>;
type Verdict = string | null;

const DEFAULT_TTL_MS = 15_000;
const DEFAULT_CACHE_SIZE = 512;

/** DNS lookup used by hosted browser checks. Errors are deliberately non-specific. */
export const systemResolver: HostResolver = async (host) => {
  try {
    const answers = await lookup(host, { all: true, verbatim: true });
    return { addresses: answers.map((answer) => answer.address), error: null };
  } catch {
    return { addresses: [], error: "DNS resolution failed" };
  }
};

/**
 * Bounded cache for successful, public-only DNS verdicts.
 * Failure and empty answers are never cached. Cache keys are normalized hostnames.
 */
export class ResolvedDestinationGate {
  private readonly cache = new Map<string, { verdict: Verdict; expiresAt: number }>();
  private readonly resolveHost: HostResolver;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: { resolver?: HostResolver; ttlMs?: number; maxEntries?: number } = {}) {
    this.resolveHost = options.resolver ?? systemResolver;
    this.ttlMs = Math.max(1, Math.min(options.ttlMs ?? DEFAULT_TTL_MS, 60_000));
    this.maxEntries = Math.max(1, Math.min(options.maxEntries ?? DEFAULT_CACHE_SIZE, 4096));
  }

  async check(host: string): Promise<Verdict> {
    const normalized = host.toLowerCase().replace(/\.+$/, "");
    const now = Date.now();
    const cached = this.cache.get(normalized);
    if (cached && cached.expiresAt > now) return cached.verdict;
    if (cached) this.cache.delete(normalized);

    const shared = await import("../../deploy/cloudflare-ts/src/source.ts");
    const verdict = await shared.checkResolved(normalized, this.resolveHost as Resolver);
    // Only positive public verdicts are cacheable; failures, no-answer and blocked hosts expire immediately.
    if (verdict === null) {
      while (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      this.cache.set(normalized, { verdict, expiresAt: now + this.ttlMs });
    }
    return verdict;
  }

  clear(): void {
    this.cache.clear();
  }
}

const defaultGate = new ResolvedDestinationGate();

/** Resolve and check a URL's destination after the shared URL policy has normalized it. */
export async function checkResolvedDestination(rawUrl: string, gate: ResolvedDestinationGate = defaultGate): Promise<string | null> {
  const shared = await import("../../deploy/cloudflare-ts/src/source.ts");
  const checked = shared.checkUrl(rawUrl);
  if ("error" in checked) return checked.error;
  const host = new URL(checked.url).hostname;
  return gate.check(host);
}
