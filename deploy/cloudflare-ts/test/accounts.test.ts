// Aetherica account registry (D1 schema run on node:sqlite) and the sign-in providers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { AccountError, AccountRegistry, type SqlDatabase, type SqlStatement } from "../src/accounts.ts";
import { PROVIDERS, authorizeUrl, enabledProviders, exchangeCode, providerForCallbackPath } from "../src/providers.ts";
import { consentPage, signInChoicePage, accountPage } from "../src/google.ts";

/** A D1-shaped wrapper over node:sqlite running the production migration. */
function d1(): SqlDatabase {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	for (const m of ["0001_accounts.sql", "0002_terms.sql"]) db.exec(readFileSync(new URL(`../migrations/accounts/${m}`, import.meta.url), "utf8"));
	const stmt = (sql: string, values: unknown[] = []): SqlStatement & { exec(): void } => ({
		bind: (...v: unknown[]) => stmt(sql, v),
		first: async <T>() => (db.prepare(sql).get(...(values as never[])) as T) ?? null,
		all: async <T>() => ({ results: db.prepare(sql).all(...(values as never[])) as T[] }),
		run: async () => db.prepare(sql).run(...(values as never[])),
		exec: () => void db.prepare(sql).run(...(values as never[])),
	});
	return {
		prepare: (sql) => stmt(sql),
		batch: async (statements) => {
			db.exec("BEGIN");
			try { for (const s of statements) (s as ReturnType<typeof stmt>).exec(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
			return [];
		},
	};
}

test("first sign-in creates an account whose owner key is the identity; Google owners keep their storage", async () => {
	const reg = new AccountRegistry(d1(), () => "2026-11-27T00:00:00.000Z");
	assert.equal(await reg.signIn("google", "1234"), "google:1234"); // same key as before the registry
	assert.equal(await reg.signIn("google", "1234"), "google:1234");
	assert.equal(await reg.signIn("github", "42"), "github:42");
	assert.deepEqual((await reg.identities("google:1234")).map((i) => i.provider), ["google"]);
});

test("linking: a second sign-in method reaches the same owner; one identity belongs to one account", async () => {
	const reg = new AccountRegistry(d1());
	const owner = await reg.signIn("github", "42");
	assert.equal(await reg.link(owner, "openai", "user-abc"), "linked");
	assert.equal(await reg.signIn("openai", "user-abc"), owner);
	assert.equal(await reg.link(owner, "openai", "user-abc"), "already_linked");
	await reg.signIn("google", "999"); // another person's account
	await assert.rejects(reg.link(owner, "google", "999"), (e) => e instanceof AccountError && /different Aetherica account/.test(e.message));
	await assert.rejects(reg.link(owner, "openai", "someone-else"), /already has a sign-in of that kind/);
	assert.deepEqual((await reg.identities(owner)).map((i) => i.provider).sort(), ["github", "openai"]);
});

test("unlinking keeps at least one sign-in; deleting the account frees its identities", async () => {
	const reg = new AccountRegistry(d1());
	const owner = await reg.signIn("google", "1");
	await assert.rejects(reg.unlink(owner, "google"), /only sign-in method/);
	await reg.link(owner, "github", "7");
	await reg.unlink(owner, "google");
	assert.equal(await reg.signIn("github", "7"), owner);
	assert.equal(await reg.signIn("google", "1"), "google:1"); // the removed identity starts a new account
	await reg.deleteAccount(owner);
	assert.equal(await reg.signIn("github", "7"), "github:7");
	assert.equal(await reg.unlimited("github:7"), false);
});

test("concurrent unlink requests cannot remove the final sign-in method", async () => {
	const reg = new AccountRegistry(d1());
	const owner = await reg.signIn("google", "concurrent-unlink");
	await reg.link(owner, "github", "concurrent-unlink");
	const results = await Promise.allSettled([reg.unlink(owner, "google"), reg.unlink(owner, "github")]);
	assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
	const identities = await reg.identities(owner);
	assert.equal(identities.length, 1);
	const rejected = results.find((result) => result.status === "rejected");
	assert.ok(rejected && rejected.status === "rejected" && rejected.reason instanceof AccountError);
	assert.match((rejected as PromiseRejectedResult).reason.message, /only sign-in method/);
});

test("concurrent links cannot attach two identities from the same provider", async () => {
	const reg = new AccountRegistry(d1());
	const owner = await reg.signIn("google", "concurrent-link");
	const results = await Promise.allSettled([reg.link(owner, "github", "github-a"), reg.link(owner, "github", "github-b")]);
	assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
	assert.equal((await reg.identities(owner)).filter((identity) => identity.provider === "github").length, 1);
});

test("without the D1 binding every identity is its own account and linking is refused", async () => {
	const reg = new AccountRegistry(null);
	assert.equal(reg.linkingAvailable, false);
	assert.equal(await reg.signIn("openai", "u1"), "openai:u1");
	await assert.rejects(reg.link("openai:u1", "github", "1"), /not available/);
});

test("providers are enabled only with both secrets; callback paths map back to providers", () => {
	assert.deepEqual(enabledProviders({ GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", GITHUB_CLIENT_ID: "x" }), ["google"]);
	assert.deepEqual(enabledProviders({ GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", GITHUB_CLIENT_ID: "x", GITHUB_CLIENT_SECRET: "y", OPENAI_CLIENT_ID: "o", OPENAI_CLIENT_SECRET: "p" }), ["google", "github", "openai"]);
	for (const id of ["google", "github", "openai"] as const) assert.equal(providerForCallbackPath(PROVIDERS[id].callbackPath), id);
	assert.equal(providerForCallbackPath("/oauth/other/callback"), null);
});

test("authorize URLs: PKCE everywhere, openid + nonce for OIDC, no scope for GitHub", () => {
	const env = { GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "s", OPENAI_CLIENT_ID: "app_1", OPENAI_CLIENT_SECRET: "s" };
	const gh = new URL(authorizeUrl(env, "github", { origin: "https://x.example", state: "st", codeChallenge: "cc", nonce: "n" }));
	assert.equal(gh.origin + gh.pathname, "https://github.com/login/oauth/authorize");
	assert.equal(gh.searchParams.get("scope"), null);
	assert.equal(gh.searchParams.get("nonce"), null);
	assert.equal(gh.searchParams.get("code_challenge_method"), "S256");
	assert.equal(gh.searchParams.get("redirect_uri"), "https://x.example/oauth/github/callback");
	const oa = new URL(authorizeUrl(env, "openai", { origin: "https://x.example", state: "st", codeChallenge: "cc", nonce: "n" }));
	assert.equal(oa.origin + oa.pathname, "https://auth.openai.com/api/accounts/authorize");
	assert.equal(oa.searchParams.get("scope"), "openid");
	assert.equal(oa.searchParams.get("nonce"), "n");
	assert.throws(() => authorizeUrl({}, "github", { origin: "https://x", state: "s", codeChallenge: "c" }), /not configured/);
});

const signedJwt = async (claims: Record<string, unknown>, privateKey: CryptoKey, kid = "test-key") => {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	const input = header + "." + payload;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(input));
	return input + "." + Buffer.from(signature).toString("base64url");
};

test("ChatGPT sign-in: client_secret_basic, JWKS signature and OIDC claims are verified", async () => {
	const env = { OPENAI_CLIENT_ID: "app_1", OPENAI_CLIENT_SECRET: "sec" };
	const now = 1_800_000_000;
	const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
	const jwksUrl = "https://auth.openai.com/.well-known/jwks.json";
	const pair = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true, ["sign", "verify"],
	) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
	const jwks = { keys: [{ ...jwk, kid: "test-key", use: "sig", alg: "RS256" }] };
	const fetchFor = async (claims: Record<string, unknown>, signingKey = pair.privateKey) => {
		const idToken = await signedJwt(claims, signingKey);
		const calls: { url: string; init?: RequestInit }[] = [];
		const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
			const address = String(url);
			calls.push({ url: address, init });
			if (address === tokenUrl) return Response.json({ id_token: idToken });
			if (address === jwksUrl) return Response.json(jwks, { headers: { "cache-control": "public, max-age=300" } });
			throw new Error("Unexpected provider URL");
		}) as typeof fetch;
		return { fetcher, calls };
	};
	const good = { iss: "https://auth.openai.com", aud: "app_1", sub: "user-abc", exp: now + 600, iat: now, nonce: "n1" };
	const first = await fetchFor(good);
	const id = await exchangeCode(env, "openai", { origin: "https://x.example", code: "c", verifier: "v", nonce: "n1" }, first.fetcher, now);
	assert.deepEqual(id, { provider: "openai", subject: "user-abc" });
	assert.equal(first.calls[0]!.url, tokenUrl);
	assert.equal((first.calls[0]!.init!.headers as Record<string, string>).Authorization, "Basic " + btoa("app_1:sec"));
	assert.equal((first.calls[0]!.init!.body as URLSearchParams).get("client_secret"), null);
	assert.equal(first.calls[0]!.init!.redirect, "manual"); // workerd rejects "error" without fetch_redirect_error
	assert.ok(first.calls[0]!.init!.signal instanceof AbortSignal);
	assert.equal(first.calls[1]!.url, jwksUrl);
	assert.equal(first.calls[1]!.init!.redirect, "manual");
	assert.ok(first.calls[1]!.init!.signal instanceof AbortSignal);

	const wrongKey = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true, ["sign", "verify"],
	) as CryptoKeyPair;
	const forged = await fetchFor(good, wrongKey.privateKey);
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, forged.fetcher, now), /signature/);
	const wrongIssuer = await fetchFor({ ...good, iss: "https://accounts.google.com" });
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, wrongIssuer.fetcher, now), /issuer/);
	const wrongNonce = await fetchFor({ ...good, nonce: "other" });
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, wrongNonce.fetcher, now), /nonce/);
	const wrongAudience = await fetchFor({ ...good, aud: "app_2" });
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, wrongAudience.fetcher, now), /audience/);
	const notYetValid = await fetchFor({ ...good, nbf: now + 120 });
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, notYetValid.fetcher, now), /not yet valid/);
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v" }, first.fetcher, now), /nonce/);
});
test("oversized JWKS responses are refused before they are buffered", async () => {
	const env = { OPENAI_CLIENT_ID: "app_1", OPENAI_CLIENT_SECRET: "sec" };
	const now = 1_800_100_000; // beyond the previous test's cache lifetime, so the JWKS is fetched again
	const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
	const jwksUrl = "https://auth.openai.com/.well-known/jwks.json";
	const pair = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true, ["sign", "verify"],
	) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
	const idToken = await signedJwt({ iss: "https://auth.openai.com", aud: "app_1", sub: "user-abc", exp: now + 600, iat: now, nonce: "n1" }, pair.privateKey);
	const huge = JSON.stringify({ keys: [{ ...jwk, kid: "test-key", use: "sig", alg: "RS256" }], padding: "x".repeat(300 * 1024) });
	const fetcher = (async (url: string | URL | Request) => {
		const address = String(url);
		if (address === tokenUrl) return Response.json({ id_token: idToken });
		if (address === jwksUrl) return new Response(huge, { headers: { "content-type": "application/json" } });
		throw new Error("Unexpected provider URL");
	}) as typeof fetch;
	await assert.rejects(exchangeCode(env, "openai", { origin: "https://x", code: "c", verifier: "v", nonce: "n1" }, fetcher, now), /too large/);
});
test("GitHub sign-in: numeric user ID from /user, nothing else", async () => {
	const env = { GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "sec" };
	const calls: string[] = [];
	const fake = (user: unknown, status = 200) => (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push(String(url));
		assert.equal(init!.redirect, "manual");
		assert.ok(init!.signal instanceof AbortSignal);
		if (String(url).includes("access_token")) {
			assert.equal((init!.body as URLSearchParams).get("client_secret"), "sec");
			return Response.json({ access_token: "gho_x", token_type: "bearer" });
		}
		assert.equal((init!.headers as Record<string, string>).Authorization, "Bearer gho_x");
		return Response.json(user, { status });
	}) as typeof fetch;
	assert.deepEqual(await exchangeCode(env, "github", { origin: "https://x", code: "c", verifier: "v" }, fake({ id: 583231, login: "octocat", email: "x@y" })), { provider: "github", subject: "583231" });
	assert.deepEqual(calls, ["https://github.com/login/oauth/access_token", "https://api.github.com/user"]);
	await assert.rejects(exchangeCode(env, "github", { origin: "https://x", code: "c", verifier: "v" }, fake({ id: "583231" })), /lookup failed/);
	await assert.rejects(exchangeCode(env, "github", { origin: "https://x", code: "c", verifier: "v" }, fake({ message: "Bad credentials" }, 401)), /lookup failed/);
	const denied = (async () => Response.json({ error: "bad_verification_code" })) as unknown as typeof fetch;
	await assert.rejects(exchangeCode(env, "github", { origin: "https://x", code: "c", verifier: "v" }, denied), /bad_verification_code/);
});

// Regression: workerd throws "Invalid redirect value" for redirect:"error" unless the
// fetch_redirect_error compatibility flag is set, which failed every Google and GitHub sign-in
// before the token request was even sent. Provider endpoints are fetched with redirect:"manual"
// and a redirect is rejected instead of followed.
test("a redirected provider endpoint fails the sign-in instead of being followed", async () => {
	const env = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec", GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "sec" };
	const seen: Array<string | undefined> = [];
	const redirecting = (async (url: string | URL | Request, init?: RequestInit) => {
		seen.push(init?.redirect);
		return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/token" } });
	}) as unknown as typeof fetch;
	for (const provider of ["google", "github"] as const) {
		await assert.rejects(
			exchangeCode(env, provider, { origin: "https://x.example", code: "c", verifier: "v", nonce: "n" }, redirecting, 1_800_000_000),
			/token exchange failed \(provider redirected\)/,
			provider,
		);
	}
	assert.deepEqual(seen, ["manual", "manual"]);

	// A browser-style opaque redirect is refused the same way.
	const opaque = (async () => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers(), body: null }) as unknown as Response) as typeof fetch;
	await assert.rejects(exchangeCode(env, "github", { origin: "https://x.example", code: "c", verifier: "v" }, opaque, 1_800_000_000), /provider redirected/);
});

test("a redirected signing-key endpoint fails the sign-in", async () => {
	const env = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" };
	const calls: string[] = [];
	const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push(String(url));
		assert.equal(init?.redirect, "manual");
		if (String(url).includes("token")) return Response.json({ id_token: "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsiLCJ0eXAiOiJKV1QifQ.e30.c2ln" });
		return new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/jwks" } });
	}) as unknown as typeof fetch;
	await assert.rejects(exchangeCode(env, "google", { origin: "https://x.example", code: "c", verifier: "v", nonce: "n" }, fetcher, 1_800_000_000), /signing keys could not be loaded/);
	assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/certs"]);
});

test("pages: one button per enabled sign-in method, a chooser, and sign-in methods on the account page", () => {
	const opts = [{ id: "google", label: "Google" }, { id: "github", label: "GitHub" }, { id: "openai", label: "ChatGPT" }];
	const consent = consentPage({ clientName: "Claude", clientDomain: "claude.ai", redirectHost: "claude.ai", redirectIsLoopback: false }, "h", opts);
	for (const o of opts) assert.ok(consent.includes(`name="provider" value="${o.id}"`), o.id);
	assert.ok(consent.includes("Continue with GitHub") && consent.includes("Continue with ChatGPT") && consent.includes('value="deny"'));
	const choice = signInChoicePage("Sign in to your account", "Use any sign-in method.", "/account", opts);
	assert.ok(choice.includes('href="/account?with=openai"') && choice.includes('href="/account?with=github"'));
	const acct = accountPage({
		usage: {}, runs: [], more_runs: false, topics: [], confirmation: "X",
		identities: [{ provider: "google", label: "Google", since: "2026-11-01T00:00:00Z" }, { provider: "github", label: "GitHub", since: "2026-11-27T00:00:00Z" }],
		linkable: [{ id: "openai", label: "ChatGPT" }], linking: true,
	}, "c");
	assert.ok(acct.includes("Sign-in methods") && acct.includes("since 1 Nov 2026"));
	assert.ok(acct.includes('value="unlink"') && acct.includes('name="provider" value="github"'));
	assert.ok(acct.includes('value="link"') && acct.includes("Add sign-in with ChatGPT"));
	const single = accountPage({ usage: {}, runs: [], more_runs: false, topics: [], confirmation: "X", identities: [{ provider: "google", label: "Google", since: "" }], linkable: [], linking: true }, "c");
	assert.ok(!single.includes('value="unlink"')); // the only sign-in cannot be removed
});

test("terms: a new identity has not accepted; acceptance is recorded per version", async () => {
	const reg = new AccountRegistry(d1(), () => "2026-11-27T00:00:00.000Z");
	assert.equal(await reg.exists("github", "5"), false);
	assert.equal(await reg.termsAccepted("github", "5", "2026-11-27"), false);
	const owner = await reg.signIn("github", "5");
	assert.equal(await reg.termsAccepted("github", "5", "2026-11-27"), false); // created, not yet accepted
	await reg.acceptTerms(owner, "2026-11-27");
	assert.equal(await reg.termsAccepted("github", "5", "2026-11-27"), true);
	assert.equal(await reg.termsAccepted("github", "5", "2027-01-01"), false); // new version asks again
	await reg.link(owner, "google", "g5");
	assert.equal(await reg.termsAccepted("google", "g5", "2026-11-27"), true); // per account, not per sign-in
	assert.equal(await new AccountRegistry(null).termsAccepted("github", "5", "2026-11-27"), false);
});

test("terms page: required checkbox, versioned links, token in the form, decline without validation", async () => {
	const { termsPage, TERMS_VERSION } = await import("../src/google.ts");
	const page = termsPage({ token: 't"1', providerLabel: "GitHub", isNew: true });
	assert.ok(page.includes("Create your Aetherica account") && page.includes("You signed in with GitHub"));
	assert.ok(page.includes('name="agree" value="yes" required'));
	assert.ok(page.includes('href="/terms"') && page.includes('href="/privacy"') && page.includes(`version ${TERMS_VERSION}`));
	assert.ok(page.includes('value="t&#34;1"') && page.includes('action="/signup"'));
	assert.ok(page.includes('value="decline" formnovalidate'));
	assert.ok(termsPage({ token: "t", providerLabel: "Google", isNew: false }).includes("Review the updated terms"));
});

test("pages: one button per enabled sign-in method, a chooser, and sign-in methods on the account page", () => {
	const opts = [{ id: "google", label: "Google" }, { id: "github", label: "GitHub" }, { id: "openai", label: "ChatGPT" }];
	const consent = consentPage({ clientName: "Claude", clientDomain: "claude.ai", redirectHost: "claude.ai", redirectIsLoopback: false }, "h", opts);
	for (const o of opts) assert.ok(consent.includes(`name="provider" value="${o.id}"`), o.id);
	assert.ok(consent.includes("Continue with GitHub") && consent.includes("Continue with ChatGPT") && consent.includes('value="deny"'));
	const choice = signInChoicePage("Sign in to your account", "Use any sign-in method.", "/account", opts);
	assert.ok(choice.includes('href="/account?with=openai"') && choice.includes('href="/account?with=github"'));
	const acct = accountPage({
		usage: {}, runs: [], more_runs: false, topics: [], confirmation: "X",
		identities: [{ provider: "google", label: "Google", since: "2026-11-01T00:00:00Z" }, { provider: "github", label: "GitHub", since: "2026-11-27T00:00:00Z" }],
		linkable: [{ id: "openai", label: "ChatGPT" }], linking: true,
	}, "c");
	assert.ok(acct.includes("Sign-in methods") && acct.includes("since 1 Nov 2026"));
	assert.ok(acct.includes('value="unlink"') && acct.includes('name="provider" value="github"'));
	assert.ok(acct.includes('value="link"') && acct.includes("Add sign-in with ChatGPT"));
	const single = accountPage({ usage: {}, runs: [], more_runs: false, topics: [], confirmation: "X", identities: [{ provider: "google", label: "Google", since: "" }], linkable: [], linking: true }, "c");
	assert.ok(!single.includes('value="unlink"')); // the only sign-in cannot be removed
});
