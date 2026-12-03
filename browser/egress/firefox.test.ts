import test from "node:test";
import assert from "node:assert/strict";
import { firefoxManagedProxyPrefs, firefoxTorPrefs, parseManagedProxyUrl } from "./firefox.ts";

test("managed proxy preferences make the loopback proxy mandatory for every protocol", () => {
  const prefs = firefoxManagedProxyPrefs({ host: "127.0.0.1", port: 43123 });
  assert.equal(prefs["network.proxy.type"], 1);
  assert.equal(prefs["network.proxy.http"], "127.0.0.1");
  assert.equal(prefs["network.proxy.http_port"], 43123);
  assert.equal(prefs["network.proxy.ssl"], "127.0.0.1");
  assert.equal(prefs["network.proxy.ssl_port"], 43123);
  assert.equal(prefs["network.proxy.ftp"], "127.0.0.1");
  assert.equal(prefs["network.proxy.ftp_port"], 43123);
  assert.equal(prefs["network.proxy.share_proxies"], true);
  assert.equal(prefs["network.proxy.no_proxies_on"], "");
  assert.equal(prefs["network.proxy.failover_direct"], false);
  // Without this Firefox bypasses the proxy for localhost, which is a direct connection path.
  assert.equal(prefs["network.proxy.allow_hijacking_localhost"], true);
  // Paths outside the proxy: HTTP/3 QUIC, WebRTC, DNS prefetch and speculative connections.
  assert.equal(prefs["network.http.http3.enable"], false);
  assert.equal(prefs["media.peerconnection.enabled"], false);
  assert.equal(prefs["network.dns.disablePrefetch"], true);
  assert.equal(prefs["network.http.speculative-parallel-limit"], 0);
  assert.equal(prefs["browser.urlbar.speculativeConnect.enabled"], false);
  assert.equal(prefs["network.trr.mode"], 5);
});

test("Tor preferences are SOCKS5h-only with remote DNS and no direct fallback", () => {
  const prefs = firefoxTorPrefs({ host: "127.0.0.1", port: 9050 });
  assert.equal(prefs["network.proxy.type"], 1);
  assert.equal(prefs["network.proxy.socks"], "127.0.0.1");
  assert.equal(prefs["network.proxy.socks_port"], 9050);
  assert.equal(prefs["network.proxy.socks_version"], 5);
  assert.equal(prefs["network.proxy.socks_remote_dns"], true);
  assert.equal(prefs["network.proxy.no_proxies_on"], "");
  assert.equal(prefs["network.proxy.failover_direct"], false);
  assert.equal(prefs["network.proxy.allow_hijacking_localhost"], true);
  assert.equal(prefs["network.http.http3.enable"], false);
});

test("managed proxy URL parsing accepts only a loopback http listener", () => {
  assert.deepEqual(parseManagedProxyUrl("http://127.0.0.1:43123"), { host: "127.0.0.1", port: 43123 });
  assert.deepEqual(parseManagedProxyUrl("http://localhost:8080/"), { host: "localhost", port: 8080 });
  for (const bad of [
    "https://127.0.0.1:43123",
    "http://0.0.0.0:43123",
    "http://10.0.0.5:43123",
    "http://user:pass@127.0.0.1:43123",
    "http://127.0.0.1:43123/path",
    "http://127.0.0.1:43123?x=1",
  ]) {
    assert.throws(() => parseManagedProxyUrl(bad), /loopback|http:\/\/|credentials|path/i, bad);
  }
  assert.throws(() => firefoxManagedProxyPrefs({ host: "10.0.0.5", port: 1 }), /loopback/);
  assert.throws(() => firefoxTorPrefs({ host: "10.0.0.5", port: 1 }), /loopback/);
});
