// Google sign-in (OpenID Connect) for the OAuth authorization server, and the consent page.
// Pure functions only (no Workers APIs), so they run under the Node test runner.

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_CALLBACK_PATH = "/oauth/google/callback";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export interface GoogleIdentity {
	sub: string;
}

/** Owner identity for the engine: issuer + subject, never the e-mail address (WS31 section 7). */
export const ownerFromGoogle = (sub: string) => `google:${sub}`;
/** The OAuth library's user ID must not contain ':'. */
export const userIdFromGoogle = (sub: string) => `google-${sub}`;

const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function randomVerifier(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function s256(verifier: string): Promise<string> {
	return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export function googleAuthorizeUrl(o: { clientId: string; redirectUri: string; state: string; codeChallenge: string; nonce?: string }): string {
	const url = new URL(GOOGLE_AUTHORIZE_URL);
	url.search = new URLSearchParams({
		client_id: o.clientId,
		redirect_uri: o.redirectUri,
		response_type: "code",
		scope: "openid",
		state: o.state,
		code_challenge: o.codeChallenge,
		code_challenge_method: "S256",
		prompt: "select_account",
		...(o.nonce ? { nonce: o.nonce } : {}),
	}).toString();
	return url.toString();
}

export function googleTokenRequestBody(o: { code: string; clientId: string; clientSecret: string; redirectUri: string; verifier: string }): URLSearchParams {
	return new URLSearchParams({
		grant_type: "authorization_code",
		code: o.code,
		client_id: o.clientId,
		client_secret: o.clientSecret,
		redirect_uri: o.redirectUri,
		code_verifier: o.verifier,
	});
}

/**
 * Parses and validates OIDC claims after providers.ts has verified the token signature against the
 * issuer's JWKS. This function alone is not an authentication decision.
 */
export function parseIdToken(idToken: string, o: { issuers: readonly string[]; clientId: string; nowSeconds: number; expectedNonce?: string }): { sub: string } {
	const { clientId, nowSeconds, expectedNonce } = o;
	const parts = idToken.split(".");
	if (parts.length !== 3) throw new Error("Malformed ID token");
	let claims: Record<string, unknown>;
	try {
		const json = atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"));
		const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Malformed ID token");
		claims = parsed as Record<string, unknown>;
	} catch {
		throw new Error("Malformed ID token");
	}
	if (typeof claims.iss !== "string" || !o.issuers.includes(claims.iss)) throw new Error("ID token issuer is not the expected provider");
	const aud = claims.aud;
	if (!(aud === clientId || (Array.isArray(aud) && aud.every((item) => typeof item === "string") && aud.includes(clientId)))) throw new Error("ID token audience mismatch");
	// OIDC Core 3.1.3.7: with several audiences, azp must be present and be this client.
	if (Array.isArray(aud) && aud.length > 1 && claims.azp !== clientId) throw new Error("ID token authorized party mismatch");
	if (claims.azp !== undefined && claims.azp !== clientId) throw new Error("ID token authorized party mismatch");
	if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp + 60 < nowSeconds) throw new Error("ID token expired");
	if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat > nowSeconds + 300) throw new Error("ID token issued in the future");
	if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > nowSeconds + 60)) throw new Error("ID token is not yet valid");
	if (expectedNonce !== undefined && claims.nonce !== expectedNonce) throw new Error("ID token nonce mismatch");
	if (typeof claims.sub !== "string" || claims.sub === "" || claims.sub.length > 255) throw new Error("ID token has no valid subject");
	return { sub: claims.sub };
}

/** Google-specific wrapper kept for existing callers and tests. */
export function parseGoogleIdToken(idToken: string, clientId: string, nowSeconds: number, expectedNonce?: string): GoogleIdentity {
	try {
		return parseIdToken(idToken, { issuers: [...GOOGLE_ISSUERS], clientId, nowSeconds, expectedNonce });
	} catch (e) {
		if (e instanceof Error && e.message === "ID token issuer is not the expected provider") throw new Error("ID token issuer is not Google");
		throw e;
	}
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface ConsentFacts {
	clientName: string;
	clientDomain?: string;
	redirectHost: string;
	redirectIsLoopback: boolean;
	/** Requested Aetherica resource scopes, supplied by the OAuth authorization server. */
	scope?: string[];
}

/** Favicon and app icons: the circular Aetherica emblem, served as static assets (public/). */
const HEAD_ICONS = `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" type="image/png" href="/icon-192.png" sizes="192x192"><link rel="apple-touch-icon" href="/icon-192.png">`;

/** The public brand. Internal identifiers (tool names rigorx_*, the engine) keep their names. */
export const BRAND = "Aetherica";

/** Google's "G" mark, for the sign-in step (Google sign-in branding guidelines). */
const GOOGLE_G = `<svg class="g" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

/** One design system for every page: a centred card in light and dark, Google/OpenAI-style sign-in layout. */
const PAGE_STYLE = `:root{--bg:#f6f7f9;--card:#fff;--text:#1f1f1f;--muted:#5f6368;--line:#dadce0;--accent:#0b57d0;--accent-text:#fff;--chip:#f1f3f4;--warn:#b3261e;--warn-bg:#fce8e6;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#111214;--card:#1e1f22;--text:#e8eaed;--muted:#9aa0a6;--line:#3c4043;--accent:#a8c7fa;--accent-text:#062e6f;--chip:#2a2b2f;--warn:#f2b8b5;--warn-bg:#3b1a19}}
*{box-sizing:border-box}html,body{margin:0}
body{position:relative;min-height:100vh;min-height:100svh;display:flex;flex-direction:column;align-items:center;padding:52px 16px;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:448px;margin:auto 0;background:var(--card);border:1px solid var(--line);border-radius:28px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.06),0 8px 24px rgba(0,0,0,.06)}
.bar{display:flex;align-items:center;gap:10px;padding:14px 24px;border-bottom:1px solid var(--line);font-size:14px;color:var(--muted)}
.bar img{width:22px;height:22px;border-radius:50%}.bar b{color:var(--text);font-weight:600;letter-spacing:.01em}
.body{padding:28px 28px 26px}
.mark{width:64px;height:64px;border-radius:50%;display:block;margin:0 0 20px;box-shadow:0 0 0 1px var(--line)}
h1{font-size:28px;line-height:1.25;font-weight:500;margin:0 0 16px;letter-spacing:-.01em}
h2{font-size:17px;font-weight:600;margin:24px 0 6px}
p{margin:0 0 14px}.muted{color:var(--muted)}
.chip{display:inline-flex;align-items:center;gap:8px;padding:6px 14px 6px 10px;margin:0 0 18px;border:1px solid var(--line);border-radius:999px;background:var(--chip);font-size:14px}
.legal{font-size:13px;color:var(--muted);margin:22px 0 0}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.warn{padding:12px 14px;border-radius:12px;background:var(--warn-bg);color:var(--warn);font-size:14px}
.actions{display:flex;gap:12px;margin-top:26px}
button{flex:1;font:inherit;font-weight:500;padding:0 18px;height:44px;white-space:nowrap;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--accent);cursor:pointer}
button:hover{background:var(--chip)}button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}
button.primary:hover{filter:brightness(1.08)}button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
dl{margin:0 0 14px;padding:14px 16px;border:1px solid var(--line);border-radius:16px;font-size:14px}dt{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}dd{margin:0 0 10px;word-break:break-word}dd:last-child{margin:0}
ul{padding-left:20px}li{margin:0 0 8px}code{font-size:13px;padding:1px 5px;border-radius:6px;background:var(--chip)}
footer{position:absolute;left:0;right:0;bottom:16px;display:flex;gap:20px;justify-content:center;font-size:12px;color:var(--muted)}footer a{color:var(--muted)}
.doc{max-width:680px}
.rows{list-style:none;padding:0;margin:0 0 14px}.rows li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}
form.inline button{flex:0 0 auto;padding:0 14px;height:34px;font-size:14px}.points{list-style:none;padding:0;margin:4px 0 20px;border:1px solid var(--line);border-radius:16px}.points li{position:relative;margin:0;padding:12px 16px 12px 40px;font-size:14px;line-height:1.5;color:var(--text)}.points li+li{border-top:1px solid var(--line)}.points li::before{content:"";position:absolute;left:17px;top:19px;width:7px;height:7px;border-radius:50%;background:var(--accent)}
.agree{display:flex;gap:12px;align-items:flex-start;margin:4px 0 0;padding:14px 16px;border-radius:14px;background:var(--chip);font-size:14px;line-height:1.5;cursor:pointer}.agree input{width:18px;height:18px;margin:1px 0 0;flex:none;accent-color:var(--accent);cursor:pointer}.agree .ver{color:var(--muted);white-space:nowrap}
.terms-actions{margin-top:20px}@media (max-width:480px){h1{font-size:24px}.body{padding:24px 20px 22px}}.stack{display:flex;flex-direction:column;gap:10px;margin:22px 0 6px}
.small{font-size:13px;margin-top:18px}
.signin{display:flex;align-items:center;justify-content:center;gap:12px;width:100%;flex:none;height:44px;padding:0 16px;border-radius:999px;font:500 15px/1 Roboto,-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;letter-spacing:.01em;text-decoration:none;cursor:pointer;transition:background-color .15s,box-shadow .15s}
.signin:hover{text-decoration:none;filter:none}.signin svg{flex:none;width:20px;height:20px}
.signin.google{background:#fff;color:#1f1f1f;border:1px solid #747775}.signin.google:hover{background:#f8fafd;box-shadow:0 1px 2px rgba(60,64,67,.3),0 1px 3px 1px rgba(60,64,67,.15)}
.signin.github{background:#1f2328;color:#fff;border:1px solid #1f2328}.signin.github:hover{background:#32383f}.signin.github svg{fill:#fff}
.signin.openai{background:#000;color:#fff;border:1px solid #000}.signin.openai:hover{background:#262626}
@media (prefers-color-scheme:dark){.signin.google{background:#131314;color:#e3e3e3;border-color:#8e918f}.signin.google:hover{background:#1e1f20;box-shadow:none}
.signin.github{background:#f0f6fc;color:#1f2328;border-color:#f0f6fc}.signin.github:hover{background:#d1d9e0}.signin.github svg{fill:#1f2328}
.signin.openai{background:#fff;color:#000;border-color:#fff}.signin.openai:hover{background:#e5e5e5}}.field{width:100%;font:inherit;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:transparent;color:var(--text)}`;

/** Wraps page content in the shared layout: head, top bar with the emblem, card and footer links. */
function page(title: string, body: string, wide = false): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title>${HEAD_ICONS}<style>${PAGE_STYLE}</style></head>
<body><main class="card${wide ? " doc" : ""}"><div class="bar"><img src="/icon-192.png" alt=""><span>Sign in with <b>${BRAND}</b></span></div>
<div class="body">${body}</div></main>
<footer><a href="/privacy">Privacy</a><a href="/terms">Terms</a></footer></body></html>`;
}

const MARK = `<img class="mark" src="/icon-192.png" width="64" height="64" alt="${BRAND}">`;
const LEGAL = `<p class="legal">By continuing, you agree to ${BRAND}'s <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p>`;

/** A sign-in method offered on a page: provider ID and its public label. */
export interface SignInOption { id: string; label: string }
const DEFAULT_OPTIONS: SignInOption[] = [{ id: "google", label: "Google" }];

/** "Continue with …" button content; Google keeps its mark (branding guidelines), others are text. */
/** GitHub's mark (Octicons mark-github), for its sign-in button per GitHub's logo guidelines. */
const GITHUB_MARK = `<svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`;

/** Provider marks: Google's G and GitHub's mark per their guidelines; ChatGPT is text only (no logo asset is used). */
const PROVIDER_MARK: Record<string, string> = { google: GOOGLE_G, github: GITHUB_MARK };
const providerClass = (id: string) => (/^[a-z]+$/.test(id) ? id : "other");
/** "<verb> with …" button content. */
const optionLabel = (o: SignInOption, verb = "Continue") => `${PROVIDER_MARK[o.id] ?? ""}<span>${verb} with ${escapeHtml(o.label)}</span>`;

export function consentPage(facts: ConsentFacts, handle: string, options: SignInOption[] = DEFAULT_OPTIONS): string {
	const name = escapeHtml(facts.clientName);
	// Who receives the access stays visible: an app can register itself under any name.
	const origin = facts.clientDomain
		? `Access goes to <strong>${escapeHtml(facts.redirectHost)}</strong>.`
		: `This app named itself; ${BRAND} has not verified it. Access goes to <strong>${escapeHtml(facts.redirectHost)}</strong>.`;
	const buttons = options.map((o) => `<button class="signin ${providerClass(o.id)}" name="provider" value="${escapeHtml(o.id)}">${optionLabel(o)}</button>`).join("");
	const isBrowserAccess = facts.scope?.includes("browser:access") ?? false;
	const access = isBrowserAccess
		? `${name} is requesting remote browser access: it can start and control a browser, navigate websites, read page content, interact with page controls and retrieve bounded downloads. Submitting a form requires an explicit confirmation.`
		: `${name} will be able to use your ${BRAND} work and memory.`;
	return page(`Allow ${facts.clientName} to use ${BRAND}?`, `${MARK}
<h1>Allow ${name} to use ${BRAND}?</h1>
<p class="muted">${access} ${origin}</p>
${facts.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>' : ""}
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}"><input type="hidden" name="decision" value="approve">
<div class="stack">${buttons}</div>
</form>
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}"><input type="hidden" name="decision" value="deny"><div class="actions"><button>Cancel</button></div></form>
<p class="muted small">New to ${BRAND}? Your account is created the first time you continue. One account can have Google, GitHub and ChatGPT sign-ins; add them on <a href="/account">your account page</a>.</p>
${LEGAL}`);
}

/** Choose a sign-in method before the account or approval page (links carry ?with=<provider>). */
export function signInChoicePage(title: string, intro: string, basePath: string, options: SignInOption[]): string {
	const links = options.map((o) => `<a class="signin ${providerClass(o.id)}" href="${escapeHtml(basePath)}?with=${encodeURIComponent(o.id)}">${optionLabel(o)}</a>`).join("");
	return page(`${title} — ${BRAND}`, `${MARK}
<h1>${escapeHtml(title)}</h1>
<p class="muted">${escapeHtml(intro)}</p>
<div class="stack">${links}</div>
${LEGAL}`);
}

const REPO_URL = "https://github.com/aetherica/x";

/** Public pages linked from the sign-in page and the Google OAuth consent screen (Branding). Factual text. */
export const PRIVACY_PAGE = page(`${BRAND} privacy policy`, `${MARK}
<h1>Privacy policy</h1>
<p class="muted">${BRAND} is a service that AI assistants (such as ChatGPT and Claude) call to structure, track and verify multi-step work. This page describes what it stores. Status: early development.</p>
<h2>Sign-in</h2>
<p>You sign in with Google, GitHub or ChatGPT (OpenAI). ${BRAND} asks each only for your stable account ID (Google and OpenAI: the <code>openid</code> scope; GitHub: no scope, the public numeric user ID), not your name or e-mail address. Your ${BRAND} account records which of these sign-ins belong to it (provider, account ID and dates), and which version of the terms you accepted and when, nothing else; your work is stored under the account.</p>
<h2>What is stored</h2>
<ul>
<li>Task text, stage summaries, objectives, requirement and claim texts, assumptions, scenarios and evidence claims: stored only as SHA-256 digests and lengths, not as text.</li>
<li>Stored as text, because they are the record of the run: source references (for example URLs), reasons given for pausing, re-entering or cancelling a stage, requirement, operation, claim and capability IDs and names, the names and receipt references of actions your assistant reports, the inputs and results of calculations made in a run, and, for sources your assistant asks ${BRAND} to check, the addresses fetched (with redirects), status, size, SHA-256 hash and a few bibliographic fields (title, author, publisher, date, DOI, Crossref retraction status) — not the page content.</li>
<li>Topic memory (only what your assistant saves about the topics ${BRAND} works on): stored as text with its keywords, so it can be searched; kept until you delete it. Deletion removes the text and its search index; a record of the deletion (when, how many items) is kept without the content. Up to 120 MB per account.</li>
<li>Sign-in records (registered apps, grants, tokens): stored hashed or encrypted.</li>
</ul>
<p>Each account's data lives in separate storage on Cloudflare. ${BRAND} does not sell data, show ads or use your data to train models, and does not call any AI model itself. It fetches a web page only when your assistant asks it to check that source.</p>
<h2>Managing and deleting your data</h2>
<p>Open <a href="/account">your account page</a> and sign in with any sign-in method of your account: it shows your usage and lets you delete a task, a topic with its notes, or all of your data. Deleting everything also deletes the account and its sign-in methods. Deletion is done by you, not by your assistant. For anything else, open an issue at <a href="${REPO_URL}">${REPO_URL}</a>.</p>`, true);

/** Version of the Terms of Service and Privacy Policy that accounts accept explicitly (the date of the text). */
export const TERMS_VERSION = "2026-11-27";

/** Explicit acceptance before an account is created (or continued after the terms changed). */
export function termsPage(o: { token: string; providerLabel: string; isNew: boolean }): string {
	const title = o.isNew ? `Create your ${BRAND} account` : "Review the updated terms";
	return page(`${title} — ${BRAND}`, `${MARK}
<h1>${escapeHtml(title)}</h1>
<p class="muted">${o.isNew ? `You signed in with ${escapeHtml(o.providerLabel)}. Before your account is created, please read and accept:` : `Please read and accept the current terms to continue with ${escapeHtml(o.providerLabel)}:`}</p>
<ul class="points">
<li>${BRAND} is an early-stage service, provided as is, without warranty or guaranteed availability.</li>
<li>"Structurally verified" means every requirement had its own recorded evidence. It does not guarantee that claims are true.</li>
<li>Only your account ID at ${escapeHtml(o.providerLabel)} is stored, not your name or e-mail address. Task text is stored as digests.</li>
<li>You can delete your tasks, topics or your whole account yourself at any time on your account page.</li>
</ul>
<form method="post" action="/signup"><input type="hidden" name="token" value="${escapeHtml(o.token)}">
<label class="agree"><input type="checkbox" name="agree" value="yes" required><span>I have read and accept the <a href="/terms" target="_blank" rel="noopener">Terms of Service</a> and the <a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a> <span class="ver">(version ${TERMS_VERSION})</span>.</span></label>
<div class="actions terms-actions"><button name="decision" value="decline" formnovalidate>Decline</button><button class="primary" name="decision" value="accept">${o.isNew ? "Create account" : "Accept"}</button></div>
</form>`);
}

export const TERMS_PAGE = page(`${BRAND} terms of service`, `${MARK}
<h1>Terms of service</h1>
<p class="muted">Version ${TERMS_VERSION}.</p>
<p>You create an ${BRAND} account by signing in with Google, GitHub or ChatGPT and accepting these terms and the <a href="/privacy">privacy policy</a>. The version you accepted and when are recorded with your account. If these terms change, you are asked to accept the new version at your next sign-in.</p>
<p>${BRAND} is an early-stage development service, provided as is, without warranty and without guaranteed availability. It may change or stop at any time, and stored work may be deleted.</p>
<p>Verification results are structural checks of what your assistant submitted ("structurally verified"); they do not guarantee that any claim is correct or true.</p>
<p>Do not use ${BRAND} for unlawful purposes or to attack the service. Source code and license: <a href="${REPO_URL}">${REPO_URL}</a>. See also the <a href="/privacy">privacy policy</a>.</p>`, true);

/** The approval decision page (values come from the engine; host-written description is escaped). */
export function approvalPage(v: Record<string, unknown>, csrf: string): string {
	const e = (x: unknown) => escapeHtml(x === null || x === undefined ? "—" : String(x));
	const open = v.status === "pending" && v.plan_changed !== true;
	const reason = v.status !== "pending" ? `This request is ${e(v.status)}.` : v.plan_changed === true ? "The operation changed after this request; ask your assistant for a new one." : "";
	return page(`Approve an action — ${BRAND}`, `${MARK}
<h1>Approve this action?</h1>
<p class="muted">Your assistant asks for your approval of <strong>one</strong> planned operation. Approve only if you want it done.</p>
<dl><dt>What</dt><dd>${e(v.description || "(no description given)")}</dd>
<dt>Operation</dt><dd>${e(v.operation_id)} · tier ${e(v.tier)} · capability ${e(v.capability)}</dd>
<dt>Run</dt><dd>${e(v.run_id)}</dd><dt>Valid until</dt><dd>${e(v.expires_at)}</dd></dl>
<p class="warn">The description was written by your assistant, not by ${BRAND}.</p>
${open ? `<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="actions"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="approve">Approve</button></div></form>` : `<p>${reason}</p>`}`);
}

export function messagePage(title: string, message: string): string {
	return page(`${title} — ${BRAND}`, `${MARK}<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p>`);
}


/** Public user documentation (/docs): setup, usage, tools, account and data. Factual, no internals. */
export function docsPage(origin: string): string {
	const url = escapeHtml(`${origin}/mcp`);
	return page(`${BRAND} documentation`, `${MARK}
<h1>Documentation</h1>
<p class="muted">${BRAND} gives your AI assistant a disciplined, inspectable way to do multi-step work: requirements are set before the work starts, sources and actions are recorded, numbers can be recomputed, and a verification gate checks the result before it is delivered. Anything not met or not verified is disclosed.</p>
<h2>1. Connect</h2>
<p><strong>Claude</strong> (web, desktop or mobile): Settings &rarr; Connectors &rarr; <em>Add custom connector</em> (or choose ${BRAND} from the directory once listed). Name: ${BRAND}. URL:</p>
<p><code>${url}</code></p>
<p><strong>ChatGPT</strong> and other MCP clients: add a custom connector or MCP server with the same URL.</p>
<p>When you connect, you are asked to sign in with Google or GitHub. The first time, you accept the Terms of Service and Privacy Policy and your ${BRAND} account is created.</p>
<h2>2. Use</h2>
<p>Ask your assistant for rigorous work in plain language, for example:</p>
<ul>
<li>"Use ${BRAND} to research the three largest competitors of a company and cite and check every source."</li>
<li>"With ${BRAND}, review this report: list what it claims, which claims have a source, and which do not."</li>
<li>"Check this calculation with units before I send it."</li>
</ul>
<p>You can also start a message with a shortcut such as <code>/research</code>, <code>/verify</code>, <code>/factcheck</code> or <code>/audit</code>.</p>
<p>The assistant then works through ${BRAND}'s stages. Simple tasks use a light level (L01); consequential ones use stricter levels up to L06, which add evidence, freshness and computation checks. At the end the assistant reports whether the work was <em>structurally verified</em> and what was not met or not verified.</p>
<h2>3. What the tools do</h2>
<ul>
<li><strong>Plan the approach</strong>, <strong>Read shortcut commands</strong>: choose the level and method for a task.</li>
<li><strong>Start a structured task</strong>, <strong>Save a step</strong>, <strong>Check task progress</strong>, <strong>Revisit an earlier step</strong>, <strong>Cancel a task</strong>, <strong>List my tasks</strong>: run and track the work.</li>
<li><strong>Add a source</strong>, <strong>Open and check a source</strong>, <strong>Review sources</strong>: record where each claim comes from and check that the source exists (status, redirects, hash, title, date, retraction status; an archived copy if the page is gone). Page content is not stored.</li>
<li><strong>Calculate with units</strong>: unit-aware arithmetic that can check a claimed number.</li>
<li><strong>Log an action taken</strong>: record actions done with other tools, including failures.</li>
<li><strong>Check the work</strong>: the verification gate.</li>
<li><strong>Organize topics</strong>, <strong>Remember a note</strong>, <strong>Recall notes</strong>: topic memory you can search later.</li>
<li><strong>Ask for your approval</strong>: high-risk operations wait until you approve them on a signed-in page.</li>
</ul>
<h2>4. What "structurally verified" means</h2>
<p>Every requirement registered at the start had its own recorded evidence, failed actions were resolved and the gate's checks passed. It does not guarantee that every statement is true; it shows what was checked and how.</p>
<h2>5. Your account and data</h2>
<p>On <a href="/account">your account page</a> you can see today's usage, add or remove sign-in methods, and delete a task, a topic or your whole account. Daily limits currently allow 2,000 requests and 100 new tasks per account. See the <a href="/privacy">privacy policy</a> for what is stored.</p>
<h2>6. Support</h2>
<p>Questions and problems: <a href="${REPO_URL}/issues">${REPO_URL}/issues</a> or aetherica.inc@gmail.com. Source code (Apache-2.0): <a href="${REPO_URL}">${REPO_URL}</a>.</p>`, true);
}

/** The landing page at "/": the brand, what the service is, and the legal links. */
export const HOME_PAGE = page(BRAND, `${MARK}
<h1>${BRAND}</h1>
<p class="muted">Rigorous, verifiable multi-step work for AI assistants. Connect ${BRAND} in Claude or ChatGPT as a connector; you sign in with Google, GitHub or ChatGPT.</p>
<p class="legal">Connector address: <code>/mcp</code> on this host. <a href="/account">Manage your account</a>.</p>`);

/** Typed by the user to delete everything; must equal engine.ts ACCOUNT_DELETE_CONFIRMATION (tested). */
export const ACCOUNT_DELETE_CONFIRMATION = "DELETE ALL MY AETHERICA DATA";

/** What the account page shows; values come from the signed-in owner's own engine calls. */
export interface AccountView {
	usage: Record<string, unknown>;
	runs: Record<string, unknown>[];
	more_runs: boolean;
	topics: Record<string, unknown>[];
	confirmation: string;
	notice?: string;
	/** Sign-in methods linked to this account, and those that can still be added. */
	identities?: { provider: string; label: string; since: string; last?: string }[];
	linkable?: SignInOption[];
	linking?: boolean;
}

/** "2026-11-27T00:00:00.000Z" → "27 Nov 2026, 00:00 UTC"; anything else is shown as given. */
function friendlyUtc(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const d = new Date(value);
	if (Number.isNaN(d.getTime())) return value;
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
	return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** The signed-in account page: usage, tasks and topics, each deletable by the user (POST with CSRF). */
export function accountPage(v: AccountView, csrf: string): string {
	const e = (x: unknown) => escapeHtml(x === null || x === undefined ? "—" : String(x));
	const pair = (k: string) => {
		const u = v.usage[k] as { used?: unknown; limit?: unknown } | undefined;
		return u ? `${e(u.used)} of ${e(u.limit)}` : "—";
	};
	const form = (action: string, fields: string, label: string) =>
		`<form method="post" class="inline"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="${action}">${fields}<button>${label}</button></form>`;
	const runs = v.runs.length
		? `<ul class="rows">${v.runs.map((r) => `<li><span><strong>${e(r.intent)}</strong> · ${e(r.status)}<br><span class="muted">${e(r.updated_at)}</span></span>${form("delete_run", `<input type="hidden" name="run_id" value="${e(r.run_id)}">`, "Delete")}</li>`).join("")}</ul>${v.more_runs ? '<p class="muted">Showing your 50 most recent tasks.</p>' : ""}`
		: '<p class="muted">No tasks.</p>';
	const topics = v.topics.length
		? `<ul class="rows">${v.topics.map((t) => `<li><span><strong>${e(t.name)}</strong><br><span class="muted">${e(t.items)} notes</span></span>${form("delete_topic", `<input type="hidden" name="topic_id" value="${e(t.id)}">`, "Delete")}</li>`).join("")}</ul>`
		: '<p class="muted">No saved topics.</p>';
	const ids = v.identities ?? [];
	const methods = `<ul class="rows">${ids.map((i) => `<li><span><strong>${e(i.label)}</strong>${i.since ? `<br><span class="muted">since ${e(String(friendlyUtc(i.since)).replace(/, \d\d:\d\d UTC$/, ""))}${i.last ? ` · last sign-in ${e(friendlyUtc(i.last))}` : ""}</span>` : ""}</span>${v.linking && ids.length > 1 ? form("unlink", `<input type="hidden" name="provider" value="${e(i.provider)}">`, "Remove") : ""}</li>`).join("")}</ul>`
		+ (v.linking && v.linkable?.length ? `<p class="muted">Add another way to sign in to this same account:</p><div class="stack">${v.linkable.map((o) => `<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="link"><input type="hidden" name="provider" value="${e(o.id)}"><button class="signin ${providerClass(o.id)}">${optionLabel(o, "Add sign-in")}</button></form>`).join("")}</div>` : "");
	return page(`Your account — ${BRAND}`, `${MARK}
<h1>Your account</h1>
${v.notice ? `<p class="chip">${e(v.notice)}</p>` : ""}
<h2>Sign-in methods</h2>${methods}<p class="muted small">If you see a sign-in you do not recognise, remove that method and sign out of it at the provider.</p>
<h2>Today's usage</h2>
<dl><dt>Requests</dt><dd>${pair("calls")}</dd><dt>New tasks</dt><dd>${pair("runs_started")}</dd><dt>Stored tasks</dt><dd>${pair("stored_runs")}</dd><dt>Resets</dt><dd>${e(friendlyUtc(v.usage.resets_at))}</dd></dl>
<h2>Tasks</h2>${runs}
<h2>Saved topics</h2>${topics}
<h2>Delete everything</h2>
<p class="muted">Permanently deletes every task, topic, note and usage record of this account. Type <code>${e(v.confirmation)}</code> to confirm.</p>
<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="delete_all">
<input name="confirm" autocomplete="off" aria-label="Confirmation text" class="field">
<div class="actions"><button class="primary">Delete all my data</button></div></form>
<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="sign_out"><div class="actions"><button>Sign out</button></div></form>`, true);
}
