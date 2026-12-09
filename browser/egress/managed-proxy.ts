/**
 * Connection-level egress boundary for the local Firefox/GeckoDriver provider.
 *
 * Firefox is configured to send every HTTP(S) request through this loopback forward proxy. The
 * proxy resolves the destination itself, refuses every answer that is not a globally routable IPv4
 * address, and then connects to the exact verified address. Because Firefox never resolves or
 * connects to the destination, DNS rebinding between a URL check and the connection cannot move
 * the connection to a private address.
 *
 * This is the enforceable boundary for browser navigation and browser-originated subresources in
 * the local provider. Provider-hosted engines (Hyperbrowser) still require an operator-run proxy
 * and host firewall outside this repository; code cannot enforce a network it does not control.
 */
import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { lookup as dnsLookup } from "node:dns/promises";
import { loadSharedSourcePolicy, type SharedSourcePolicy } from "../core/shared-policy.ts";

export type EgressResolver = (host: string) => Promise<string[]>;
export type EgressDial = (address: string, port: number) => Socket;

export interface ManagedEgressProxyOptions {
  /** Loopback listener host. Anything else is refused. */
  host?: string;
  resolver?: EgressResolver;
  dial?: EgressDial;
  resolveTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Optional refusal observer. It receives a generic reason and the requested authority, never credentials. */
  onRefused?: (reason: string, authority: string) => void;
}

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const HOP_BY_HOP = new Set([
  "connection", "proxy-connection", "keep-alive", "proxy-authorization", "proxy-authenticate",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
const DEFAULT_RESOLVE_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

export class EgressDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressDeniedError";
  }
}

export function isLoopbackHost(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function parseAuthority(authority: string): { host: string; port: number } {
  if (!authority) throw new EgressDeniedError("missing destination authority");
  let host: string;
  let portText: string;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) throw new EgressDeniedError("malformed IPv6 authority");
    host = authority.slice(1, end);
    if (!authority.slice(end + 1).startsWith(":")) throw new EgressDeniedError("missing destination port");
    portText = authority.slice(end + 2);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon <= 0) throw new EgressDeniedError("missing destination port");
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new EgressDeniedError("invalid destination port");
  return { host, port };
}

function filteredHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const output: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
    output[name] = value;
  }
  return output;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EgressDeniedError(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export class ManagedEgressProxy {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly shared: Promise<SharedSourcePolicy>;
  private readonly resolver: EgressResolver;
  private readonly dial: EgressDial;
  private readonly resolveTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly onRefused?: (reason: string, authority: string) => void;
  private listeningPort = 0;
  private readonly listenerHost: string;

  private constructor(options: ManagedEgressProxyOptions = {}) {
    const host = options.host ?? "127.0.0.1";
    if (!isLoopbackHost(host)) throw new EgressDeniedError("the managed egress proxy must listen on loopback");
    this.listenerHost = host;
    this.shared = loadSharedSourcePolicy();
    this.resolver = options.resolver ?? (async (name) => (await dnsLookup(name, { all: true, verbatim: true })).map((answer) => answer.address));
    this.dial = options.dial ?? ((address, port) => netConnect({ host: address, port, family: 4 }));
    this.resolveTimeoutMs = Math.max(100, Math.min(options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS, 60_000));
    this.connectTimeoutMs = Math.max(100, Math.min(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, 60_000));
    this.onRefused = options.onRefused;
    this.server = createServer((request, response) => { void this.forward(request, response); });
    this.server.on("connect", (request, socket, head) => { void this.tunnel(request, socket, head); });
    this.server.on("upgrade", (_request, socket) => { socket.destroy(); });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  static async start(options: ManagedEgressProxyOptions = {}): Promise<ManagedEgressProxy> {
    const proxy = new ManagedEgressProxy(options);
    await proxy.listen();
    return proxy;
  }

  get url(): string { return `http://${this.listenerHost}:${this.listeningPort}`; }
  get port(): number { return this.listeningPort; }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, this.listenerHost, () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") return reject(new EgressDeniedError("the managed egress proxy did not bind"));
        this.listeningPort = address.port;
        resolve();
      });
    });
  }

  /**
   * Authorize a destination and return every verified public IPv4 candidate. IPv6 answers are
   * ignored and never dialed. Reject the full lookup if any IPv4 answer is non-public, so a mixed
   * public/private DNS response cannot be used to hide an unsafe destination.
   */
  private async authorize(host: string, port: number): Promise<{ addresses: string[]; port: number }> {
    if (!ALLOWED_PORTS.has(port)) throw new EgressDeniedError("destination port is not permitted");
    const shared = await this.shared;
    const target = normalizedHost(host);
    if (!target) throw new EgressDeniedError("missing destination host");

    if (isIP(target)) {
      const v4 = shared.parseIPv4(target);
      if (v4) {
        const blocked = shared.blockedIPv4(v4);
        if (blocked) throw new EgressDeniedError(`destination is not public (${blocked})`);
        return { addresses: [target], port };
      }
      if (shared.parseIPv6(target)) throw new EgressDeniedError("IPv6 destinations are not permitted");
      throw new EgressDeniedError("invalid destination address");
    }

    const checked = shared.checkUrl(`http://${target}:${port}/`);
    if ("error" in checked) throw new EgressDeniedError(checked.error);
    if (checked.overlay) throw new EgressDeniedError("onion destinations require the Tor route");

    let addresses: string[];
    try {
      addresses = await withTimeout(this.resolver(target), this.resolveTimeoutMs, "destination resolution timed out");
    } catch (error) {
      if (error instanceof EgressDeniedError) throw error;
      throw new EgressDeniedError("destination could not be resolved");
    }
    if (!addresses.length) throw new EgressDeniedError("destination did not resolve");

    const publicIPv4: string[] = [];
    for (const address of addresses) {
      // Dual-stack names are common. Ignore AAAA records; all actual connections stay pinned to
      // a verified public A record, and IPv6-only destinations still fail closed below.
      if (shared.parseIPv6(address)) continue;
      const v4 = shared.parseIPv4(address);
      if (!v4) throw new EgressDeniedError("destination resolved to a non-IP address");
      const blocked = shared.blockedIPv4(v4);
      if (blocked) throw new EgressDeniedError(`destination resolves to a non-public address (${blocked})`);
      publicIPv4.push(address);
    }
    if (!publicIPv4.length) throw new EgressDeniedError("destination has no permitted public IPv4 address");
    return { addresses: [...new Set(publicIPv4)], port };
  }

  /** Try verified A records in resolver order. A failed IP never triggers a second DNS lookup. */
  private async connectPinned(target: { addresses: string[]; port: number }): Promise<Socket> {
    for (const address of target.addresses) {
      let candidate: Socket | undefined;
      try {
        const socket = this.dial(address, target.port);
        candidate = socket;
        await withTimeout(new Promise<void>((resolve, reject) => {
          const connected = () => { socket.off("error", failed); resolve(); };
          const failed = (error: Error) => { socket.off("connect", connected); reject(error); };
          socket.once("connect", connected);
          socket.once("error", failed);
        }), this.connectTimeoutMs, "destination connection timed out");
        return socket;
      } catch {
        // A timed-out socket could connect later. Destroy it before trying the next pinned IP.
        try { candidate?.destroy(); } catch { /* ignore cleanup errors */ }
      }
    }
    throw new EgressDeniedError("all verified destination addresses failed to connect");
  }

  private refuseResponse(response: ServerResponse, reason: string): void {
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    response.end(`Blocked by browser egress policy: ${reason}.\n`);
  }

  private refuseTunnel(socket: Duplex, reason: string): void {
    this.onRefused?.(reason, "CONNECT");
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }

  private async tunnel(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let target: { host: string; port: number };
    try { target = parseAuthority(request.url ?? ""); }
    catch (error) { this.refuseTunnel(socket, error instanceof Error ? error.message : "invalid authority"); return; }
    let pinned: { addresses: string[]; port: number };
    try { pinned = await this.authorize(target.host, target.port); }
    catch (error) { this.refuseTunnel(socket, error instanceof Error ? error.message : "destination refused"); return; }

    let upstream: Socket;
    try { upstream = await this.connectPinned(pinned); }
    catch { this.refuseTunnel(socket, "destination connection failed"); return; }

    socket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Aetherica-Browser-Egress\r\n\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
    const close = () => { socket.destroy(); upstream.destroy(); };
    socket.on("error", close);
    upstream.on("error", close);
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "CONNECT") { this.refuseResponse(response, "CONNECT must use the tunnel handler"); return; }
    if (request.method === "UPGRADE") { this.refuseResponse(response, "protocol upgrades are not permitted"); return; }
    const raw = request.url ?? "";
    if (!/^http:\/\//i.test(raw)) {
      this.refuseResponse(response, /^https:\/\//i.test(raw) ? "HTTPS requires CONNECT" : "proxy requests must use an absolute http URL");
      return;
    }
    let url: URL;
    try { url = new URL(raw); } catch { this.refuseResponse(response, "malformed destination URL"); return; }
    if (url.protocol !== "http:") { this.refuseResponse(response, "only http absolute-form requests are permitted"); return; }
    const port = Number(url.port || "80");
    let pinned: { addresses: string[]; port: number };
    try { pinned = await this.authorize(url.hostname, port); }
    catch (error) {
      const reason = error instanceof Error ? error.message : "destination refused";
      this.onRefused?.(reason, url.host);
      this.refuseResponse(response, reason);
      return;
    }

    const headers = filteredHeaders(request.headers);
    headers.host = url.host;
    let pinnedSocket: Socket;
    try { pinnedSocket = await this.connectPinned(pinned); }
    catch { this.refuseResponse(response, "destination connection failed"); return; }
    // An Agent whose only connection is the verified socket: http.request must not resolve or
    // connect to the host name again.
    const agent = new Agent({ keepAlive: false });
    agent.createConnection = (() => pinnedSocket) as typeof agent.createConnection;
    const outbound = httpRequest({
      host: url.hostname,
      port: pinned.port,
      method: request.method,
      path: url.pathname + url.search,
      headers,
      agent,
    }, (upstream) => {
      const responseHeaders = filteredHeaders(upstream.headers);
      response.writeHead(upstream.statusCode ?? 502, upstream.statusMessage, responseHeaders);
      upstream.pipe(response);
      upstream.on("error", () => response.destroy());
    });
    outbound.on("error", () => {
      pinnedSocket.destroy();
      if (!response.headersSent) this.refuseResponse(response, "destination connection failed");
      else response.destroy();
    });
    request.on("error", () => { outbound.destroy(); pinnedSocket.destroy(); });
    response.on("close", () => { outbound.destroy(); pinnedSocket.destroy(); });
    request.pipe(outbound);
  }
}
