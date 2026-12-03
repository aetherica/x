import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, connect as netConnect, type Server as NetServer, type Socket } from "node:net";
import { once } from "node:events";
import { ManagedEgressProxy } from "./managed-proxy.ts";

const PUBLIC = "93.184.216.34";

async function listen(server: HttpServer | NetServer, host = "127.0.0.1"): Promise<number> {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return address.port;
}

async function close(server: HttpServer | NetServer): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function proxyRequest(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      method: options.method ?? "GET",
      path,
      headers: options.headers ?? {},
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

function connectTunnel(port: number, authority: string): Promise<{ status: number; socket: Socket; remainder: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      socket.off("data", onData);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(buffer)?.[1] ?? 0);
      const remainder = buffer.slice(buffer.indexOf("\r\n\r\n") + 4);
      resolve({ status, socket, remainder });
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
  });
}

async function upstreamHttp(handler: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer(handler);
  const port = await listen(server);
  return { server, port };
}

test("managed proxy allows a public IPv4 destination and connects to the verified address, not a second lookup", async () => {
  let upstreamHits = 0;
  let upstreamHost = "";
  let upstreamPath = "";
  let upstreamProxyAuth = "";
  const upstream = await upstreamHttp((request, response) => {
    upstreamHits++;
    upstreamHost = request.headers.host ?? "";
    upstreamPath = request.url ?? "";
    upstreamProxyAuth = String(request.headers["proxy-authorization"] ?? "");
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("public-ok");
  });
  const dials: Array<{ address: string; port: number }> = [];
  let resolveCalls = 0;
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => { resolveCalls++; return [PUBLIC]; },
    dial: (address, port) => { dials.push({ address, port }); return netConnect({ host: "127.0.0.1", port: upstream.port }); },
  });
  try {
    const result = await proxyRequest(proxy.port, "http://public.example/hello?q=1", {
      headers: { host: "public.example", "proxy-authorization": "Basic must-not-leak" },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body, "public-ok");
    assert.equal(resolveCalls, 1);
    assert.deepEqual(dials, [{ address: PUBLIC, port: 80 }]);
    assert.equal(upstreamHits, 1);
    assert.equal(upstreamHost, "public.example");
    assert.equal(upstreamPath, "/hello?q=1");
    assert.equal(upstreamProxyAuth, "");
  } finally {
    await proxy.close();
    await close(upstream.server);
  }
});

test("managed proxy forwards request bodies and method", async () => {
  let received = "";
  const upstream = await upstreamHttp((request, response) => {
    request.on("data", (chunk: Buffer) => { received += chunk.toString(); });
    request.on("end", () => { response.writeHead(201, { "content-type": "text/plain" }); response.end("created"); });
  });
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => [PUBLIC],
    dial: () => netConnect({ host: "127.0.0.1", port: upstream.port }),
  });
  try {
    const result = await proxyRequest(proxy.port, "http://public.example/submit", { method: "POST", body: "payload" });
    assert.equal(result.status, 201);
    assert.equal(received, "payload");
  } finally {
    await proxy.close();
    await close(upstream.server);
  }
});

test("managed proxy CONNECT allows a public destination and tunnels bytes to the pinned address", async () => {
  const upstream = createTcpServer((socket) => { socket.pipe(socket); });
  const port = await listen(upstream);
  const dials: Array<{ address: string; port: number }> = [];
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => [PUBLIC],
    dial: (address, targetPort) => { dials.push({ address, port: targetPort }); return netConnect({ host: "127.0.0.1", port }); },
  });
  try {
    const tunnel = await connectTunnel(proxy.port, "public.example:443");
    assert.equal(tunnel.status, 200);
    tunnel.socket.write("ping");
    const echoed = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("tunnel did not echo")), 2_000);
      tunnel.socket.once("data", (chunk) => { clearTimeout(timer); resolve(chunk.toString()); });
    });
    assert.equal(echoed, "ping");
    assert.deepEqual(dials, [{ address: PUBLIC, port: 443 }]);
    tunnel.socket.destroy();
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

test("managed proxy denies every non-public IPv4 range and all IPv6 at the connection boundary", async () => {
  const blocked = [
    "127.0.0.1", "10.0.0.1", "10.255.255.254", "172.16.0.1", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "192.0.0.1", "198.18.0.1", "224.0.0.1", "240.0.0.1",
    "::1", "fe80::1", "fc00::1", "fd00::1", "2606:4700:4700::1111",
  ];
  for (const address of blocked) {
    let dials = 0;
    const refusals: string[] = [];
    const proxy = await ManagedEgressProxy.start({
      resolver: async () => [address],
      dial: () => { dials++; throw new Error("must not dial"); },
      onRefused: (reason) => { refusals.push(reason); },
    });
    try {
      const result = await proxyRequest(proxy.port, "http://public-looking.example/");
      assert.equal(result.status, 403, `${address} must be refused`);
      assert.equal(dials, 0, `${address} must not reach a dial`);
      assert.equal(refusals.length, 1);
    } finally { await proxy.close(); }
  }
});

test("managed proxy denies private and IPv6 IP literals before DNS", async () => {
  let resolverCalls = 0;
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => { resolverCalls++; return [PUBLIC]; },
    dial: () => { throw new Error("must not dial"); },
  });
  try {
    for (const target of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[2606:4700:4700::1111]/"]) {
      const result = await proxyRequest(proxy.port, target);
      assert.equal(result.status, 403, `${target} must be refused`);
    }
    assert.equal(resolverCalls, 0);
  } finally { await proxy.close(); }
});

test("managed proxy fails closed on empty, error, non-IP, mixed public/private and IPv6 DNS answers", async () => {
  const cases: Array<() => Promise<string[]>> = [
    async () => [],
    async () => { throw new Error("dns down"); },
    async () => ["not-an-address"],
    async () => [PUBLIC, "10.0.0.1"],
    async () => [PUBLIC, "2606:4700:4700::1111"],
  ];
  for (const resolver of cases) {
    let dials = 0;
    const proxy = await ManagedEgressProxy.start({ resolver, dial: () => { dials++; throw new Error("must not dial"); } });
    try {
      const result = await proxyRequest(proxy.port, "http://public.example/");
      assert.equal(result.status, 403);
      assert.equal(dials, 0);
    } finally { await proxy.close(); }
  }
});

test("DNS rebinding: a host that changes from public to private is refused on the second connection", async () => {
  let calls = 0;
  const dials: string[] = [];
  const upstream = await upstreamHttp((_request, response) => { response.writeHead(200); response.end("ok"); });
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => { calls++; return calls === 1 ? [PUBLIC] : ["127.0.0.1"]; },
    dial: (address) => { dials.push(address); return netConnect({ host: "127.0.0.1", port: upstream.port }); },
  });
  try {
    const first = await proxyRequest(proxy.port, "http://rebind.example/one");
    assert.equal(first.status, 200);
    const second = await proxyRequest(proxy.port, "http://rebind.example/two");
    assert.equal(second.status, 403);
    assert.equal(calls, 2);
    assert.deepEqual(dials, [PUBLIC]);
  } finally {
    await proxy.close();
    await close(upstream.server);
  }
});

test("redirect escape: a public response pointing at a private destination is refused when the browser follows it", async () => {
  let hits = 0;
  const upstream = await upstreamHttp((_request, response) => {
    hits++;
    response.writeHead(302, { location: "http://127.0.0.1/secret" });
    response.end();
  });
  let dials = 0;
  const proxy = await ManagedEgressProxy.start({
    resolver: async () => [PUBLIC],
    dial: () => { dials++; return netConnect({ host: "127.0.0.1", port: upstream.port }); },
  });
  try {
    const redirect = await proxyRequest(proxy.port, "http://public.example/start");
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, "http://127.0.0.1/secret");
    const escaped = await proxyRequest(proxy.port, "http://127.0.0.1/secret");
    assert.equal(escaped.status, 403);
    assert.equal(hits, 1);
    assert.equal(dials, 1);
  } finally {
    await proxy.close();
    await close(upstream.server);
  }
});

test("managed proxy refuses CONNECT to private, link-local, metadata and IPv6 destinations", async () => {
  const proxy = await ManagedEgressProxy.start({ resolver: async () => [PUBLIC], dial: () => { throw new Error("must not dial"); } });
  try {
    for (const authority of ["127.0.0.1:443", "10.0.0.1:443", "169.254.169.254:443", "[::1]:443", "public.example:22", "public.example"]) {
      const tunnel = await connectTunnel(proxy.port, authority);
      assert.equal(tunnel.status, 403, `${authority} must be refused`);
      tunnel.socket.destroy();
    }
  } finally { await proxy.close(); }
});

test("managed proxy refuses origin-form, HTTPS absolute-form and unsupported schemes", async () => {
  const proxy = await ManagedEgressProxy.start({ resolver: async () => [PUBLIC], dial: () => { throw new Error("must not dial"); } });
  try {
    for (const path of ["/relative", "https://public.example/", "ftp://public.example/file"]) {
      const result = await proxyRequest(proxy.port, path);
      assert.equal(result.status, 403, `${path} must be refused`);
    }
  } finally { await proxy.close(); }
});

test("managed proxy requires a loopback listener", async () => {
  await assert.rejects(() => ManagedEgressProxy.start({ host: "0.0.0.0" }), /loopback/);
});
