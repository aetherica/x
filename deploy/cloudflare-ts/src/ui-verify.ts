// MCP Apps view (io.modelcontextprotocol/ui, spec 2026-01-26) for rigorx_verify_claim: one card in
// the chat showing the verdict, the claim next to the passage found on the page, and where it came
// from. Buttons: open the page with the passage highlighted (ui/open-link), ask the assistant to show
// it in its own browser when it has one (ui/message), and check again now (tools/call).
// No external resources (default CSP: connect-src 'none'); every page-derived string is set with
// textContent, never as HTML.

export const VERIFY_CARD_URI = "ui://aetherica/verify-claim/v1.0.3";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

export const VERIFY_CARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Aetherica claim check</title>
<style>
:root { color-scheme: light dark;
  --bg: var(--color-background-primary, Canvas); --fg: var(--color-text-primary, CanvasText);
  --muted: var(--color-text-secondary, color-mix(in srgb, CanvasText 62%, transparent));
  --line: var(--color-border-primary, color-mix(in srgb, CanvasText 16%, transparent));
  --ok-bg: color-mix(in srgb, #1f7a4d 12%, transparent);
  --no: light-dark(#8a5100, #f0b45a); --no-bg: color-mix(in srgb, #c27800 16%, transparent);
  --ok: light-dark(#1f7a4d, #5fd39a);
  --mark: color-mix(in srgb, #f2c94c 45%, transparent);
  --radius: var(--border-radius-lg, 12px);
  font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans Bengali", sans-serif); }
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; color: var(--fg); }
.card { border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; background: var(--bg); max-width: 720px; }
.top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.badge { font-weight: 650; font-size: 14px; padding: 4px 10px; border-radius: 999px; }
.badge.ok { color: var(--ok); background: var(--ok-bg); }
.badge.no { color: var(--no); background: var(--no-bg); }
.when { color: var(--muted); font-size: 12px; margin-left: auto; }
.label { font-size: 11px; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); margin: 14px 0 4px; }
.claim { font-size: 15px; line-height: 1.45; margin: 0; }
.passage { margin: 0; font-size: 14px; line-height: 1.55; border-left: 3px solid var(--line); padding: 2px 0 2px 10px; }
.passage mark { background: var(--mark); color: inherit; padding: 0 1px; border-radius: 2px; }
.ctx { color: var(--muted); }
.src { font-size: 13px; line-height: 1.4; word-break: break-word; }
.src .host { font-weight: 600; }
.reason { font-size: 13px; line-height: 1.45; margin: 10px 0 0; }
.note { font-size: 12px; color: var(--muted); line-height: 1.45; margin: 12px 0 0; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 14px; }
button { font: inherit; font-size: 13px; padding: 7px 12px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
button:disabled { opacity: .55; cursor: default; }
details { margin-top: 10px; font-size: 12px; color: var(--muted); }
details code { font-size: 11px; word-break: break-all; }
.status { font-size: 12px; color: var(--muted); min-height: 1em; margin-top: 8px; }
.hidden { display: none; }
</style>
</head>
<body>
<div class="card" id="card">
  <div class="top"><span class="badge no" id="badge">Checking…</span><span class="when" id="when"></span></div>
  <div class="label">Claim</div>
  <p class="claim" id="claim"></p>
  <div class="label" id="passageLabel">Passage on the page</div>
  <p class="passage" id="passage"></p>
  <div class="label">Source</div>
  <div class="src" id="src"></div>
  <p class="reason hidden" id="reason"></p>
  <div class="actions">
    <button class="primary hidden" id="open">Open source, passage highlighted</button>
    <button id="show" class="hidden">Show me in the browser</button>
    <button id="again" class="hidden">Check again now</button>
  </div>
  <div class="status" id="status" role="status" aria-live="polite"></div>
  <p class="note" id="note"></p>
  <details id="details" class="hidden"><summary>Evidence details</summary><div id="ev"></div></details>
</div>
<script>
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  let nextId = 1;
  const pending = new Map();
  let last = null; // last structuredContent
  let args = null; // claim, url, quote

  function send(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      setTimeout(() => { if (pending.delete(id)) reject(new Error("no answer from the host")); }, 60000);
    });
  }
  function notify(method, params) { send({ jsonrpc: "2.0", method, params }); }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const m = event.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && pending.has(m.id) && !m.method) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || "request failed")); else p.resolve(m.result);
      return;
    }
    if (m.method === "ui/notifications/tool-input") { const a = m.params && m.params.arguments; if (a) { args = { claim: a.claim, url: a.url, quote: a.quote }; preview(); } }
    else if (m.method === "ui/notifications/tool-result") renderResult(m.params);
    else if (m.method === "ui/notifications/tool-cancelled") setStatus("The check was cancelled.");
    else if (m.method === "ui/notifications/host-context-changed") applyTheme(m.params);
    else if (m.method === "ui/resource-teardown" && m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "ping" && m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
  });

  function applyTheme(ctx) {
    const vars = ctx && ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") for (const [k, v] of Object.entries(vars)) if (/^--[a-z0-9-]+$/i.test(k) && typeof v === "string") document.documentElement.style.setProperty(k, v);
    if (ctx && (ctx.theme === "dark" || ctx.theme === "light")) document.documentElement.style.colorScheme = ctx.theme;
  }
  function setStatus(t) { $("status").textContent = t || ""; }
  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\\./, ""); } catch { return u || ""; } }
  // Only a web address is ever handed to the host to open: never javascript:, data: or file:.
  function webUrl(u) { try { const p = new URL(String(u)); return p.protocol === "http:" || p.protocol === "https:" ? p.href : null; } catch { return null; } }
  function show(id, on) { $(id).classList.toggle("hidden", !on); }

  function preview() {
    if (!args) return;
    $("claim").textContent = args.claim || "";
    $("passage").textContent = args.quote ? "“" + args.quote + "”" : "";
    $("src").textContent = args.url || "";
  }

  function renderResult(result) {
    const r = result && result.structuredContent;
    if (!r || !r.verdict) {
      const text = result && result.content && result.content[0] && result.content[0].text;
      $("badge").textContent = "Could not check"; $("badge").className = "badge no";
      $("reason").textContent = text || "The check did not return a result."; show("reason", true);
      show("again", !!args);
      return;
    }
    last = r;
    args = { claim: r.claim, url: r.source && r.source.url, quote: r.quote };
    const ok = r.verdict === "VERIFIED";
    $("badge").textContent = ok ? "✓ Exact quote found (claim not verified)" : "Quote not confirmed";
    $("badge").className = "badge " + (ok ? "ok" : "no");
    const at = r.source && r.source.checked_at ? new Date(r.source.checked_at) : null;
    $("when").textContent = at && !isNaN(at) ? "checked " + at.toLocaleString() : "";
    $("claim").textContent = r.claim || "";

    const p = $("passage"); p.textContent = "";
    if (ok && r.context) {
      $("passageLabel").textContent = "Found on the page, word for word";
      const b = document.createElement("span"); b.className = "ctx"; b.textContent = r.context.before ? "…" + r.context.before + " " : "";
      const mk = document.createElement("mark"); mk.textContent = r.context.match || r.quote;
      const a = document.createElement("span"); a.className = "ctx"; a.textContent = r.context.after ? " " + r.context.after.replace(/[.…]+$/, "") + "…" : "";
      p.append(b, mk, a);
    } else {
      $("passageLabel").textContent = "Passage the answer relies on (not confirmed)";
      p.textContent = "“" + (r.quote || "") + "”";
    }

    const s = r.source || {};
    const src = $("src"); src.textContent = "";
    const h = document.createElement("span"); h.className = "host"; h.textContent = s.site_name || hostOf(s.final_url || s.url);
    src.append(h);
    if (s.title) src.append(document.createTextNode(" · " + s.title));
    if (s.published) src.append(document.createTextNode(" · " + s.published));
    src.append(document.createElement("br"), document.createTextNode(s.final_url || s.url || ""));

    const sentence = (t) => { t = String(t || "").trim(); if (!t) return ""; t = t[0].toUpperCase() + t.slice(1); return /[.!?]$/.test(t) ? t : t + "."; };
    const reason = ok ? "" : [sentence(r.reason), sentence(r.hint)].filter(Boolean).join(" ");
    $("reason").textContent = reason; show("reason", !!reason);
    $("note").textContent = ok
      ? "This page contains the quoted passage. This check does not establish that the passage logically supports the claim or that the claim is true."
      : "Treat the claim as unconfirmed until a source that contains it is found.";

    show("open", !!webUrl(r.open_url || s.final_url || s.url));
    $("open").textContent = ok ? "Open source, passage highlighted" : "Open the page";
    show("show", !!webUrl((r.open_url) || s.final_url || s.url || (args && args.url)));
    show("again", true);

    const ev = $("ev"); ev.textContent = "";
    const rows = [["Status", s.status], ["Type", s.content_type], ["SHA-256", s.sha256], ["Bytes", s.bytes], ["Redirects", (s.redirects || []).join(" → ") || "none"], ["Result code", r.code]];
    for (const [k, v] of rows) { const d = document.createElement("div"); const c = document.createElement("code"); c.textContent = v === null || v === undefined ? "–" : String(v); d.append(document.createTextNode(k + ": "), c); ev.append(d); }
    show("details", true);
    setStatus("");
  }

  $("open").addEventListener("click", async () => {
    const url = webUrl((last && (last.open_url || (last.source && (last.source.final_url || last.source.url)))) || (args && args.url));
    if (!url) { setStatus("There is no web address to open for this check."); return; }
    try { await request("ui/open-link", { url }); } catch (e) { setStatus("The app did not open the link: " + e.message); }
  });
  $("show").addEventListener("click", async () => {
    if (!args) return;
    const url = webUrl((last && last.open_url) || args.url);
    if (!url) { setStatus("There is no web address to open for this check."); return; }
    const text = "Please open " + url + " in your browser and show me where the page says: \\"" + args.quote + "\\". This is the source for the claim: " + args.claim;
    try { await request("ui/message", { role: "user", content: { type: "text", text } }); setStatus("Asked the assistant to open it."); }
    catch (e) { setStatus("This app cannot do that here; use \\u201cOpen source\\u201d instead."); }
  });
  $("again").addEventListener("click", async () => {
    if (!args) return;
    $("again").disabled = true; setStatus("Checking the source again…");
    try { renderResult(await request("tools/call", { name: "rigorx_verify_claim", arguments: args })); }
    catch (e) { setStatus("Could not check again: " + e.message); }
    finally { $("again").disabled = false; }
  });

  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => { const r = document.documentElement.getBoundingClientRect(); notify("ui/notifications/size-changed", { width: Math.ceil(r.width), height: Math.ceil(r.height) }); }).observe(document.body);
  }

  request("ui/initialize", { appInfo: { name: "aetherica-verify-claim", version: "1.0.3" }, appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "2026-01-26" })
    .then((res) => { applyTheme(res && res.hostContext); notify("ui/notifications/initialized", {}); })
    .catch(() => { notify("ui/notifications/initialized", {}); });
})();
</script>
</body>
</html>`;
