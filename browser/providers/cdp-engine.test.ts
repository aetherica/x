import test from "node:test";
import assert from "node:assert/strict";
import type { Browser, Page } from "playwright-core";
import type { DiscoveryLayer } from "../core/types.ts";
import { CdpBrowserEngine } from "./cdp-engine.ts";

class FakePage {
  current = "about:blank";
  body = "A safe page";
  pageTitle = "Test page";
  gotos: string[] = [];
  closed = false;
  routeHandler: ((route: unknown) => Promise<void>) | null = null;

  async route(_pattern: string, handler: (route: unknown) => Promise<void>) { this.routeHandler = handler; }
  async goto(url: string) { this.current = url; this.gotos.push(url); }
  locator(_selector: string) {
    const locator = {
      innerText: async () => this.body,
      first: () => locator,
      evaluate: async () => ({ tag: "DIV", type: "", role: "" }),
    };
    return locator;
  }
  async title() { return this.pageTitle; }
  async content() { return `<html><head><title>${this.pageTitle}</title></head><body>${this.body}</body></html>`; }
  isClosed() { return this.closed; }
  url() { return this.current; }
}

class FakeBrowser {
  connected = true;
  readonly page: FakePage;
  constructor(page: FakePage) { this.page = page; }
  isConnected() { return this.connected; }
  contexts() { return [{ pages: () => [this.page], newPage: async () => this.page }]; }
  async close() { this.connected = false; }
}

interface SetupOptions {
  body?: string;
  robots?: (url: string) => Response | Promise<Response>;
}

function setup(options: SetupOptions = {}) {
  const page = new FakePage();
  if (options.body !== undefined) page.body = options.body;
  const browser = new FakeBrowser(page);
  const requests: string[] = [];
  const sleeps: number[] = [];
  let now = 0;
  const engine = new CdpBrowserEngine("wss://provider.example/cdp", {
    connectOverCDP: async () => browser as unknown as Browser,
    fetch: async (input) => {
      const url = String(input);
      requests.push(url);
      return options.robots ? options.robots(url) : new Response("", { status: 404 });
    },
    checkUrl: async (raw) => ({ ok: true, url: new URL(raw) }),
    classify: async () => "DL01" as DiscoveryLayer,
    injectionSignals: async () => [],
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
  });
  return { engine, page, browser, requests, sleeps, advance: (ms: number) => { now += ms; }, now: () => now };
}

test("the CDP engine enforces robots.txt before navigation and fails closed on server errors", async () => {
  const blocked = setup({ robots: () => new Response("User-agent: *\nDisallow: /blocked\n", { status: 200 }) });
  const disallowed = await blocked.engine.open({ url: "https://example.com/blocked" });
  assert.equal(disallowed.status, "BLOCKED");
  assert.match(disallowed.message!, /robots\.txt disallows/);
  assert.equal(blocked.page.gotos.length, 0);
  assert.ok(blocked.requests.some(url => url === "https://example.com/robots.txt"));

  const allowed = await blocked.engine.open({ url: "https://example.com/allowed" });
  assert.equal(allowed.status, "OK");
  assert.deepEqual(blocked.page.gotos, ["https://example.com/allowed"]);

  const failed = setup({ robots: () => new Response("unavailable", { status: 503 }) });
  const serverError = await failed.engine.open({ url: "https://example.com/page" });
  assert.equal(serverError.status, "BLOCKED");
  assert.match(serverError.message!, /robots\.txt server error/);
  assert.equal(failed.page.gotos.length, 0);

  const missing = setup({ robots: () => new Response("", { status: 404 }) });
  assert.equal((await missing.engine.open({ url: "https://example.com/page" })).status, "OK");
});

test("the CDP engine paces same-origin navigation by at least one second", async () => {
  const { engine, sleeps, advance } = setup();
  assert.equal((await engine.open({ url: "https://example.com/a" })).status, "OK");
  assert.deepEqual(sleeps, []);
  assert.equal((await engine.open({ url: "https://example.com/b" })).status, "OK");
  assert.deepEqual(sleeps, [1000]);
  advance(1000);
  assert.equal((await engine.open({ url: "https://example.com/c" })).status, "OK");
  assert.deepEqual(sleeps, [1000], "no pacing delay once a second has elapsed");
  assert.equal((await engine.open({ url: "https://other.example/a" })).status, "OK");
  assert.deepEqual(sleeps, [1000], "a different origin is paced independently");
});

test("the CDP engine caps each site/path prefix at 20 pages", async () => {
  const { engine, page } = setup();
  for (let index = 0; index < 20; index++) {
    const opened = await engine.open({ url: `https://example.com/docs/page-${index}` });
    assert.equal(opened.status, "OK", `page ${index}`);
  }
  const capped = await engine.open({ url: "https://example.com/docs/page-20" });
  assert.equal(capped.status, "BLOCKED");
  assert.match(capped.message!, /Page limit reached/);
  assert.equal(page.gotos.length, 20);
  assert.equal((await engine.open({ url: "https://example.com/other/page" })).status, "OK");
});

test("the CDP engine returns NEEDS_HUMAN for CAPTCHA, login and paywall pages", async () => {
  for (const [body, message] of [
    ["Verify you are human", /Human verification/],
    ["Sign in to continue", /Authentication required/],
    ["Subscribe to continue reading", /paywall circumvention/],
  ] as const) {
    const { engine } = setup({ body });
    const opened = await engine.open({ url: "https://example.com/gated" });
    assert.equal(opened.status, "NEEDS_HUMAN", body);
    assert.match(opened.message!, message);
  }
});

test("the CDP engine also refuses a login challenge found on read", async () => {
  const { engine } = setup({ body: "Sign in to continue" });
  await engine.open({ url: "https://example.com/page" });
  const read = await engine.read();
  assert.equal(read.status, "NEEDS_HUMAN");
  assert.match(read.message!, /Authentication required/);
});
