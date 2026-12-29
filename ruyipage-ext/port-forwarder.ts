/**
 * TCP/HTTP port forwarder exposing RuyiPage Firefox's loopback-only BiDi port
 * to LAN clients.
 *
 * Firefox Remote Agent only listens on 127.0.0.1:<debug_port> and rejects
 * requests whose HTTP `Host` header is not localhost/127.0.0.1. Binding
 * 0.0.0.0:<debug_port> also conflicts with Firefox's own 127.0.0.1:<debug_port>
 * socket. Each forwarder therefore binds a concrete LAN IPv4 address, rewrites
 * only the first HTTP request's `Host` header at the Buffer/latin1 boundary,
 * and then pipes raw bytes bidirectionally (preserving WebSocket binary frames).
 */
import dgram from "node:dgram";
import net from "node:net";
import os from "node:os";

const DEFAULT_HEADER_SCAN_TIMEOUT_MS = 2000;
const MAX_HEADER_SCAN_BYTES = 65536;
const DEFAULT_PORT_RANGE = { start: 15000, end: 19999 } as const;
const RETRYABLE_PORT_BIND_ERRORS = new Set(["EADDRINUSE", "EACCES"]);
const HTTP_REQUEST_LINE_RE = /^[A-Z]+ +[^ ]+ +HTTP\/1\.[01]$/;
const VIRTUAL_IFACE_RE =
  /vethernet|wsl|docker|vmware|virtualbox|vbox|utun|tailscale|zerotier|tun|tap|wg|loopback|hyper-v|bridge/i;

let configuredPublicHost: string | null = null;
let cachedUdpLanIp: string | null = null;
let udpProbeInFlight = false;

export interface PortForwarderOptions {
  listenHost: string;
  listenPort: number;
  targetHost?: string;
  targetPort: number;
  headerScanTimeoutMs?: number;
}

export interface RuyipageForwardTarget {
  listenHost: string;
  publicHost: string;
}

export interface RuyipageForwardEndpoint {
  listenHost: string;
  publicHost: string;
  port: number;
  targetPort: number;
}

export interface EnsureForwardOptions {
  portRange?: { start: number; end: number };
  reservedPorts?: Set<number>;
}

function isUsableLanIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  if (ip.startsWith("127.")) return false;
  if (ip.startsWith("169.254.")) return false;
  if (ip.startsWith("198.18.") || ip.startsWith("198.19.")) return false;
  return true;
}

function startUdpRouteProbe(): void {
  if (udpProbeInFlight) return;
  udpProbeInFlight = true;
  try {
    const sock = dgram.createSocket("udp4");
    sock.unref();
    const finish = () => {
      udpProbeInFlight = false;
      try {
        sock.close();
      } catch {
        /* ignore */
      }
    };
    sock.once("error", finish);
    sock.connect(80, "8.8.8.8", () => {
      try {
        const addr = sock.address();
        if (addr && typeof addr.address === "string" && isUsableLanIpv4(addr.address)) {
          cachedUdpLanIp = addr.address;
        }
      } catch {
        /* ignore */
      } finally {
        finish();
      }
    });
  } catch {
    udpProbeInFlight = false;
  }
}

export function isLoopbackHostname(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.startsWith("::ffff:")) {
    const mapped = h.slice(7);
    if (net.isIPv4(mapped) && mapped.startsWith("127.")) return true;
  }
  return net.isIPv4(h) && h.startsWith("127.");
}

export function normalizePublicHost(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  let trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.includes(":")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed || null;
}

export function setRuyipagePublicHost(host: string | null | undefined): void {
  configuredPublicHost = normalizePublicHost(host);
}

export function isLocalIpv4(host: string): boolean {
  if (!net.isIPv4(host)) return false;
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && info.address === host) return true;
    }
  }
  return false;
}

function ipv4Priority(ip: string): number {
  if (ip.startsWith("192.168.")) return 1;
  if (ip.startsWith("10.")) return 2;
  if (ip.startsWith("172.")) {
    const second = Number(ip.split(".")[1]);
    if (second >= 16 && second <= 31) return 3;
  }
  return 4;
}

export function detectLanIpv4(): string | null {
  if (cachedUdpLanIp && isUsableLanIpv4(cachedUdpLanIp) && isLocalIpv4(cachedUdpLanIp)) {
    return cachedUdpLanIp;
  }
  cachedUdpLanIp = null;
  startUdpRouteProbe();
  const ifaces = os.networkInterfaces();
  let bestIp: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || VIRTUAL_IFACE_RE.test(name)) continue;
    for (const info of list) {
      if (info.internal || info.family !== "IPv4") continue;
      if (!isUsableLanIpv4(info.address)) continue;
      const rank = ipv4Priority(info.address);
      if (rank < bestRank) {
        bestRank = rank;
        bestIp = info.address;
      }
    }
  }
  return bestIp;
}

export function resolveRuyipageForwardTarget(
  requestHost: string | null | undefined,
  opts?: {
    configured?: string | null;
    env?: NodeJS.ProcessEnv;
    detectLan?: () => string | null;
    isLocalIp?: (host: string) => boolean;
  },
): RuyipageForwardTarget | null {
  const reqHost = normalizePublicHost(requestHost);
  if (!reqHost || isLoopbackHostname(reqHost)) {
    return null;
  }

  const isLocal = opts?.isLocalIp ?? isLocalIpv4;
  const detectLan = opts?.detectLan ?? detectLanIpv4;
  const env = opts?.env ?? process.env;
  const rawConfigured =
    opts?.configured !== undefined
      ? opts.configured
      : (configuredPublicHost ?? env.ALIASMODE_PUBLIC_HOST);
  const cfg = normalizePublicHost(rawConfigured);

  if (cfg) {
    if (isLoopbackHostname(cfg)) {
      return null;
    }
    if (cfg === "0.0.0.0" || cfg === "::" || cfg === "*") {
      if (isLocal(reqHost)) {
        return { listenHost: reqHost, publicHost: reqHost };
      }
      const lan = detectLan();
      return lan ? { listenHost: lan, publicHost: lan } : null;
    }
    const publicHost = cfg;
    const listenHost = isLocal(cfg)
      ? cfg
      : (isLocal(reqHost) ? reqHost : detectLan());
    if (!listenHost) {
      console.warn(
        `[ruyipage-ext] cannot resolve local bind IPv4 for public host ${publicHost}`,
      );
      return null;
    }
    return { listenHost, publicHost };
  }

  if (isLocal(reqHost)) {
    return { listenHost: reqHost, publicHost: reqHost };
  }
  const lan = detectLan();
  return lan ? { listenHost: lan, publicHost: reqHost } : null;
}

export function rewriteHostHeader(
  headers: Buffer,
  targetHost: string,
  targetPort: number,
): Buffer {
  const formattedHost = targetHost.includes(":") && !targetHost.startsWith("[")
    ? `[${targetHost}]`
    : targetHost;
  const replacement = `Host: ${formattedHost}:${targetPort}`;
  const lines = headers.toString("latin1").split("\r\n");
  let hostSeen = false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "") break;
    if (lines[i]!.toLowerCase().startsWith("host:")) {
      lines[i] = replacement;
      hostSeen = true;
    }
  }
  if (!hostSeen) {
    lines.splice(1, 0, replacement);
  }
  return Buffer.from(lines.join("\r\n"), "latin1");
}

export function rewriteLoopbackWsUrl(
  value: unknown,
  host: string,
  port: number,
): unknown {
  if (typeof value !== "string" || !value.trim()) return value;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return value;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return value;
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return value;
  }
  parsed.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  parsed.port = String(port);
  return parsed.toString();
}

function validPort(value: unknown): number | null {
  const n = typeof value === "number" ? value : (typeof value === "string" ? Number(value.trim()) : NaN);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function portFromLoopbackWs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
    if (!isLoopbackHostname(parsed.hostname)) return null;
    return validPort(parsed.port);
  } catch {
    return null;
  }
}

export function debugPortFromPayload(data: Record<string, unknown>): number | null {
  const direct = validPort(data.debug_port);
  if (direct !== null) return direct;
  const ws = data.ws as Record<string, unknown> | undefined;
  return (
    portFromLoopbackWs(ws?.puppeteer)
    ?? portFromLoopbackWs(ws?.playwright)
    ?? portFromLoopbackWs(data.webSocketUrl)
  );
}

export class PortForwarder {
  readonly listenHost: string;
  readonly requestedPort: number;
  readonly targetHost: string;
  readonly targetPort: number;
  private readonly headerScanTimeoutMs: number;
  private server: net.Server | null = null;
  private boundPort = 0;
  private running = false;
  private lastErrorCode: string | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(opts: PortForwarderOptions) {
    this.listenHost = opts.listenHost;
    this.requestedPort = opts.listenPort;
    this.targetHost = opts.targetHost ?? "127.0.0.1";
    this.targetPort = opts.targetPort;
    this.headerScanTimeoutMs = opts.headerScanTimeoutMs ?? DEFAULT_HEADER_SCAN_TIMEOUT_MS;
  }

  get port(): number {
    return this.boundPort || this.requestedPort;
  }

  get lastBindErrorCode(): string | null {
    return this.lastErrorCode;
  }

  isRunning(): boolean {
    return this.running && this.server !== null;
  }

  async start(): Promise<boolean> {
    if (this.isRunning()) return true;
    this.lastErrorCode = null;
    const server = net.createServer({ allowHalfOpen: true }, (client) => this.handleClient(client));
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onError = (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        this.lastErrorCode = typeof err?.code === "string" ? err.code : null;
        server.off("listening", onListening);
        try {
          server.close();
        } catch {
          /* ignore */
        }
        this.server = null;
        this.running = false;
        this.boundPort = 0;
        resolve(false);
      };
      const onListening = () => {
        if (settled) return;
        settled = true;
        this.lastErrorCode = null;
        server.off("error", onError);
        const addr = server.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
        this.server = server;
        this.running = true;
        server.on("error", () => {
          this.running = false;
        });
        server.on("close", () => {
          this.running = false;
        });
        resolve(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({
        host: this.listenHost,
        port: this.requestedPort,
        exclusive: true,
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const work = (async () => {
      this.running = false;
      for (const sock of this.sockets) {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
      }
      this.sockets.clear();
      const srv = this.server;
      this.server = null;
      this.boundPort = 0;
      if (!srv) return;
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    })();
    this.stopPromise = work;
    try {
      await work;
    } finally {
      if (this.stopPromise === work) {
        this.stopPromise = null;
      }
    }
  }

  private trackSocket(sock: net.Socket): void {
    this.sockets.add(sock);
    sock.once("close", () => {
      this.sockets.delete(sock);
    });
  }

  private handleClient(client: net.Socket): void {
    this.trackSocket(client);

    let chunks: Buffer[] = [];
    let totalBytes = 0;
    let scanDone = false;
    let targetConnected = false;
    let clientEnded = false;
    let piped = false;
    let closed = false;
    let initialPayload: Buffer | null = null;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;

    const target = net.connect({ host: this.targetHost, port: this.targetPort });
    this.trackSocket(target);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (scanTimer) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      client.off("data", onClientData);
      client.off("end", onClientEnd);
      if (!client.destroyed) client.destroy();
      if (!target.destroyed) target.destroy();
    };

    const tryFlushAndPipe = () => {
      if (closed || !scanDone || !targetConnected) return;
      client.off("data", onClientData);
      client.off("end", onClientEnd);
      if (initialPayload && initialPayload.length > 0) {
        target.write(initialPayload);
      }
      initialPayload = null;
      piped = true;
      if (clientEnded) {
        target.end();
        target.pipe(client);
        return;
      }
      client.pipe(target);
      target.pipe(client);
      client.resume();
    };

    const finishScan = (rewritten: Buffer | null) => {
      if (scanDone || closed) return;
      scanDone = true;
      if (scanTimer) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      client.off("data", onClientData);
      client.pause();
      if (rewritten !== null) {
        initialPayload = rewritten;
      } else {
        initialPayload =
          chunks.length === 0
            ? Buffer.alloc(0)
            : chunks.length === 1
              ? chunks[0]!
              : Buffer.concat(chunks, totalBytes);
      }
      chunks = [];
      tryFlushAndPipe();
    };

    const onClientData = (chunk: Buffer) => {
      if (scanDone || closed) return;
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > MAX_HEADER_SCAN_BYTES) {
        finishScan(null);
        return;
      }
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      const firstLineEnd = buf.indexOf("\r\n");
      if (firstLineEnd < 0) return;
      const firstLine = buf.toString("latin1", 0, firstLineEnd);
      if (!HTTP_REQUEST_LINE_RE.test(firstLine)) {
        finishScan(null);
        return;
      }
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headBuf = buf.subarray(0, headerEnd + 4);
      const extraBuf = buf.subarray(headerEnd + 4);
      const rewrittenHead = rewriteHostHeader(headBuf, this.targetHost, this.targetPort);
      const combined = extraBuf.length > 0
        ? Buffer.concat([rewrittenHead, extraBuf])
        : rewrittenHead;
      finishScan(combined);
    };

    const onClientEnd = () => {
      clientEnded = true;
      if (!scanDone) {
        finishScan(null);
      }
    };

    scanTimer = setTimeout(() => {
      finishScan(null);
    }, this.headerScanTimeoutMs);
    scanTimer.unref?.();

    client.on("data", onClientData);
    client.once("end", onClientEnd);
    client.once("error", cleanup);
    client.once("close", cleanup);
    target.once("connect", () => {
      targetConnected = true;
      tryFlushAndPipe();
    });
    target.once("error", cleanup);
    target.once("close", () => {
      // Close client immediately if target failed before piping; once piped,
      // let target.pipe(client) flush buffers and send FIN cleanly without RST.
      if (!piped) {
        cleanup();
      }
    });
  }
}

interface ForwardEntry {
  forwarder: PortForwarder;
  endpoint: RuyipageForwardEndpoint;
}

export class RuyipagePortForwards {
  private readonly entries = new Map<string, Map<string, ForwardEntry>>();
  private readonly inFlight = new Map<string, Promise<RuyipageForwardEndpoint | null>>();
  private readonly generation = new Map<string, number>();
  private readonly activeTargetPort = new Map<string, number>();

  private activePortsOn(listenHost: string): Set<number> {
    const used = new Set<number>();
    for (const map of this.entries.values()) {
      for (const entry of map.values()) {
        if (!entry.forwarder.isRunning()) continue;
        const h = entry.endpoint.listenHost;
        if (h === listenHost || h === "0.0.0.0" || listenHost === "0.0.0.0") {
          used.add(entry.endpoint.port);
        }
      }
    }
    return used;
  }

  private async closeOtherTargetPorts(profileId: string, keepTargetPort: number): Promise<void> {
    const map = this.entries.get(profileId);
    if (!map) return;
    const toStop: PortForwarder[] = [];
    for (const [key, entry] of map.entries()) {
      if (entry.endpoint.targetPort !== keepTargetPort) {
        map.delete(key);
        toStop.push(entry.forwarder);
      }
    }
    if (map.size === 0) {
      this.entries.delete(profileId);
    }
    await Promise.all(toStop.map((fwd) => fwd.stop()));
  }

  async ensure(
    profileId: string,
    target: RuyipageForwardTarget,
    targetPort: number,
    opts?: EnsureForwardOptions,
  ): Promise<RuyipageForwardEndpoint | null> {
    const entryKey = `${target.listenHost}:${targetPort}`;
    const flightKey = `${profileId}|${entryKey}`;

    const pending = this.inFlight.get(flightKey);
    if (pending) return pending;

    const existing = this.entries.get(profileId)?.get(entryKey);
    if (existing && existing.forwarder.isRunning()) {
      if (existing.endpoint.publicHost !== target.publicHost) {
        existing.endpoint = { ...existing.endpoint, publicHost: target.publicHost };
      }
      return existing.endpoint;
    }

    const prevTargetPort = this.activeTargetPort.get(profileId);
    if (prevTargetPort !== undefined && prevTargetPort !== targetPort) {
      this.generation.set(profileId, (this.generation.get(profileId) ?? 0) + 1);
    }
    this.activeTargetPort.set(profileId, targetPort);
    const gen = this.generation.get(profileId) ?? 0;

    const work = (async (): Promise<RuyipageForwardEndpoint | null> => {
      await this.closeOtherTargetPorts(profileId, targetPort);
      if ((this.generation.get(profileId) ?? 0) !== gen) return null;

      const rangeStart = opts?.portRange?.start ?? DEFAULT_PORT_RANGE.start;
      const rangeEnd = opts?.portRange?.end ?? DEFAULT_PORT_RANGE.end;
      const reserved = opts?.reservedPorts ?? new Set<number>();
      const active = this.activePortsOn(target.listenHost);

      const candidates: number[] = [];
      if (
        targetPort >= rangeStart
        && targetPort <= rangeEnd
        && !reserved.has(targetPort)
        && !active.has(targetPort)
      ) {
        candidates.push(targetPort);
      }
      for (let p = rangeStart; p <= rangeEnd; p++) {
        if (p === targetPort || reserved.has(p) || active.has(p)) continue;
        candidates.push(p);
      }

      let lastErr: string | null = null;
      for (const listenPort of candidates) {
        if ((this.generation.get(profileId) ?? 0) !== gen) return null;
        const forwarder = new PortForwarder({
          listenHost: target.listenHost,
          listenPort,
          targetHost: "127.0.0.1",
          targetPort,
        });
        const ok = await forwarder.start();
        if (!ok) {
          lastErr = forwarder.lastBindErrorCode;
          if (lastErr && !RETRYABLE_PORT_BIND_ERRORS.has(lastErr)) {
            console.error(
              `[ruyipage-ext] fatal bind error (${lastErr}) on ${target.listenHost}:${listenPort} for ${profileId}; aborting range scan`,
            );
            return null;
          }
          continue;
        }

        if ((this.generation.get(profileId) ?? 0) !== gen) {
          await forwarder.stop();
          return null;
        }

        const endpoint: RuyipageForwardEndpoint = {
          listenHost: target.listenHost,
          publicHost: target.publicHost,
          port: forwarder.port,
          targetPort,
        };
        let profileMap = this.entries.get(profileId);
        if (!profileMap) {
          profileMap = new Map();
          this.entries.set(profileId, profileMap);
        }
        profileMap.set(entryKey, { forwarder, endpoint });
        return endpoint;
      }

      console.error(
        `[ruyipage-ext] failed to bind LAN BiDi forwarder on ${target.listenHost} for ${profileId} (targetPort=${targetPort}, range=${rangeStart}-${rangeEnd}, lastError=${lastErr ?? "unknown"})`,
      );
      return null;
    })();

    this.inFlight.set(flightKey, work);
    try {
      return await work;
    } finally {
      if (this.inFlight.get(flightKey) === work) {
        this.inFlight.delete(flightKey);
      }
    }
  }

  hasActive(profileId: string): boolean {
    const map = this.entries.get(profileId);
    if (!map) return false;
    for (const entry of map.values()) {
      if (entry.forwarder.isRunning()) return true;
    }
    return false;
  }

  activeProfileIds(): string[] {
    const ids: string[] = [];
    for (const profileId of this.entries.keys()) {
      if (this.hasActive(profileId)) {
        ids.push(profileId);
      }
    }
    return ids;
  }

  endpoints(profileId: string): RuyipageForwardEndpoint[] {
    const map = this.entries.get(profileId);
    if (!map) return [];
    const list: RuyipageForwardEndpoint[] = [];
    for (const entry of map.values()) {
      if (entry.forwarder.isRunning()) {
        list.push(entry.endpoint);
      }
    }
    return list;
  }

  async close(profileId: string): Promise<void> {
    this.generation.set(profileId, (this.generation.get(profileId) ?? 0) + 1);
    this.activeTargetPort.delete(profileId);
    const map = this.entries.get(profileId);
    this.entries.delete(profileId);
    if (!map) return;
    await Promise.all([...map.values()].map((entry) => entry.forwarder.stop()));
  }

  async closeAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map((id) => this.close(id)));
  }
}

const launcherForwards = new WeakMap<object, RuyipagePortForwards>();

export function ruyipagePortForwards(launcher: object): RuyipagePortForwards {
  let forwards = launcherForwards.get(launcher);
  if (!forwards) {
    forwards = new RuyipagePortForwards();
    launcherForwards.set(launcher, forwards);
  }
  return forwards;
}
