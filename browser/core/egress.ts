import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { loadSharedSourcePolicy, type HostResolver, type SharedSourcePolicy } from "./shared-policy.ts";

export type { HostResolver };

type Verdict = string | null;

const DEFAULT_TTL_MS = 15_000;
const DEFAULT_CACHE_SIZE = 512;

/** DNS lookup used by hosted browser checks. Errors are deliberately non-specific. */
export const systemResolver: HostResolver = async (host) => {
  try {
    const answers = await dnsLookup(host, { all: true, verbatim: true });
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

    const shared = await loadSharedSourcePolicy();
    const verdict = await shared.checkResolved(normalized, this.resolveHost);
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
  const shared = await loadSharedSourcePolicy();
  const checked = shared.checkUrl(rawUrl);
  if ("error" in checked) return checked.error;
  const host = new URL(checked.url).hostname;
  return gate.check(host);
}

// ---------------------------------------------------------------- connection-time pinning

/** Why an address may not be connected to, or null when it is public. */
export function blockedAddress(shared: SharedSourcePolicy, address: string): string | null {
  const v4 = shared.parseIPv4(address);
  if (v4) return shared.blockedIPv4(v4);
  const v6 = shared.parseIPv6(address);
  if (v6) return shared.blockedIPv6(v6);
  return "not an IP address";
}

/**
 * A `net` lookup that only yields the addresses verified for this connection.
 * Node resolves the name once (in createPinnedFetch), the addresses are checked, and the
 * connection is made to exactly those addresses: a name cannot resolve to a public address when
 * checked and to a private one when connected (DNS rebinding).
 */
export function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    const first = addresses[0]!;
    if (options?.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  }) as unknown as LookupFunction;
}

/**
 * fetch() for browser-owned Node requests (robots.txt and the download/fetch tool) with the
 * public-destination check made at connection time. Supports GET/HEAD/POST with string or byte
 * bodies, redirect: "manual" (the browser engine checks and follows each hop), an AbortSignal and
 * an uncompressed body.
 */
export function createPinnedFetch(resolve: HostResolver = systemResolver): typeof fetch {
  const pinned = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const shared = await loadSharedSourcePolicy();
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`unsupported protocol ${url.protocol}`);
    if ((init.redirect ?? "follow") !== "manual") throw new TypeError('pinned fetch only supports redirect: "manual"');
    if (init.body !== undefined && init.body !== null && typeof init.body !== "string" && !(init.body instanceof Uint8Array)) {
      throw new TypeError("pinned fetch supports only string or byte bodies");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addresses: LookupAddress[];
    if (isIP(host)) {
      const why = blockedAddress(shared, host);
      if (why) throw new Error(`refused to connect: non-public address (${why})`);
      addresses = [{ address: host, family: isIP(host) }];
    } else {
      const answer = await resolve(host);
      if (answer.error || !answer.addresses.length) throw new Error("destination could not be verified");
      for (const address of answer.addresses) {
        const why = blockedAddress(shared, address);
        if (why) throw new Error(`refused to connect: host resolves to a non-public address (${why})`);
      }
      addresses = answer.addresses.map((address) => ({ address, family: isIP(address) }));
    }

    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    const body = init.body as string | Uint8Array | undefined;
    const signal = init.signal ?? undefined;
    if (signal?.aborted) throw signal.reason;

    return new Promise<Response>((resolveResponse, reject) => {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(url, {
        method: init.method ?? "GET",
        headers: Object.fromEntries(headers),
        lookup: pinnedLookup(addresses),
        ...(signal ? { signal } : {}),
      }, (res: IncomingMessage) => {
        const out = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        const status = res.statusCode ?? 502;
        const noBody = init.method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
        if (noBody) res.resume();
        resolveResponse(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream), {
          status,
          statusText: res.statusMessage ?? "",
          headers: out,
        }));
      });
      req.on("error", (error) => reject(signal?.aborted ? signal.reason : error));
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    });
  };
  return pinned as typeof fetch;
}
