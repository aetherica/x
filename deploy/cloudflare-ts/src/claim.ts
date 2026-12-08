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

import { checkSource, checkUrl, cleanText, injectionSignals, sharedRegistry, type CheckOptions, type SourceCheck } from "./source.ts";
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

/** Elements with no closing tag: hidden or not, there is no content to take out. */
const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** An opening tag's attributes say the element is hidden from readers. */
function hiddenAttributes(attrs: string): boolean {
	if (/(?:^|\s)hidden(?=[\s>/=]|$)/i.test(attrs)) return true;
	if (/(?:^|\s)aria-hidden\s*=\s*["']?true["']?/i.test(attrs)) return true;
	const style = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
	const value = style ? style[1] ?? style[2] ?? style[3] ?? "" : "";
	return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(value);
}

/**
 * Splits markup into what a reader sees and what is in the page but hidden from them (the `hidden`
 * attribute, aria-hidden="true", inline display:none or visibility:hidden). A passage found only in
 * the hidden half is reported as hidden rather than as confirmed: a reader who opens the page cannot
 * see it, and a browser's text-fragment link cannot scroll to it either.
 *
 * Only inline markup is judged, because a Worker has no CSS engine: a class whose stylesheet hides it
 * still reads as visible, and content a script reveals later reads as hidden. Nesting is followed, so
 * a hidden element takes its children with it.
 */
export function splitHiddenMarkup(html: string): { visible: string; hidden: string } {
	let visible = "";
	let hidden = "";
	let i = 0;
	const opening = /<([a-z][a-z0-9]*)\b([^>]*)>/gi;
	for (;;) {
		opening.lastIndex = i;
		const m = opening.exec(html);
		if (!m) { visible += html.slice(i); return { visible, hidden }; }
		const name = m[1]!.toLowerCase();
		const attrs = m[2]!;
		const after = m.index + m[0].length;
		if (!hiddenAttributes(attrs)) { visible += html.slice(i, after); i = after; continue; }
		visible += html.slice(i, m.index) + " ";
		i = after;
		if (VOID_ELEMENTS.has(name) || /\/\s*$/.test(attrs)) continue;
		// The element's own closing tag, counting nested elements of the same name.
		const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi"); // name is [a-z][a-z0-9]*: no metacharacters
		tag.lastIndex = i;
		let depth = 1;
		for (;;) {
			const t = tag.exec(html);
			if (!t) { hidden += html.slice(i) + " "; i = html.length; break; }
			if (t[1]) {
				if (--depth === 0) { hidden += html.slice(i, t.index) + " "; i = t.index + t[0].length; break; }
			} else if (!/\/\s*>$/.test(t[0])) depth++;
		}
	}
}

/** Visible text of an HTML document: hidden elements, scripts, styles and comments removed. */
export function htmlText(html: string): string {
	return markupText(splitHiddenMarkup(html).visible);
}

/** Text of the document's hidden elements only (see splitHiddenMarkup). */
export function hiddenHtmlText(html: string): string {
	return markupText(splitHiddenMarkup(html).hidden);
}

/** Text of an HTML fragment: scripts, styles, templates and comments removed, block tags become breaks. */
function markupText(html: string): string {
	const stripped = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<(br|p|div|li|h[1-6]|tr|td|th|section|article|blockquote|pre)\b[^>]*>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	return decodeEntities(stripped).replace(/[ \t\f\v ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

const CLOSING_PUNCTUATION = ",.;:!?)]";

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
 * normChar for every ASCII code point, precomputed: these are what pages are mostly made of, and the
 * table keeps the hot loop to a lookup instead of an NFKC normalization and five regex replacements
 * per character. ASCII is NFKC-stable, so only case and the backtick differ from the character itself.
 */
const ASCII_NORMALIZED: readonly string[] = Array.from({ length: 128 }, (_, c) => normChar(String.fromCharCode(c)));

/**
 * Comparison form, with the original index of every output character. One pass, used for page and
 * passage alike: compatibility-normalized and case-folded per character, one kind of quote, dash and
 * space, runs of space collapsed, no space before closing or after opening punctuation, trimmed.
 */
export function normalizeWithMap(original: string): { text: string; map: number[] } {
	const out: string[] = [];
	const map: number[] = [];
	let pending = -1; // index of a space not yet written
	let last = ""; // the character last written: tested instead of the whole text built so far, which
	// made this loop quadratic (a 1 MiB page took about 37 s of CPU, over the Worker's limit).
	for (let i = 0; i < original.length;) {
		const code = original.charCodeAt(i);
		let normalized: string;
		let width: number;
		if (code < 128) { normalized = ASCII_NORMALIZED[code]!; width = 1; } // the common case, table lookup only
		else { const ch = String.fromCodePoint(original.codePointAt(i)!); normalized = normChar(ch); width = ch.length; }
		for (const c of normalized) {
			if (c === " ") {
				if (last && pending < 0 && last !== "(" && last !== "[") pending = i;
				continue;
			}
			if (pending >= 0) {
				if (!CLOSING_PUNCTUATION.includes(c)) { out.push(" "); map.push(pending); last = " "; }
				pending = -1;
			}
			out.push(c);
			map.push(i);
			last = c;
		}
		i += width;
	}
	return { text: out.join(""), map };
}

export const normalize = (s: string): string => normalizeWithMap(s).text;

/** Finds the passage in the page text; returns the original-text span of the first match. */
export function findPassage(page: string, passage: string, normalized?: { text: string; map: number[] }): { start: number; end: number } | null {
	const q = normalize(passage);
	if (!q) return null;
	const { text, map } = normalized ?? normalizeWithMap(page);
	const at = text.indexOf(q);
	if (at < 0) return null;
	const lastIndex = map[at + q.length - 1]!;
	const lastChar = String.fromCodePoint(page.codePointAt(lastIndex)!);
	return { start: map[at]!, end: lastIndex + lastChar.length };
}

/**
 * How much of the passage occurs in the page as a run of whole words (0..1): reported for a near miss.
 *
 * The longest run of consecutive passage words that appears in the page, as the longest common
 * substring of the two word sequences, one rolling row of lengths. Words are interned to integers, so
 * the inner loop compares numbers and never searches the page text; a page word absent from the
 * passage zeroes the row at once, which is the common case. Cost is bounded by page words times
 * passage words of integer work. The earlier version ran a binary search of String.includes over the
 * whole page per passage word, which took about 35 s of CPU on a 1 MiB page and lost the request to
 * the Worker's CPU limit exactly when a near miss made the hint worth having.
 */
export function bestRunRatio(page: string, passage: string, normalizedPage?: string): number {
	const words = normalize(passage).split(" ").filter(Boolean);
	if (!words.length) return 0;
	const pageWords = (normalizedPage ?? normalize(page)).split(" ").filter(Boolean);
	if (!pageWords.length) return 0;
	const ids = new Map<string, number>();
	const quote = new Int32Array(words.length);
	for (let j = 0; j < words.length; j++) {
		let id = ids.get(words[j]!);
		if (id === undefined) { id = ids.size; ids.set(words[j]!, id); }
		quote[j] = id;
	}
	let prev = new Int32Array(words.length + 1);
	let cur = new Int32Array(words.length + 1);
	let prevAllZero = true;
	let best = 0;
	for (let i = 0; i < pageWords.length && best < words.length; i++) {
		const w = ids.get(pageWords[i]!);
		if (w === undefined) { // this page word ends every run
			if (!prevAllZero) { prev.fill(0); prevAllZero = true; }
			continue;
		}
		for (let j = 0; j < words.length; j++) {
			const run = quote[j] === w ? prev[j]! + 1 : 0;
			cur[j + 1] = run;
			if (run > best) best = run;
		}
		const swap = prev; prev = cur; cur = swap;
		prevAllZero = false;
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

/**
 * A check that failed on the URL itself, with nothing fetched: `decide` reads this as SOURCE_REFUSED.
 * Used to settle a URL the outbound policy would refuse (a scheme that cannot be fetched such as
 * javascript:, data: or file:, a private or reserved address, a malformed URL) before a fetch of the
 * daily budget is reserved, so bad input costs the owner nothing.
 */
function refusedCheck(url: string, reason: string, now: () => Date): SourceCheck {
	return {
		ok: false, requested: url, resolved_url: null, final_url: null, redirects: [], status: null, content_type: null,
		bytes: 0, truncated: false, sha256: null, metadata: null, injection_signals: [], checked_at: now().toISOString(),
		error: `source refused: ${reason}`,
	};
}

const TEXT_TYPES = /\b(text\/html|application\/xhtml\+xml|text\/plain)\b/i;

/** Pure decision from a finished source check: shared by the tool and the tests. */
export function decide(a: ClaimArgs, c: SourceCheck): JsonObject {
	const source: JsonObject = {
		url: a.url, final_url: c.final_url, redirects: c.redirects, status: c.status, content_type: c.content_type,
		title: c.metadata?.title ?? null, site_name: c.metadata?.site_name ?? null, author: c.metadata?.author ?? null,
		published: c.metadata?.published ?? null, sha256: c.sha256, bytes: c.bytes, truncated: c.truncated, checked_at: c.checked_at,
	};
	const base: JsonObject = {
		claim: a.claim, quote: a.quote, source,
		verification_scope: "EXACT_QUOTE_PRESENCE_ONLY", semantic_support: "NOT_ASSESSED", claim_truth: "NOT_ASSESSED",
	};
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
	const html = /html|xhtml/i.test(c.content_type ?? "");
	const parts = html ? splitHiddenMarkup(raw) : { visible: raw, hidden: "" };
	const page = html ? markupText(parts.visible) : parts.visible;
	const normalized = normalizeWithMap(page);
	const span = findPassage(page, a.quote, normalized);
	if (!span) {
		// In the markup but hidden from readers: say so rather than "not in the page". The reader cannot
		// see it and a text-fragment link cannot scroll to it, so it is not a confirmed passage either.
		if (parts.hidden) {
			const hiddenText = markupText(parts.hidden);
			if (findPassage(hiddenText, a.quote)) {
				return not(
					"the passage is in the page's markup but hidden from readers (display:none, visibility:hidden, hidden or aria-hidden), so someone who opens the page cannot see it",
					"PASSAGE_HIDDEN",
					{ hint: "Quote a passage the page actually shows, or say that the page carries this text only in markup a reader does not see." },
				);
			}
		}
		const near = bestRunRatio(page, a.quote, normalized.text);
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
		meaning: "Exact quote found: this source contains the passage word for word. This check does NOT assess whether the passage logically supports the claim or whether the claim is true.",
	};
}

/**
 * The tool: reserve one outbound fetch in the owner's daily budget BEFORE fetching (same budget as
 * rigorx_check_source), fetch under the shared bulkhead and deadline, decide. Nothing is stored.
 */
export async function runVerifyClaim(run: (operation: string, args: JsonObject) => Promise<JsonObject>, args: JsonObject, fetcher: typeof fetch = fetch, opts: CheckOptions = {}): Promise<JsonObject> {
	const a = parseClaimArgs(args);
	// Decide the URL before reserving: a URL the policy would refuse costs no budget and no fetch.
	const target = checkUrl(a.url);
	if ("error" in target) return decide(a, refusedCheck(a.url, target.error, () => new Date()));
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
