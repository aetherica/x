/**
 * Typed boundary to the shared security policy owned by the platform package
 * (`deploy/cloudflare-ts/src/source.ts` and `sources.ts`).
 *
 * The browser package reuses those URL, DNS, address and injection rules instead of maintaining a
 * second copy; the dynamic import keeps the browser runtime loadable without the platform package
 * (for example the Termux/stdio build) while still failing closed when a function is missing or has
 * the wrong shape.
 */

export type HostResolver = (host: string) => Promise<{ addresses: string[]; error: string | null }>;

export interface SharedSourcePolicy {
  checkUrl(raw: string): { url: string; overlay?: boolean } | { error: string };
  checkResolved(host: string, resolver: HostResolver): Promise<string | null>;
  parseIPv4(host: string): number[] | null;
  parseIPv6(host: string): number[] | null;
  blockedIPv4(address: number[]): string | null;
  blockedIPv6(address: number[]): string | null;
  injectionSignals(...texts: (string | null)[]): string[];
}

export interface SharedSourceClassifier {
  canonicalRef(ref: string): unknown;
  webLayer(canonical: unknown): string;
}

export const SHARED_SOURCE_MODULE = "../../deploy/cloudflare-ts/src/source.ts";
export const SHARED_SOURCES_MODULE = "../../deploy/cloudflare-ts/src/sources.ts";

const SOURCE_FUNCTIONS = [
  "checkUrl", "checkResolved", "parseIPv4", "parseIPv6", "blockedIPv4", "blockedIPv6", "injectionSignals",
] as const;
const CLASSIFIER_FUNCTIONS = ["canonicalRef", "webLayer"] as const;

function requireFunctions(module: Record<string, unknown>, names: readonly string[], label: string): void {
  for (const name of names) {
    if (typeof module[name] !== "function") {
      throw new Error(`Shared ${label} policy is missing ${name}; browser egress checks cannot run.`);
    }
  }
}

let sourcePromise: Promise<SharedSourcePolicy> | null = null;
let classifierPromise: Promise<SharedSourceClassifier> | null = null;

/** The shared URL/DNS/address rules. One load per process; a missing export is a hard failure. */
export function loadSharedSourcePolicy(): Promise<SharedSourcePolicy> {
  sourcePromise ??= import(SHARED_SOURCE_MODULE).then((module) => {
    requireFunctions(module as Record<string, unknown>, SOURCE_FUNCTIONS, "source");
    return module as unknown as SharedSourcePolicy;
  }).catch((error) => {
    sourcePromise = null;
    throw error;
  });
  return sourcePromise;
}

/** The shared discovery-layer classifier. */
export function loadSharedSourceClassifier(): Promise<SharedSourceClassifier> {
  classifierPromise ??= import(SHARED_SOURCES_MODULE).then((module) => {
    requireFunctions(module as Record<string, unknown>, CLASSIFIER_FUNCTIONS, "sources");
    return module as unknown as SharedSourceClassifier;
  }).catch((error) => {
    classifierPromise = null;
    throw error;
  });
  return classifierPromise;
}
