// rigorx_verify_claim: check one claim against one source, now, for people who are not running a
// structured task (no run needed). The gate is narrow on purpose:
//   VERIFIED     the source was fetched now (same URL, redirect and private-address checks as
//                rigorx_check_source) and its text contains the quoted passage;
//   NOT_VERIFIED anything else: fetch failed or was refused, the passage is not in the page, the
//                content cannot be read as text, or the passage sits next to text that addresses an AI.
// VERIFIED does not mean the passage supports the claim: the card shows claim and passage side by
// side so the reader judges that, and says so. The passage comes from the assistant; a made-up quote
// or URL fails here, which is the point. The page text is untrusted and returned only as a bounded
// excerpt around the match.

import { checkSource, cleanText, injectionSignals, sharedRegistry, type CheckOptions, type SourceCheck } from "./source.ts";
import { ResourceExhaustedError, Deadline } from "./resilience.ts";
import { EngineError, invalid, type JsonObject } from "./text.ts";

export const CLAIM_LIMITS = { claimMin: 8, claimMax: 1000, quoteMin: 12, quoteMax: 600, quoteMinWords: 3, contextChars: 220 } as const;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };

function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] === "#") {
			const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
		}
		return ENTITIES[e.toLowerCase()] ?? m;
	});
}

/** Visible text of an HTML document: scripts, styles, templates and comments removed, block tags become breaks. */
export function htmlText(html: string): string {
	const stripped = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<(br|p|div|li|h[1-6]|tr|td|th|section|article|blockquote|pre)\b[^>]*>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	return decodeEntities(stripped).replace(/[ \t\f\v ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

function normChar(ch: string): string {
	if (/\s/.test(ch)) return " ";
	return ch.normalize("NFKC").toLowerCase()
		.replace(/[\u2018\u2019\u201a\u201b\u2032\u0060\u00b4]/g, "'")
		.replace(/[\u201c\u201d\u201e\u201f\u2033\u00ab\u00bb]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, "")
		.replace(/\s/g, " ");
}

/**
 * Comparison form, with the original index of every output character. One pass, used for page and
 * passage alike: compatibility-normalized and case-folded per character, one kind of quote, dash and
 * space, runs of space collapsed, no space before closing or after opening punctuation, trimmed.
 */
export function normalizeWithMap(original: string): { text: string; map: number[] } {
	let text = "";
	const map: number[] = [];
	let pending = -1; // index of a space not yet written
	for (let i = 0; i < original.length;) {
		const ch = String.fromCodePoint(original.codePointAt(i)!);
		for (const c of normChar(ch)) {
			if (c === " ") {
				if (text && pending < 0 && !/[(\[]$/.test(text)) pending = i;
				continue;
			}
			if (pending >= 0) {
				if (!/[,.;:!?)\]]/.test(c)) { text += " "; map.push(pending); }
				pending = -1;
			}
			text += c;
			map.push(i);
		}
		i += ch.length;
	}
	return { text, map };
}

export const normalize = (s: string): string => normalizeWithMap(s).text;

/** Finds the passage in the page text; returns the original-text span of the first match. */
export function findPassage(page: string, passage: string): { start: number; end: number } | null {
	const q = normalize(passage);
	if (!q) return null;
	const { text, map } = normalizeWithMap(page);
	const at = text.indexOf(q);
	if (at < 0) return null;
	const lastIndex = map[at + q.length - 1]!;
	const lastChar = String.fromCodePoint(page.codePointAt(lastIndex)!);
	return { start: map[at]!, end: lastIndex + lastChar.length };
}

/** How much of the passage occurs in the page as a run of whole words (0..1): reported for a near miss. */
export function bestRunRatio(page: string, passage: string): number {
	const words = normalize(passage).split(" ").filter(Boolean);
	if (!words.length) return 0;
	const t = " " + normalize(page) + " ";
	let best = 0;
	for (let i = 0; i < words.length && words.length - i > best; i++) {
		let lo = best + 1, hi = words.length - i, found = best;
		while (lo <= hi) { // longest run starting at word i (monotone: a longer run contains the shorter one)
			const mid = (lo + hi) >> 1;
			if (t.includes(" " + words.slice(i, i + mid).join(" ") + " ")) { found = mid; lo = mid + 1; } else hi = mid - 1;
		}
		best = Math.max(best, found);
	}
	return Math.round((best / words.length) * 100) / 100;
}

/** RFC 3986 encoding plus the characters text fragments reserve (- , &). */
const fragmentPart = (s: string) => encodeURIComponent(s).replace(/-/g, "%2D").replace(/,/g, "%2C");

/**
 * A link that opens the page with the passage highlighted (URL text fragment, WICG Scroll-to-Text):
 * short passages whole, longer ones as textStart,textEnd. Browsers without support just open the page.
 */
export function highlightUrl(url: string, passage: string): string {
	const base = url.split("#")[0]!;
	const words = passage.replace(/\s+/g, " ").trim().split(" ");
	const directive = words.length <= 10 ? fragmentPart(words.join(" ")) : `${fragmentPart(words.slice(0, 5).join(" "))},${fragmentPart(words.slice(-5).join(" "))}`;
	return `${base}#:~:text=${directive}`;
}

export interface ClaimArgs { claim: string; url: string; quote: string }

export function parseClaimArgs(args: JsonObject): ClaimArgs {
	const claim = typeof args.claim === "string" ? args.claim.trim() : "";
	const url = typeof args.url === "string" ? args.url.trim() : "";
	const quote = typeof args.quote === "string" ? args.quote.replace(/\s+/g, " ").trim() : "";
	const L = CLAIM_LIMITS;
	if (claim.length < L.claimMin || claim.length > L.claimMax) throw invalid(`claim must be ${L.claimMin}-${L.claimMax} characters: the statement you want checked, in plain words`);
	if (!url) throw invalid("url is required: the page (http or https) that you say contains the passage");
	if (quote.length < L.quoteMin || quote.length > L.quoteMax || quote.split(" ").length < L.quoteMinWords) {
		throw invalid(`quote must be ${L.quoteMin}-${L.quoteMax} characters and at least ${L.quoteMinWords} words, copied exactly from the page: a word-for-word passage is what makes the check possible`);
	}
	return { claim, url, quote };
}

const TEXT_TYPES = /\b(text\/html|application\/xhtml\+xml|text\/plain)\b/i;

/** Pure decision from a finished source check: shared by the tool and the tests. */
export function decide(a: ClaimArgs, c: SourceCheck): JsonObject {
	const source: JsonObject = {
		url: a.url, final_url: c.final_url, redirects: c.redirects, status: c.status, content_type: c.content_type,
		title: c.metadata?.title ?? null, site_name: c.metadata?.site_name ?? null, author: c.metadata?.author ?? null,
		published: c.metadata?.published ?? null, sha256: c.sha256, bytes: c.bytes, truncated: c.truncated, checked_at: c.checked_at,
	};
	const base: JsonObject = { claim: a.claim, quote: a.quote, source };
	const not = (reason: string, code: string, extra: JsonObject = {}): JsonObject => ({
		verdict: "NOT_VERIFIED", code, reason, ...base, ...extra,
		meaning: "Not verified: this check could not confirm that the source contains the passage. Do not present the claim as verified.",
	});
	if (!c.ok) {
		// The URL was refused by policy (private address, port, scheme, credentials, Tor...) rather than failing to answer.
		const refused = c.status === null && !/^fetch failed|^reading the body/.test(c.error ?? "") || /refused/.test(c.error ?? "");
		return not(c.error ?? "the source could not be retrieved", refused ? "SOURCE_REFUSED" : "SOURCE_UNREACHABLE");
	}
	if (!c.body || !TEXT_TYPES.test(c.content_type ?? "")) {
		return not(`the source is ${c.content_type ?? "of unknown type"}; only HTML and plain-text pages are read for passages`, "UNSUPPORTED_CONTENT");
	}
	const raw = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(c.body);
	const page = /html|xhtml/i.test(c.content_type ?? "") ? htmlText(raw) : raw;
	const span = findPassage(page, a.quote);
	if (!span) {
		const near = bestRunRatio(page, a.quote);
		return not(
			c.truncated ? `the passage is not in the first ${Math.round(c.bytes / 1024)} KiB of the page (the rest was not downloaded)` : "the passage is not in the page",
			"QUOTE_NOT_FOUND",
			{ closest_match_ratio: near, hint: near >= 0.6 ? "Part of the passage is on the page but not all of it word for word: copy the exact sentence from the page and check again." : "The page does not contain this passage: the claim may come from somewhere else, or not exist." },
		);
	}
	const C = CLAIM_LIMITS.contextChars;
	const before = cleanText(page.slice(Math.max(0, span.start - C), span.start).replace(/\s+/g, " "), C + 10);
	const match = cleanText(page.slice(span.start, span.end).replace(/\s+/g, " "), CLAIM_LIMITS.quoteMax + 50);
	const after = cleanText(page.slice(span.end, span.end + C).replace(/\s+/g, " "), C + 10);
	const signals = injectionSignals(before, match, after);
	const context: JsonObject = { before, match, after };
	if (signals.length) {
		return not("the passage sits next to text that addresses an AI assistant; the page may be trying to steer the answer", "INJECTION_NEAR_PASSAGE", { context, injection_signals: signals });
	}
	return {
		verdict: "VERIFIED", code: "QUOTE_FOUND", ...base, context, injection_signals: [],
		open_url: highlightUrl(c.final_url ?? a.url, match),
		meaning: "Verified: this source, fetched just now, contains this passage word for word. Whether the passage supports the claim is for the reader to judge: show both.",
	};
}

/**
 * The tool: reserve one outbound fetch in the owner's daily budget BEFORE fetching (same budget as
 * rigorx_check_source), fetch under the shared bulkhead and deadline, decide. Nothing is stored.
 */
export async function runVerifyClaim(run: (operation: string, args: JsonObject) => Promise<JsonObject>, args: JsonObject, fetcher: typeof fetch = fetch, opts: CheckOptions = {}): Promise<JsonObject> {
	const a = parseClaimArgs(args);
	await run("reserve_fetch", {});
	const reg = opts.registry ?? sharedRegistry();
	const deadline = opts.deadline ?? new Deadline(reg.policy.sourceDeadlineMs);
	try {
		const check = await reg.limiter.run(() => checkSource(a.url, fetcher, undefined, { ...opts, registry: reg, deadline, keepBody: true }));
		return decide(a, check);
	} catch (e) {
		if (e instanceof ResourceExhaustedError) throw new EngineError(e.message, "RESOURCE_EXHAUSTED");
		throw e;
	}
}
