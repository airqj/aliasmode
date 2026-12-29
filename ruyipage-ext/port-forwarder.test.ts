import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardHostname } from "./index.ts";
import { deterministicSeed } from "../fingerprint.ts";
import type { Launcher } from "../launcher.ts";
import { ProfileStore } from "../store.ts";
import type { Profile } from "../types.ts";
import {
  FPFILE,
  PortForwarder,
  RuyipagePortForwards,
  createRuyipageInterceptor,
  debugPortFromPayload,
  detectLanIpv4,
  resolveRuyipageForwardTarget,
  rewriteHostHeader,
  rewriteLoopbackWsUrl,
  ruyipagePortForwards,
  setRuyipagePublicHost,
  wrapLauncherWithRuyipage,
  writeMetaAtomic,
  type RuyipageEmulationConfig,
  type RuyipageRunnerHooks,
} from "./index.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setRuyipagePublicHost(null);
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

let root = "";
let store: ProfileStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aliasmode-fwd-test-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  store = new ProfileStore(":memory:");
  cleanup.push(() => store.close());
});

function seedProfile(id: string): Profile {
  const profile: Profile = {
    id,
    accId: "",
    name: id,
    group: "",
    username: "",
    password: "",
    twofa: "",
    proxy: null,
    ua: "",
    timezone: "Asia/Shanghai",
    screenWidth: 1920,
    screenHeight: 1080,
    fingerprintSeed: deterministicSeed(id),
    cookies: [],
    seeded: false,
    engine: "firefox",
    firefox: { version: 1, runtimeVersion: "161.0", config: {} },
  };
  store.upsertProfile(profile);
  return profile;
}

function ruyiDir(id: string): string {
  const dir = join(root, "profiles", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FPFILE), "navigator.userAgent:Mozilla/5.0 Firefox/161.0\n", "utf8");
  writeMetaAtomic(dir, {
    version: 1,
    lastProxyKey: "null",
    emulation: {
      screen_width: 1920,
      screen_height: 1080,
      timezone: "Asia/Shanghai",
      language: "zh-CN",
    } as RuyipageEmulationConfig,
  });
  return dir;
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0 }, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startTcpServer(
  onConn: (socket: net.Socket) => void,
  host = "127.0.0.1",
  port = 0,
): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = net.createServer(onConn);
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen({ host, port }, () => resolve());
  });
  const addr = srv.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  cleanup.push(close);
  return { port: boundPort, close };
}

function connectAndSend(
  host: string,
  port: number,
  payload: Buffer,
  waitMs = 150,
): Promise<{ received: Buffer; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const chunks: Buffer[] = [];
    let closed = false;
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ received: Buffer.concat(chunks), closed });
    }, waitMs);
    timer.unref?.();
    sock.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on("data", (chunk: Buffer) => chunks.push(chunk));
    sock.once("close", () => {
      closed = true;
      clearTimeout(timer);
      resolve({ received: Buffer.concat(chunks), closed });
    });
    sock.once("connect", () => {
      sock.write(payload);
    });
  });
}

test("rewriteHostHeader replaces mixed-case Host or inserts after request line", () => {
  const withHost = Buffer.from(
    "GET /session HTTP/1.1\r\nhOsT: 192.168.1.20:15000\r\nUpgrade: websocket\r\n\r\n",
    "latin1",
  );
  const replaced = rewriteHostHeader(withHost, "127.0.0.1", 15000).toString("latin1");
  expect(replaced).toBe(
    "GET /session HTTP/1.1\r\nHost: 127.0.0.1:15000\r\nUpgrade: websocket\r\n\r\n",
  );

  const withoutHost = Buffer.from("GET /session HTTP/1.1\r\nConnection: Upgrade\r\n\r\n", "latin1");
  const inserted = rewriteHostHeader(withoutHost, "127.0.0.1", 15000).toString("latin1");
  expect(inserted).toBe(
    "GET /session HTTP/1.1\r\nHost: 127.0.0.1:15000\r\nConnection: Upgrade\r\n\r\n",
  );
});

test("rewriteLoopbackWsUrl rewrites IPv4/IPv6 loopback URLs and preserves non-loopback", () => {
  expect(rewriteLoopbackWsUrl("ws://127.0.0.1:15000/session?a=1", "192.168.1.20", 15001)).toBe(
    "ws://192.168.1.20:15001/session?a=1",
  );
  expect(rewriteLoopbackWsUrl("ws://[::1]:15000/session", "192.168.1.20", 15001)).toBe(
    "ws://192.168.1.20:15001/session",
  );
  expect(rewriteLoopbackWsUrl("ws://10.0.0.5:15000/session", "192.168.1.20", 15001)).toBe(
    "ws://10.0.0.5:15000/session",
  );
});

test("debugPortFromPayload extracts port from debug_port or loopback ws", () => {
  expect(debugPortFromPayload({ debug_port: "15000" })).toBe(15000);
  expect(debugPortFromPayload({ ws: { puppeteer: "ws://127.0.0.1:15002/session" } })).toBe(15002);
  expect(debugPortFromPayload({ status: "Inactive" })).toBeNull();
});

test("resolveRuyipageForwardTarget honors loopback bypass, explicit host, wildcard, and LAN detection", () => {
  expect(resolveRuyipageForwardTarget("127.0.0.1")).toBeNull();
  expect(
    resolveRuyipageForwardTarget("localhost", {
      configured: "192.168.1.50",
      detectLan: () => "192.168.1.20",
      isLocalIp: () => true,
    }),
  ).toBeNull();

  expect(
    resolveRuyipageForwardTarget("192.168.1.20", {
      configured: null,
      env: {},
      detectLan: () => "192.168.1.99",
      isLocalIp: (h) => h === "192.168.1.20",
    }),
  ).toEqual({ listenHost: "192.168.1.20", publicHost: "192.168.1.20" });

  expect(
    resolveRuyipageForwardTarget("win.local", {
      configured: null,
      env: {},
      detectLan: () => "192.168.1.20",
      isLocalIp: () => false,
    }),
  ).toEqual({ listenHost: "192.168.1.20", publicHost: "win.local" });

  expect(
    resolveRuyipageForwardTarget("192.168.1.20", {
      configured: "192.168.1.50",
      detectLan: () => "192.168.1.20",
      isLocalIp: (h) => h === "192.168.1.20" || h === "192.168.1.50",
    }),
  ).toEqual({ listenHost: "192.168.1.50", publicHost: "192.168.1.50" });

  expect(
    resolveRuyipageForwardTarget("win.local", {
      configured: "0.0.0.0",
      detectLan: () => "192.168.1.20",
      isLocalIp: () => false,
    }),
  ).toEqual({ listenHost: "192.168.1.20", publicHost: "192.168.1.20" });

  expect(
    resolveRuyipageForwardTarget("192.168.1.20", {
      configured: "127.0.0.1",
      detectLan: () => "192.168.1.20",
      isLocalIp: () => true,
    }),
  ).toBeNull();
});

test("detectLanIpv4 returns null or valid non-loopback IPv4", () => {
  const lan = detectLanIpv4();
  if (lan !== null) {
    expect(net.isIPv4(lan)).toBe(true);
    expect(lan.startsWith("127.")).toBe(false);
    expect(lan.startsWith("169.254.")).toBe(false);
  }
});

test("PortForwarder rewrites Host, preserves non-UTF8 binary extra, and pipes responses", async () => {
  const receivedChunks: Buffer[] = [];
  const target = await startTcpServer((sock) => {
    sock.on("data", (d: Buffer) => {
      receivedChunks.push(d);
      sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
      sock.write(Buffer.from([0x81, 0x02, 0xff, 0xfe]));
      sock.end();
    });
  });

  const listenPort = await freeLoopbackPort();
  const fwd = new PortForwarder({
    listenHost: "127.0.0.1",
    listenPort,
    targetPort: target.port,
  });
  cleanup.push(() => fwd.stop());
  expect(await fwd.start()).toBe(true);

  const binaryExtra = Buffer.from([0x81, 0x85, 0xff, 0xfe, 0x80, 0x00]);
  const reqHead = Buffer.from(
    `GET /session HTTP/1.1\r\nHost: 192.168.1.20:${listenPort}\r\nUpgrade: websocket\r\n\r\n`,
    "latin1",
  );
  const { received } = await connectAndSend("127.0.0.1", listenPort, Buffer.concat([reqHead, binaryExtra]));

  const arrived = Buffer.concat(receivedChunks);
  const expectedHead = Buffer.from(
    `GET /session HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nUpgrade: websocket\r\n\r\n`,
    "latin1",
  );
  expect(arrived.equals(Buffer.concat([expectedHead, binaryExtra]))).toBe(true);
  expect(received.includes(Buffer.from([0x81, 0x02, 0xff, 0xfe]))).toBe(true);
});

test("PortForwarder passes non-HTTP bytes through untouched", async () => {
  const receivedChunks: Buffer[] = [];
  const target = await startTcpServer((sock) => {
    sock.on("data", (d: Buffer) => {
      receivedChunks.push(d);
      sock.write(Buffer.from([0xaa, 0xbb, 0xcc]));
      sock.end();
    });
  });

  const listenPort = await freeLoopbackPort();
  const fwd = new PortForwarder({
    listenHost: "127.0.0.1",
    listenPort,
    targetPort: target.port,
  });
  cleanup.push(() => fwd.stop());
  expect(await fwd.start()).toBe(true);

  const raw = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x42, 0x0d, 0x0a]);
  const { received } = await connectAndSend("127.0.0.1", listenPort, raw);
  expect(Buffer.concat(receivedChunks).equals(raw)).toBe(true);
  expect(received.equals(Buffer.from([0xaa, 0xbb, 0xcc]))).toBe(true);
});

test("PortForwarder detects port conflict and stop() releases the port", async () => {
  const target = await startTcpServer((sock) => sock.end());
  const listenPort = await freeLoopbackPort();
  const fwd1 = new PortForwarder({ listenHost: "127.0.0.1", listenPort, targetPort: target.port });
  const fwd2 = new PortForwarder({ listenHost: "127.0.0.1", listenPort, targetPort: target.port });
  cleanup.push(() => fwd1.stop());
  cleanup.push(() => fwd2.stop());

  expect(await fwd1.start()).toBe(true);
  expect(await fwd2.start()).toBe(false);

  await fwd1.stop();
  expect(fwd1.isRunning()).toBe(false);
  expect(await fwd2.start()).toBe(true);
});

test("RuyipagePortForwards deduplicates concurrent ensure() and handles close() race", async () => {
  const forwards = new RuyipagePortForwards();
  cleanup.push(() => forwards.closeAll());
  const p1 = await freeLoopbackPort();
  const p2 = await freeLoopbackPort();
  const startPort = Math.min(p1, p2);
  const endPort = startPort + 5;

  const [a, b] = await Promise.all([
    forwards.ensure("prof-1", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, startPort, {
      portRange: { start: startPort, end: endPort },
    }),
    forwards.ensure("prof-1", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, startPort, {
      portRange: { start: startPort, end: endPort },
    }),
  ]);
  expect(a).not.toBeNull();
  expect(b).toEqual(a);
  expect(forwards.endpoints("prof-1")).toHaveLength(1);

  // Concurrent ensure + close must not leave a zombie forwarder.
  const ensurePromise = forwards.ensure(
    "prof-2",
    { listenHost: "127.0.0.1", publicHost: "192.168.1.20" },
    startPort + 1,
    { portRange: { start: startPort + 1, end: endPort + 2 } },
  );
  const closePromise = forwards.close("prof-2");
  await Promise.all([ensurePromise, closePromise]);
  expect(forwards.hasActive("prof-2")).toBe(false);
});

test("RuyipagePortForwards falls back in portRange skipping reservedPorts and returns null if exhausted", async () => {
  const forwards = new RuyipagePortForwards();
  cleanup.push(() => forwards.closeAll());

  const blocker = await startTcpServer((sock) => sock.end());
  const p = blocker.port;
  const reserved = new Set<number>([p + 1]);

  const ep = await forwards.ensure("prof-fb", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, p, {
    portRange: { start: p, end: p + 4 },
    reservedPorts: reserved,
  });
  expect(ep).not.toBeNull();
  expect(ep!.port).toBeGreaterThanOrEqual(p + 2);
  expect(ep!.port).toBeLessThanOrEqual(p + 4);

  const exhausted = await forwards.ensure(
    "prof-ex",
    { listenHost: "127.0.0.1", publicHost: "192.168.1.20" },
    p,
    { portRange: { start: p, end: p + 1 }, reservedPorts: new Set([p + 1]) },
  );
  expect(exhausted).toBeNull();
});

test("RuyipagePortForwards allows multi-listenHost coexistence and closes old targetPort on change", async () => {
  const forwards = new RuyipagePortForwards();
  cleanup.push(() => forwards.closeAll());
  const p1 = await freeLoopbackPort();
  const p2 = await freeLoopbackPort();

  const ep1 = await forwards.ensure("prof-m", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, p1, {
    portRange: { start: p1, end: p1 + 5 },
  });
  const ep2 = await forwards.ensure("prof-m", { listenHost: "0.0.0.0", publicHost: "100.64.0.2" }, p1, {
    portRange: { start: p1 + 1, end: p1 + 5 },
  });
  expect(ep1).not.toBeNull();
  expect(ep2).not.toBeNull();
  expect(forwards.endpoints("prof-m")).toHaveLength(2);

  // Changing targetPort closes previous targetPort forwarders for this profile.
  const ep3 = await forwards.ensure("prof-m", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, p2, {
    portRange: { start: p2, end: p2 + 5 },
  });
  expect(ep3).not.toBeNull();
  expect(forwards.endpoints("prof-m")).toHaveLength(1);
  expect(forwards.endpoints("prof-m")[0]!.targetPort).toBe(p2);

  await forwards.close("prof-m");
  expect(forwards.hasActive("prof-m")).toBe(false);
});

test("api-interceptor rewrites LAN start/active responses, keeps loopback untouched, and fails closed on forwarder error", async () => {
  const p = seedProfile("lan-prof");
  ruyiDir(p.id);
  const fakeLauncher = {
    userDataDir: (id: string) => join(root, "profiles", id),
    bidiPortRange: { start: 15000, end: 19999 },
  } as unknown as Launcher;

  let ensureCalls = 0;
  let forceFail = false;
  const intercept = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher,
    resolveForwardTarget: (req) => {
      const host = new URL(req.url).hostname;
      return host === "127.0.0.1" ? null : { listenHost: host, publicHost: host };
    },
    ensureForwarder: async (_profileId, target, targetPort) => {
      ensureCalls++;
      if (forceFail) return null;
      return {
        listenHost: target.listenHost,
        publicHost: target.publicHost,
        port: 15001,
        targetPort,
      };
    },
  });

  const startUpstream = async () =>
    Response.json({
      code: 0,
      msg: "success",
      data: {
        ws: {
          puppeteer: "ws://127.0.0.1:9400/session",
          playwright: "ws://127.0.0.1:9400/session",
        },
        webSocketUrl: "ws://127.0.0.1:9400/session",
        debug_port: "9400",
      },
    });

  // 1) Loopback request stays on 127.0.0.1 and never calls ensureForwarder.
  const loopbackRes = await intercept(
    new Request(`http://127.0.0.1:50400/api/v1/browser/start?user_id=${p.id}`),
    startUpstream,
  );
  const loopbackBody = await loopbackRes.json();
  expect(ensureCalls).toBe(0);
  expect(loopbackBody.data.ws.puppeteer).toBe("ws://127.0.0.1:9400/session");
  expect(loopbackBody.data.public_debug_port).toBeUndefined();

  // 2) LAN start request rewrites ws URLs and adds public_debug_port, preserving debug_port.
  const lanRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/start?user_id=${p.id}`),
    startUpstream,
  );
  const lanBody = await lanRes.json();
  expect(ensureCalls).toBe(1);
  expect(lanBody.data.ws.puppeteer).toBe("ws://192.168.1.20:15001/session");
  expect(lanBody.data.ws.playwright).toBeUndefined();
  expect(lanBody.data.webSocketUrl).toBe("ws://192.168.1.20:15001/session");
  expect(lanBody.data.debug_port).toBe("9400");
  expect(lanBody.data.public_debug_port).toBe("15001");

  // 3) LAN active (Active) rewrites; Inactive does not trigger ensureForwarder.
  const activeRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/active?user_id=${p.id}`),
    async () =>
      Response.json({
        code: 0,
        msg: "success",
        data: {
          status: "Active",
          ws: { puppeteer: "ws://127.0.0.1:9400/session" },
          debug_port: "9400",
        },
      }),
  );
  const activeBody = await activeRes.json();
  expect(ensureCalls).toBe(2);
  expect(activeBody.data.ws.puppeteer).toBe("ws://192.168.1.20:15001/session");
  expect(activeBody.data.public_debug_port).toBe("15001");

  await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/active?user_id=${p.id}`),
    async () => Response.json({ code: 0, msg: "success", data: { status: "Inactive" } }),
  );
  expect(ensureCalls).toBe(2);

  // 4) Forwarder failure returns code: -1 and never leaks 127.0.0.1.
  forceFail = true;
  const failRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/start?user_id=${p.id}`),
    startUpstream,
  );
  const failBody = await failRes.json();
  expect(failBody.code).toBe(-1);
  expect(JSON.stringify(failBody)).not.toContain("127.0.0.1");
});

test("launcher-patch cleans up forwarders on stop, certifySurvivors, and reconcileOrphans", async () => {
  const p = seedProfile("life-prof");
  ruyiDir(p.id);
  let alive = true;
  let stopResult = true;

  const baseLauncher = {
    store,
    bidiPortRange: { start: 15000, end: 19999 },
    userDataDir: (id: string) => join(root, "profiles", id),
    start: async () => {
      throw new Error("should not call upstream");
    },
    stop: async () => true,
    active: async () => false,
    certifiedActive: async () => false,
    certifySurvivors: async () => ({ certified: 0, stopped: 0 }),
    reconcileOrphans: async () => ({ cleared: 0 }),
    profileDeletionBlocked: () => false,
  } as unknown as Launcher;

  const hooks: Partial<RuyipageRunnerHooks> = {
    resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
    spawnFirefox: () => ({ pid: 4242 }),
    waitReady: async () => {},
    isProcessAlive: async () => alive,
    stopProcess: async () => stopResult,
    syncUserJs: () => {},
  };

  const launcher = wrapLauncherWithRuyipage(baseLauncher, hooks);
  const forwards = ruyipagePortForwards(launcher);
  cleanup.push(() => forwards.closeAll());

  const started = await launcher.start(p.id);
  const freePort = await freeLoopbackPort();
  const ep = await forwards.ensure(
    p.id,
    { listenHost: "127.0.0.1", publicHost: "192.168.1.20" },
    started.port,
    { portRange: { start: freePort, end: freePort + 5 } },
  );
  expect(ep).not.toBeNull();
  expect(forwards.hasActive(p.id)).toBe(true);
  expect(launcher.profileDeletionBlocked(p.id)).toBe(true);

  // Failed stop keeps forwarder alive.
  stopResult = false;
  expect(await launcher.stop(p.id)).toBe(false);
  expect(forwards.hasActive(p.id)).toBe(true);

  // Successful stop closes forwarder.
  stopResult = true;
  expect(await launcher.stop(p.id)).toBe(true);
  expect(forwards.hasActive(p.id)).toBe(false);
  expect(launcher.profileDeletionBlocked(p.id)).toBe(false);

  // Dead launch cleaned up by certifySurvivors and reconcileOrphans.
  const started2 = await launcher.start(p.id);
  const freePort2 = await freeLoopbackPort();
  await forwards.ensure(
    p.id,
    { listenHost: "127.0.0.1", publicHost: "192.168.1.20" },
    started2.port,
    { portRange: { start: freePort2, end: freePort2 + 5 } },
  );
  expect(forwards.hasActive(p.id)).toBe(true);
  alive = false;
  await launcher.certifySurvivors();
  expect(forwards.hasActive(p.id)).toBe(false);

  alive = true;
  const started3 = await launcher.start(p.id);
  const freePort3 = await freeLoopbackPort();
  await forwards.ensure(
    p.id,
    { listenHost: "127.0.0.1", publicHost: "192.168.1.20" },
    started3.port,
    { portRange: { start: freePort3, end: freePort3 + 5 } },
  );
  expect(forwards.hasActive(p.id)).toBe(true);
  alive = false;
  await launcher.reconcileOrphans();
  expect(forwards.hasActive(p.id)).toBe(false);
});

test("e2e PortForwarder handles WebSocket 101 upgrade and binary frames over LAN/loopback", async () => {
  const seenHeaders: string[] = [];
  const fakeBidi = await startTcpServer((sock) => {
    let upgraded = false;
    sock.on("data", (chunk) => {
      if (!upgraded) {
        const text = chunk.toString("latin1");
        seenHeaders.push(text);
        upgraded = true;
        sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        return;
      }
      // Echo binary frames back.
      sock.write(chunk);
    });
  });

  const lanHost = detectLanIpv4() ?? "127.0.0.1";
  const fwdPort = await freeLoopbackPort();
  const fwd = new PortForwarder({
    listenHost: lanHost,
    listenPort: fwdPort,
    targetPort: fakeBidi.port,
  });
  cleanup.push(() => fwd.stop());
  expect(await fwd.start()).toBe(true);

  const client = net.connect({ host: lanHost, port: fwdPort });
  const received: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    client.once("error", reject);
    client.on("data", (chunk: Buffer) => {
      received.push(chunk);
      const all = Buffer.concat(received);
      if (all.includes(Buffer.from([0x82, 0x04, 0xde, 0xad, 0xbe, 0xef]))) {
        resolve();
      }
    });
    client.once("connect", () => {
      client.write(
        `GET /session HTTP/1.1\r\nHost: ${lanHost}:${fwdPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
      );
      setTimeout(() => {
        client.write(Buffer.from([0x82, 0x04, 0xde, 0xad, 0xbe, 0xef]));
      }, 20);
    });
  });
  client.destroy();

  expect(seenHeaders[0]).toContain(`Host: 127.0.0.1:${fakeBidi.port}`);
  await fwd.stop();
  expect(fwd.isRunning()).toBe(false);
});

test("F1 regression: half-open client and immediate target close deliver full 64KB response without RST", async () => {
  const body = Buffer.alloc(64 * 1024, 0x61);
  const chunkSize = Math.ceil(body.length / 3);
  const target = await startTcpServer((sock) => {
    sock.once("data", () => {
      sock.write("HTTP/1.1 200 OK\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n");
      sock.write(body.subarray(0, chunkSize));
      sock.write(body.subarray(chunkSize, chunkSize * 2));
      sock.end(body.subarray(chunkSize * 2));
    });
  });

  const listenPort = await freeLoopbackPort();
  const fwd = new PortForwarder({ listenHost: "127.0.0.1", listenPort, targetPort: target.port });
  cleanup.push(() => fwd.stop());
  expect(await fwd.start()).toBe(true);

  const received = await new Promise<Buffer>((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: listenPort });
    const chunks: Buffer[] = [];
    sock.on("data", (d: Buffer) => chunks.push(d));
    sock.once("error", reject);
    sock.once("end", () => resolve(Buffer.concat(chunks)));
    sock.once("connect", () => {
      sock.end(`GET /status HTTP/1.1\r\nHost: 192.168.1.20:${listenPort}\r\n\r\n`);
    });
  });

  const sep = received.indexOf("\r\n\r\n");
  expect(sep).toBeGreaterThan(0);
  const payload = received.subarray(sep + 4);
  expect(payload.length).toBe(64 * 1024);
  expect(payload.equals(body)).toBe(true);
});

test("F2 regression: back-to-back header and binary frames are not dropped while target is connecting", async () => {
  const arrived: Buffer[] = [];
  const target = await startTcpServer((sock) => {
    sock.on("data", (d: Buffer) => {
      arrived.push(d);
      if (Buffer.concat(arrived).includes(Buffer.from([0x82, 0x03, 0xaa, 0xbb, 0xcc]))) {
        sock.end();
      }
    });
  });

  const listenPort = await freeLoopbackPort();
  const fwd = new PortForwarder({ listenHost: "127.0.0.1", listenPort, targetPort: target.port });
  cleanup.push(() => fwd.stop());
  expect(await fwd.start()).toBe(true);

  const tailFrame = Buffer.from([0x82, 0x03, 0xaa, 0xbb, 0xcc]);
  await new Promise<void>((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: listenPort });
    sock.once("error", reject);
    sock.once("close", () => resolve());
    sock.once("connect", () => {
      sock.write(`GET /session HTTP/1.1\r\nHost: 192.168.1.20:${listenPort}\r\n\r\n`);
      sock.write(tailFrame);
    });
  });

  const all = Buffer.concat(arrived);
  const expectedHead = Buffer.from(
    `GET /session HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`,
    "latin1",
  );
  expect(all.equals(Buffer.concat([expectedHead, tailFrame]))).toBe(true);
});

test("F3 regression: non-retryable bind error aborts port range scan immediately", async () => {
  const forwards = new RuyipagePortForwards();
  cleanup.push(() => forwards.closeAll());

  const startedAt = Date.now();
  const ep = await forwards.ensure(
    "prof-bad",
    { listenHost: "203.0.113.1", publicHost: "203.0.113.1" },
    15000,
    { portRange: { start: 15000, end: 19999 } },
  );
  const elapsed = Date.now() - startedAt;
  expect(ep).toBeNull();
  expect(elapsed).toBeLessThan(500);
});

test("F5 regression: multi-listenHost reuses same targetPort and targetPort switch invalidates stale in-flight ensure", async () => {
  const forwards = new RuyipagePortForwards();
  cleanup.push(() => forwards.closeAll());

  const p1 = await freeLoopbackPort();
  const p2 = await freeLoopbackPort();
  const lanIp = detectLanIpv4();

  if (lanIp) {
    const ep1 = await forwards.ensure(
      "prof-reuse",
      { listenHost: "127.0.0.1", publicHost: "127.0.0.1" },
      p1,
      { portRange: { start: p1, end: p1 + 5 } },
    );
    const ep2 = await forwards.ensure(
      "prof-reuse",
      { listenHost: lanIp, publicHost: lanIp },
      p1,
      { portRange: { start: p1, end: p1 + 5 } },
    );
    expect(ep1?.port).toBe(p1);
    expect(ep2?.port).toBe(p1);
  }

  const [stale, current] = await Promise.all([
    forwards.ensure("prof-switch", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, p1, {
      portRange: { start: p1, end: p1 + 5 },
    }),
    forwards.ensure("prof-switch", { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, p2, {
      portRange: { start: p2, end: p2 + 5 },
    }),
  ]);
  expect(stale).toBeNull();
  expect(current?.targetPort).toBe(p2);
  expect(forwards.endpoints("prof-switch").map((e) => e.targetPort)).toEqual([p2]);
});

test("F8 regression: launcher-patch cleans forwarders on start rollback and dead-process active check", async () => {
  const p = seedProfile("rollback-prof");
  ruyiDir(p.id);
  let alive = true;
  let shouldFailWait = true;

  const baseLauncher = {
    store,
    bidiPortRange: { start: 15000, end: 19999 },
    userDataDir: (id: string) => join(root, "profiles", id),
    start: async () => {
      throw new Error("should not call upstream");
    },
    stop: async () => true,
    active: async () => false,
    certifiedActive: async () => false,
    certifySurvivors: async () => ({ certified: 0, stopped: 0 }),
    reconcileOrphans: async () => ({ cleared: 0 }),
    profileDeletionBlocked: () => false,
  } as unknown as Launcher;

  const hooks: Partial<RuyipageRunnerHooks> = {
    resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
    spawnFirefox: () => ({ pid: 4242 }),
    waitReady: async () => {
      if (shouldFailWait) throw new Error("bidi ready timeout");
    },
    isProcessAlive: async () => alive,
    stopProcess: async () => true,
    syncUserJs: () => {},
  };

  const launcher = wrapLauncherWithRuyipage(baseLauncher, hooks);
  const forwards = ruyipagePortForwards(launcher);
  cleanup.push(() => forwards.closeAll());

  // 1) Rollback on waitReady failure closes any active forwarder.
  const prePort = await freeLoopbackPort();
  await forwards.ensure(p.id, { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, prePort, {
    portRange: { start: prePort, end: prePort + 5 },
  });
  expect(forwards.hasActive(p.id)).toBe(true);
  await expect(launcher.start(p.id)).rejects.toThrow("bidi ready timeout");
  expect(forwards.hasActive(p.id)).toBe(false);

  // 2) Dead process detected via launcher.active() triggers liveRuyipageLaunch cleanup.
  shouldFailWait = false;
  const started = await launcher.start(p.id);
  const activePort = await freeLoopbackPort();
  await forwards.ensure(p.id, { listenHost: "127.0.0.1", publicHost: "192.168.1.20" }, started.port, {
    portRange: { start: activePort, end: activePort + 5 },
  });
  expect(forwards.hasActive(p.id)).toBe(true);
  alive = false;
  expect(await launcher.active(p.id)).toBe(false);
  expect(forwards.hasActive(p.id)).toBe(false);
});

test("F8 regression: dashboardHostname enforces loopback when allowLan is false and ignores missing flag values", () => {
  const prevEnv = process.env.ALIASMODE_HOST;
  cleanup.push(() => {
    if (prevEnv === undefined) delete process.env.ALIASMODE_HOST;
    else process.env.ALIASMODE_HOST = prevEnv;
  });
  delete process.env.ALIASMODE_HOST;

  expect(dashboardHostname([], true)).toBe("127.0.0.1");
  expect(dashboardHostname(["--host", "0.0.0.0"], true)).toBe("0.0.0.0");
  expect(dashboardHostname(["--host", "--port", "50400"], true)).toBe("127.0.0.1");

  process.env.ALIASMODE_HOST = "0.0.0.0";
  expect(dashboardHostname(["--host", "0.0.0.0"], false)).toBe("127.0.0.1");
});

test("user/list exposes engine for native Firefox, RuyiPage, and Chromium profiles", async () => {
  const nativeFf = seedProfile("native-ff");
  const ruyi = seedProfile("ruyi-ff");
  ruyiDir(ruyi.id);
  const chromium: Profile = {
    id: "cr-prof",
    accId: "",
    name: "cr-prof",
    group: "",
    username: "",
    password: "",
    twofa: "",
    proxy: null,
    ua: "",
    timezone: "Asia/Shanghai",
    screenWidth: 1920,
    screenHeight: 1080,
    fingerprintSeed: deterministicSeed("cr-prof"),
    cookies: [],
    seeded: false,
    engine: "chromium",
  };
  store.upsertProfile(chromium);

  const fakeLauncher = {
    userDataDir: (id: string) => join(root, "profiles", id),
  } as unknown as Launcher;

  const intercept = createRuyipageInterceptor({ store, launcher: fakeLauncher });
  const res = await intercept(
    new Request("http://127.0.0.1:50400/api/v1/user/list?page=1&page_size=20"),
    async () =>
      Response.json({
        code: 0,
        msg: "success",
        data: {
          list: [
            { user_id: nativeFf.id, name: "native" },
            { user_id: ruyi.id, name: "ruyi" },
            { user_id: chromium.id, name: "chrome" },
          ],
        },
      }),
  );
  const body = await res.json();
  expect(body.code).toBe(0);
  const [itemNative, itemRuyi, itemCr] = body.data.list;
  expect(itemNative.engine).toBe("firefox");
  expect(itemNative.firefox_runtime).toBeUndefined();
  expect(itemRuyi.engine).toBe("firefox");
  expect(itemRuyi.firefox_runtime).toBe("ruyipage");
  expect(itemRuyi.fingerprint_config).toBeDefined();
  expect(itemCr.engine).toBe("chromium");
  expect(itemCr.firefox_runtime).toBeUndefined();
});

test("native Firefox uses applyLanForwarding on LAN start/active and releases forwarder on stop", async () => {
  const nativeFf = seedProfile("native-ff-lan");
  const fakeLauncher = {
    userDataDir: (id: string) => join(root, "profiles", id),
    bidiPortRange: { start: 15000, end: 19999 },
  } as unknown as Launcher;
  const forwards = ruyipagePortForwards(fakeLauncher);
  cleanup.push(() => forwards.closeAll());

  const targetPort = await freeLoopbackPort();
  const fwdStartPort = await freeLoopbackPort();
  let ensureCalls = 0;

  const intercept = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher,
    bidiPortRange: { start: fwdStartPort, end: fwdStartPort + 5 },
    resolveForwardTarget: (req) => {
      const host = new URL(req.url).hostname;
      return host === "127.0.0.1" ? null : { listenHost: "127.0.0.1", publicHost: host };
    },
    ensureForwarder: async (profileId, target, port) => {
      ensureCalls++;
      return forwards.ensure(profileId, target, port, {
        portRange: { start: fwdStartPort, end: fwdStartPort + 5 },
      });
    },
  });

  const startUpstream = async () =>
    Response.json({
      code: 0,
      msg: "success",
      data: {
        engine: "firefox",
        ws: {
          puppeteer: `ws://127.0.0.1:${targetPort}/session`,
          playwright: `ws://127.0.0.1:44444/playwright`,
        },
        webSocketUrl: `ws://127.0.0.1:${targetPort}/session`,
        debug_port: String(targetPort),
      },
    });

  // Loopback leaves ws intact and does not create a forwarder.
  const loopRes = await intercept(
    new Request(`http://127.0.0.1:50400/api/v1/browser/start?user_id=${nativeFf.id}`),
    startUpstream,
  );
  const loopBody = await loopRes.json();
  expect(ensureCalls).toBe(0);
  expect(loopBody.data.ws.puppeteer).toBe(`ws://127.0.0.1:${targetPort}/session`);
  expect(loopBody.data.public_debug_port).toBeUndefined();

  // LAN start creates a forwarder and rewrites URLs.
  const lanRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/start?user_id=${nativeFf.id}`),
    startUpstream,
  );
  const lanBody = await lanRes.json();
  expect(ensureCalls).toBe(1);
  expect(forwards.hasActive(nativeFf.id)).toBe(true);
  const pubPort = Number(lanBody.data.public_debug_port);
  expect(pubPort).toBeGreaterThanOrEqual(fwdStartPort);
  expect(lanBody.data.ws.puppeteer).toBe(`ws://192.168.1.20:${pubPort}/session`);
  expect(lanBody.data.ws.playwright).toBeUndefined();
  expect(lanBody.data.webSocketUrl).toBe(`ws://192.168.1.20:${pubPort}/session`);
  expect(lanBody.data.firefox_runtime).toBeUndefined();

  // LAN active also runs through applyLanForwarding.
  const activeRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/active?user_id=${nativeFf.id}`),
    async () =>
      Response.json({
        code: 0,
        msg: "success",
        data: {
          status: "Active",
          engine: "firefox",
          ws: { puppeteer: `ws://127.0.0.1:${targetPort}/session` },
          debug_port: String(targetPort),
        },
      }),
  );
  const activeBody = await activeRes.json();
  expect(ensureCalls).toBe(2);
  expect(activeBody.data.public_debug_port).toBe(String(pubPort));
  expect(activeBody.data.ws.puppeteer).toBe(`ws://192.168.1.20:${pubPort}/session`);

  // Failed stop keeps the forwarder alive.
  const failStopRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/stop?user_id=${nativeFf.id}`),
    async () => Response.json({ code: -1, msg: "teardown unconfirmed", data: {} }),
  );
  expect((await failStopRes.json()).code).toBe(-1);
  expect(forwards.hasActive(nativeFf.id)).toBe(true);

  // Successful stop releases the forwarder even though profile is native Firefox.
  const okStopRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/stop?user_id=${nativeFf.id}`),
    async () => Response.json({ code: 0, msg: "success", data: {} }),
  );
  expect((await okStopRes.json()).code).toBe(0);
  expect(forwards.hasActive(nativeFf.id)).toBe(false);
});

test("native Firefox releases LAN forwarder on launcher.stop, dead active, reconcileOrphans, and dead HTTP stop", async () => {
  const nativeFf = seedProfile("native-ff-lifecycle");
  let isLive = true;
  const baseLauncher = {
    store,
    userDataDir: (id: string) => join(root, "profiles", id),
    bidiPortRange: { start: 15000, end: 19999 },
    stop: async () => {
      isLive = false;
      return true;
    },
    active: async () => isLive,
    certifiedActive: async () => isLive,
    profileDeletionBlocked: () => false,
    certifySurvivors: async () => ({ certified: 0, stopped: 0 }),
    reconcileOrphans: async () => ({ cleared: 0 }),
    start: async () => ({}),
  } as unknown as Launcher;
  const launcher = wrapLauncherWithRuyipage(baseLauncher);
  const forwards = ruyipagePortForwards(launcher);
  cleanup.push(() => forwards.closeAll());

  const targetPort = await freeLoopbackPort();
  const fwdStartPort = await freeLoopbackPort();
  const intercept = createRuyipageInterceptor({
    store,
    launcher,
    bidiPortRange: { start: fwdStartPort, end: fwdStartPort + 5 },
    resolveForwardTarget: (req) => {
      const host = new URL(req.url).hostname;
      return host === "127.0.0.1" ? null : { listenHost: "127.0.0.1", publicHost: host };
    },
  });

  const bindLanForwarder = async () => {
    const res = await intercept(
      new Request(`http://192.168.1.20:50400/api/v1/browser/start?user_id=${nativeFf.id}`),
      async () =>
        Response.json({
          code: 0,
          msg: "success",
          data: {
            debug_port: String(targetPort),
            ws: { puppeteer: `ws://127.0.0.1:${targetPort}/session` },
          },
        }),
    );
    expect(res.status).toBe(200);
    expect(forwards.hasActive(nativeFf.id)).toBe(true);
    expect(launcher.profileDeletionBlocked(nativeFf.id)).toBe(true);
  };

  // 1) Desktop UI stop via launcher.stop() releases forwarder and unblocks deletion.
  isLive = true;
  await bindLanForwarder();
  expect(await launcher.stop(nativeFf.id)).toBe(true);
  expect(forwards.hasActive(nativeFf.id)).toBe(false);
  expect(launcher.profileDeletionBlocked(nativeFf.id)).toBe(false);

  // 2) Crash / manual close: active() returning false releases forwarder.
  isLive = false;
  await bindLanForwarder();
  expect(await launcher.active(nativeFf.id)).toBe(false);
  expect(forwards.hasActive(nativeFf.id)).toBe(false);
  expect(launcher.profileDeletionBlocked(nativeFf.id)).toBe(false);

  // 3) Crash / orphan cleanup via reconcileOrphans() releases stale forwarder.
  await bindLanForwarder();
  await launcher.reconcileOrphans();
  expect(forwards.hasActive(nativeFf.id)).toBe(false);
  expect(launcher.profileDeletionBlocked(nativeFf.id)).toBe(false);

  // 4) HTTP stop returning code !== 0 when process is already dead still releases forwarder.
  isLive = false;
  await bindLanForwarder();
  const deadStopRes = await intercept(
    new Request(`http://192.168.1.20:50400/api/v1/browser/stop?user_id=${nativeFf.id}`),
    async () => Response.json({ code: -1, msg: "profile not running", data: {} }),
  );
  expect((await deadStopRes.json()).code).toBe(-1);
  expect(forwards.hasActive(nativeFf.id)).toBe(false);
  expect(launcher.profileDeletionBlocked(nativeFf.id)).toBe(false);
});
