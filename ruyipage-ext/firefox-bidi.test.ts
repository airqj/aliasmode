import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExport } from "../parse.ts";
import { ProfileStore } from "../store.ts";
import { Launcher, type HostProcessSnapshot } from "../launcher.ts";
import { handleRequest } from "../server.ts";
import type { Profile } from "../types.ts";
import {
  FPFILE,
  bidiPortRegistryFor,
  createRuyipageInterceptor,
  decorateBidiResponse,
  wrapLauncherWithRuyipage,
} from "./index.ts";

const cleanup: Array<() => void> = [];
let root = "";
let store: ProfileStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aliasmode-ff-bidi-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  store = new ProfileStore(":memory:");
  cleanup.push(() => store.close());
});

afterEach(() => {
  while (cleanup.length > 0) {
    cleanup.pop()!();
  }
});

function makeFirefoxProfile(id: string): Profile {
  const base = parseExport(`id=${id}\nname=${id}\n******************`).profiles[0]!;
  const profile: Profile = {
    ...base,
    id,
    name: id,
    engine: "firefox",
    firefox: {
      version: 1,
      runtimeVersion: "156.0.1-beta.36",
      config: { "navigator.userAgent": "Mozilla/5.0 Firefox/156.0" },
    },
  };
  store.upsertProfile(profile);
  return profile;
}

function makeChromiumProfile(id: string): Profile {
  const base = parseExport(`id=${id}\nname=${id}\n******************`).profiles[0]!;
  const profile: Profile = { ...base, id, name: id, engine: "chromium" };
  store.upsertProfile(profile);
  return profile;
}

function makeRuyiDir(id: string): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FPFILE), "seed:1\n", "utf8");
  return dir;
}

function makeMockLauncher(opts: {
  dataRoot?: string;
  receivedArgs?: string[][];
  shouldFailStart?: () => boolean;
  onOrigStart?: (id: string, args?: string[]) => void;
} = {}) {
  const receivedArgs = opts.receivedArgs ?? [];
  let closed = false;
  const sharedRuntime = {
    async start(input: { profileId: string; args?: string[] }) {
      receivedArgs.push(input.args ?? []);
      if (opts.shouldFailStart?.()) {
        throw new Error("mock firefox spawn failed");
      }
      closed = false;
      return {
        pid: 43210,
        owner: { pid: 43210, port: 44444, token: "tok", ws: "firefox://44444" },
      };
    },
    async close() {
      closed = true;
    },
  };
  const launcher = {
    store,
    dataRoot: opts.dataRoot ?? root,
    firefoxRuntime: sharedRuntime,
    userDataDir: (id: string) => join(opts.dataRoot ?? root, id),
    async start(id: string, args?: string[]) {
      opts.onOrigStart?.(id, args);
      const profile = store.getProfile(id);
      if (profile?.engine === "firefox") {
        // Simulate upstream validateForwardedLaunchArgs rejecting debug-port args
        for (const a of args ?? []) {
          if (a.startsWith("--remote-debugging-port")) {
            throw new Error(`firefox_arguments: disallowed ${a}`);
          }
        }
        const res = await (launcher.firefoxRuntime as typeof sharedRuntime).start({ profileId: id, args });
        store.recordLaunch({
          profileId: id,
          engine: "firefox",
          pid: res.pid,
          debugPort: res.owner.port,
          ws: res.owner.ws,
          startedAt: Date.now(),
        });
        return { ws: res.owner.ws, port: res.owner.port };
      }
      return { ws: "ws://127.0.0.1:9333/devtools/browser/1", port: 9333 };
    },
    async stop(id: string) {
      await sharedRuntime.close();
      store.clearLaunch(id);
      return closed;
    },
    async active(id: string) {
      return store.getLaunch(id) !== null;
    },
    async certifiedActive(id: string) {
      return store.getLaunch(id) !== null;
    },
    async captureLocalSession() {
      return true;
    },
    async certifySurvivors() {
      return { certified: 0, stopped: 0 };
    },
    async reconcileOrphans() {
      return { cleared: 0 };
    },
    profileDeletionBlocked() {
      return false;
    },
  };
  return { launcher: launcher as unknown as Launcher, sharedRuntime, receivedArgs };
}

describe("Native Firefox pinned BiDi port & caller arg stripping (T7-T11, T23)", () => {
  test("T7 & T8: pins a BiDi port on first Firefox start and reuses it across restart", async () => {
    makeFirefoxProfile("ff-pin");
    const { launcher, receivedArgs } = makeMockLauncher();
    const wrapped = wrapLauncherWithRuyipage(launcher, { probePort: () => true });

    await wrapped.start("ff-pin");
    expect(receivedArgs).toHaveLength(1);
    const firstPortArgs = receivedArgs[0]!.filter((a) => a.startsWith("--remote-debugging-port="));
    expect(firstPortArgs).toHaveLength(1);
    const port1 = Number(firstPortArgs[0]!.split("=")[1]);
    expect(port1).toBeGreaterThanOrEqual(15000);
    expect(port1).toBeLessThanOrEqual(19999);
    expect(bidiPortRegistryFor(wrapped, store).get("ff-pin")).toBe(port1);

    await wrapped.stop("ff-pin");
    await wrapped.start("ff-pin");
    expect(receivedArgs).toHaveLength(2);
    const secondPortArgs = receivedArgs[1]!.filter((a) => a.startsWith("--remote-debugging-port="));
    expect(secondPortArgs).toEqual([`--remote-debugging-port=${port1}`]);
  });

  test("T9: strips caller --remote-debugging-port=15999 for Firefox and uses pinned port", async () => {
    makeFirefoxProfile("ff-strip");
    const { launcher, receivedArgs } = makeMockLauncher();
    const wrapped = wrapLauncherWithRuyipage(launcher, { probePort: () => true });

    await wrapped.start("ff-strip", ["--remote-debugging-port=15999"]);
    const portArgs = receivedArgs[0]!.filter((a) => a.startsWith("--remote-debugging-port="));
    expect(portArgs).toHaveLength(1);
    expect(portArgs[0]).not.toBe("--remote-debugging-port=15999");
    expect(bidiPortRegistryFor(wrapped, store).get("ff-strip")).toBe(15000);
  });

  test("T10: strips caller --remote-debugging-port for Chromium without error", async () => {
    makeChromiumProfile("cr-strip");
    const seenArgs: (string[] | undefined)[] = [];
    const { launcher } = makeMockLauncher({
      onOrigStart: (_id, args) => seenArgs.push(args),
    });
    const wrapped = wrapLauncherWithRuyipage(launcher, { probePort: () => true });

    const res = await wrapped.start("cr-strip", ["--remote-debugging-port=15999", "--mute-audio"]);
    expect(res.port).toBe(9333);
    expect(seenArgs[0]).toEqual(["--mute-audio"]);
  });

  test("T11: skips preferred port when probe rejects it and updates registry", async () => {
    makeFirefoxProfile("ff-probe");
    const { launcher, receivedArgs } = makeMockLauncher();
    let blockedPort = 15000;
    const wrapped = wrapLauncherWithRuyipage(launcher, {
      probePort: (p) => p !== blockedPort,
    });
    bidiPortRegistryFor(wrapped, store).set("ff-probe", 15000);

    await wrapped.start("ff-probe");
    expect(receivedArgs[0]).toContain("--remote-debugging-port=15001");
    expect(bidiPortRegistryFor(wrapped, store).get("ff-probe")).toBe(15001);
    blockedPort = -1;
  });

  test("T23: rolls back newly allocated port on failure, preserves existing pinned port on failure, and isolates shared firefoxRuntime", async () => {
    makeFirefoxProfile("ff-new-fail");
    makeFirefoxProfile("ff-pinned-fail");
    const dirA = mkdtempSync(join(tmpdir(), "aliasmode-ff-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "aliasmode-ff-b-"));
    cleanup.push(() => rmSync(dirA, { recursive: true, force: true }));
    cleanup.push(() => rmSync(dirB, { recursive: true, force: true }));

    let fail = true;
    const { launcher: launcherA, sharedRuntime } = makeMockLauncher({
      dataRoot: dirA,
      shouldFailStart: () => fail,
    });
    const { launcher: launcherB } = makeMockLauncher({ dataRoot: dirB });
    (launcherB as unknown as { firefoxRuntime: unknown }).firefoxRuntime = sharedRuntime;

    const wrappedA = wrapLauncherWithRuyipage(launcherA, { probePort: () => true });
    const wrappedB = wrapLauncherWithRuyipage(launcherB, { probePort: () => true });

    // Shared runtime object itself must not be mutated
    expect((sharedRuntime as Record<PropertyKey, unknown>)[Symbol.for("aliasmodeBidiPortOwner")]).toBeUndefined();
    expect((launcherA as unknown as { firefoxRuntime: unknown }).firefoxRuntime).not.toBe(sharedRuntime);
    expect((launcherB as unknown as { firefoxRuntime: unknown }).firefoxRuntime).not.toBe(
      (launcherA as unknown as { firefoxRuntime: unknown }).firefoxRuntime,
    );

    // New profile fails -> port deleted
    await expect(wrappedA.start("ff-new-fail")).rejects.toThrow("mock firefox spawn failed");
    expect(bidiPortRegistryFor(wrappedA, store).get("ff-new-fail")).toBeNull();

    // Existing pinned profile fails -> port preserved
    bidiPortRegistryFor(wrappedA, store).set("ff-pinned-fail", 15432);
    await expect(wrappedA.start("ff-pinned-fail")).rejects.toThrow("mock firefox spawn failed");
    expect(bidiPortRegistryFor(wrappedA, store).get("ff-pinned-fail")).toBe(15432);

    // Second launcher uses its own registry B
    fail = false;
    await wrappedB.start("ff-new-fail");
    expect(bidiPortRegistryFor(wrappedB, store).get("ff-new-fail")).toBe(15000);
    expect(bidiPortRegistryFor(wrappedA, store).get("ff-new-fail")).toBeNull();
  });
});

describe("API interceptor & decorateBidiResponse (T12-T16, T19, T22)", () => {
  test("T12-T15, T22: native Firefox start/active (GET & POST) inject BiDi fields and keep ws.playwright", async () => {
    makeFirefoxProfile("ff-api");
    makeFirefoxProfile("ff-no-port");
    const { launcher } = makeMockLauncher();
    const reg = bidiPortRegistryFor(launcher, store);
    reg.set("ff-api", 15234);

    const interceptor = createRuyipageInterceptor({ store, launcher });

    // T12: GET start with ws.playwright
    const startRes = await interceptor(
      new Request("http://127.0.0.1:50400/api/v1/browser/start?user_id=ff-api"),
      async () =>
        Response.json({
          code: 0,
          msg: "success",
          data: {
            engine: "firefox",
            capabilities: { browserName: "firefox" },
            ws: { playwright: "ws://127.0.0.1:55555/pw" },
          },
        }),
    );
    const startJson = await startRes.json();
    expect(startJson.data.debug_port).toBe("15234");
    expect(startJson.data.webSocketUrl).toBe("ws://127.0.0.1:15234/session");
    expect(startJson.data.ws).toEqual({
      playwright: "ws://127.0.0.1:55555/pw",
      puppeteer: "ws://127.0.0.1:15234/session",
    });

    // T13 & T22: POST active without ws.playwright (owner unreachable)
    const activePostRes = await interceptor(
      new Request("http://127.0.0.1:50400/api/v1/browser/active?user_id=ff-api", { method: "POST" }),
      async () =>
        Response.json({
          code: 0,
          msg: "success",
          data: { status: "Active", engine: "firefox", capabilities: {} },
        }),
    );
    const activePostJson = await activePostRes.json();
    expect(activePostJson.data.debug_port).toBe("15234");
    expect(activePostJson.data.webSocketUrl).toBe("ws://127.0.0.1:15234/session");
    expect(activePostJson.data.ws.puppeteer).toBe("ws://127.0.0.1:15234/session");

    // T14: starting / Inactive without engine -> untouched
    for (const data of [
      { status: "Active", lifecycle: "starting" },
      { status: "Active", lifecycle: "stopping" },
      { status: "Active", lifecycle: "uncertain" },
      { status: "Inactive" },
    ]) {
      const res = await interceptor(
        new Request("http://127.0.0.1:50400/api/v1/browser/active?user_id=ff-api"),
        async () => Response.json({ code: 0, data }),
      );
      const body = await res.json();
      expect(body.data.debug_port).toBeUndefined();
      expect(body.data.webSocketUrl).toBeUndefined();
      expect(body.data.ws).toBeUndefined();
    }

    // T15: native Firefox without registry port -> untouched, never uses ws.playwright
    const noPortRes = await interceptor(
      new Request("http://127.0.0.1:50400/api/v1/browser/start?user_id=ff-no-port"),
      async () =>
        Response.json({
          code: 0,
          data: { engine: "firefox", ws: { playwright: "ws://127.0.0.1:61234/pw" } },
        }),
    );
    const noPortJson = await noPortRes.json();
    expect(noPortJson.data.debug_port).toBeUndefined();
    expect(noPortJson.data.webSocketUrl).toBeUndefined();
    expect(noPortJson.data.ws).toEqual({ playwright: "ws://127.0.0.1:61234/pw" });
  });

  test("T16: RuyiPage start/active synthesizes BiDi fields before LAN forwarding and drops ws.playwright", async () => {
    makeFirefoxProfile("ruyi-lan");
    makeRuyiDir("ruyi-lan");
    const { launcher } = makeMockLauncher();
    bidiPortRegistryFor(launcher, store).set("ruyi-lan", 15600);

    const interceptor = createRuyipageInterceptor({
      store,
      launcher,
      resolveForwardTarget: () => ({ listenHost: "192.168.1.50", publicHost: "192.168.1.50" }),
      ensureForwarder: async (_id, target, targetPort) => ({
        listenHost: target.listenHost,
        publicHost: target.publicHost,
        port: 15601,
        targetPort,
      }),
    });

    const startRes = await interceptor(
      new Request("http://192.168.1.50:50400/api/v1/browser/start?user_id=ruyi-lan", {
        method: "POST",
        headers: { host: "192.168.1.50:50400" },
      }),
      async () =>
        Response.json({
          code: 0,
          data: {
            engine: "firefox",
            capabilities: { browserName: "firefox" },
            ws: { playwright: "ws://127.0.0.1:59000/pw" },
          },
        }),
    );
    const body = await startRes.json();
    expect(body.data.debug_port).toBe("15600");
    expect(body.data.public_debug_port).toBe("15601");
    expect(body.data.webSocketUrl).toBe("ws://192.168.1.50:15601/session");
    expect(body.data.ws.puppeteer).toBe("ws://192.168.1.50:15601/session");
    expect(body.data.ws.playwright).toBeUndefined();

    const activeRes = await interceptor(
      new Request("http://192.168.1.50:50400/api/v1/browser/active?user_id=ruyi-lan", {
        method: "POST",
        headers: { host: "192.168.1.50:50400" },
      }),
      async () =>
        Response.json({
          code: 0,
          data: {
            status: "Active",
            lifecycle: "running",
            engine: "firefox",
            capabilities: ["firefox-native"],
          },
        }),
    );
    const activeBody = await activeRes.json();
    expect(activeBody.data.debug_port).toBe("15600");
    expect(activeBody.data.public_debug_port).toBe("15601");
    expect(activeBody.data.webSocketUrl).toBe("ws://192.168.1.50:15601/session");
    expect(activeBody.data.ws.puppeteer).toBe("ws://192.168.1.50:15601/session");
    expect(activeBody.data.ws.playwright).toBeUndefined();
  });

  test("T19 & T22: decorateBidiResponse decorates remote/cloud Firefox responses without LAN rewriting", async () => {
    makeFirefoxProfile("ff-remote");
    makeChromiumProfile("cr-remote");
    makeFirefoxProfile("ruyi-remote");
    makeRuyiDir("ruyi-remote");
    const { launcher } = makeMockLauncher();
    bidiPortRegistryFor(launcher, store).set("ff-remote", 15700);
    bidiPortRegistryFor(launcher, store).set("ruyi-remote", 15701);

    // Native Firefox start (POST)
    const ffStart = await decorateBidiResponse(
      new Request("http://192.168.1.50:50400/api/v1/browser/start?user_id=ff-remote", { method: "POST" }),
      Response.json({
        code: 0,
        data: { engine: "firefox", capabilities: {}, ws: { playwright: "ws://127.0.0.1:44444/pw" } },
      }),
      { launcher, store },
    );
    const ffStartJson = await ffStart.json();
    expect(ffStartJson.data.debug_port).toBe("15700");
    expect(ffStartJson.data.webSocketUrl).toBe("ws://127.0.0.1:15700/session");
    expect(ffStartJson.data.ws.puppeteer).toBe("ws://127.0.0.1:15700/session");
    expect(ffStartJson.data.ws.playwright).toBe("ws://127.0.0.1:44444/pw");

    // RuyiPage remote start without engine but valid debug_port (strips ws.playwright)
    const ruyiStart = await decorateBidiResponse(
      new Request("http://192.168.1.50:50400/api/v1/browser/start?user_id=ruyi-remote"),
      Response.json({
        code: 0,
        data: { debug_port: "15888", ws: { selenium: "http://127.0.0.1:15888", playwright: "ws://127.0.0.1:59999/pw" } },
      }),
      { launcher, store },
    );
    const ruyiStartJson = await ruyiStart.json();
    expect(ruyiStartJson.data.debug_port).toBe("15888");
    expect(ruyiStartJson.data.webSocketUrl).toBe("ws://127.0.0.1:15888/session");
    expect(ruyiStartJson.data.ws.puppeteer).toBe("ws://127.0.0.1:15888/session");
    expect(ruyiStartJson.data.ws.playwright).toBeUndefined();

    // Starting/Inactive without engine -> not decorated even if registry has port
    const inactive = await decorateBidiResponse(
      new Request("http://192.168.1.50:50400/api/v1/browser/active?user_id=ruyi-remote"),
      Response.json({ code: 0, data: { status: "Inactive" } }),
      { launcher, store },
    );
    expect((await inactive.json()).data.webSocketUrl).toBeUndefined();

    // Chromium -> untouched
    const cr = await decorateBidiResponse(
      new Request("http://192.168.1.50:50400/api/v1/browser/start?user_id=cr-remote"),
      Response.json({ code: 0, data: { debug_port: "9333", ws: { puppeteer: "ws://127.0.0.1:9333" } } }),
      { launcher, store },
    );
    expect((await cr.json()).data.webSocketUrl).toBeUndefined();
  });
});

function makeRealLauncherHarness() {
  const receivedFirefoxArgs: string[][] = [];
  const spawnedChromeArgs: string[][] = [];
  const navigatedUrls: string[][] = [];
  const reservation = {
    endpoint: "http://127.0.0.1:1",
    token: "a".repeat(64),
    generation: "11111111-1111-4111-8111-111111111111",
  };
  let ffBrowserAlive = false;
  let ffOwnerAlive = false;
  let chromePid = 5100;
  const aliveChromePids = new Set<number>();
  const aliveChromePorts = new Set<number>();
  const chromePidByPort = new Map<number, number>();

  const launcher = new Launcher({
    store,
    dataRoot: root,
    binaryPath: "/fake/cloakbrowser",
    chromiumRuntimeRoot: join(root, "runtimes"),
    firefoxBinaryPath: "/fake/firefox.exe",
    unsafeDisableIdentityGates: true,
    portProbe: () => true,
    ensureFirefoxFontPack: async (packRoot, pack) => join(packRoot, "firefox-fonts", pack.os, "fonts"),
    captureFingerprint: async () => null,
    ensureCookies: async () => ({ injected: false }),
    addNativeSessionCookies: async () => ({ injected: false }),
    ensureSearchProvider: async () => ({ status: "already-default", engine: "DuckDuckGo" }),
    applySession: async () => {},
    navigate: async (_ws, urls) => {
      navigatedUrls.push([...urls]);
    },
    log: () => {},
    spawn: (_bin, args) => {
      spawnedChromeArgs.push(args);
      const pid = chromePid++;
      const port = Number(args.find((a) => a.startsWith("--remote-debugging-port="))!.split("=")[1]);
      aliveChromePids.add(pid);
      aliveChromePorts.add(port);
      chromePidByPort.set(port, pid);
      return { pid, kill: () => aliveChromePids.delete(pid) };
    },
    fetch: async (url) => {
      const port = Number(url.match(/:(\d+)\//)?.[1] ?? "0");
      return {
        ok: aliveChromePorts.has(port),
        json: async () => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc` }),
      } as Response;
    },
    readProcessSnapshot: async (): Promise<HostProcessSnapshot> => ({
      incomplete: false,
      records: [
        ...(ffBrowserAlive
          ? [{ pid: 202, parentPid: 201, processGroupId: 201, startTime: "202", executablePath: "/fake/firefox.exe", argv: ["/fake/firefox.exe", "-profile", join(root, "real-ff"), "-juggler-pipe"] }]
          : []),
        ...(ffOwnerAlive
          ? [{ pid: 201, parentPid: 1, processGroupId: 201, startTime: "201", executablePath: "node", argv: ["node", "firefox-worker.mjs", `--aliasmode-firefox-owner=${reservation.generation}`] }]
          : []),
      ],
    }),
    findOwnedBrowserPids: async ({ debugPort }) => {
      const pid = chromePidByPort.get(debugPort);
      return pid !== undefined && aliveChromePids.has(pid) ? [pid] : [];
    },
    findProfileDirHolderPids: async () => [],
    isPidAlive: (pid) => (pid === 201 ? ffOwnerAlive : pid === 202 ? ffBrowserAlive : aliveChromePids.has(pid)),
    killPid: async (pid) => {
      if (pid === 201) ffOwnerAlive = false;
      if (pid === 202) ffBrowserAlive = false;
      aliveChromePids.delete(pid);
      for (const [port, ownerPid] of chromePidByPort) {
        if (ownerPid === pid) aliveChromePorts.delete(port);
      }
    },
    browserClose: async (ws) => {
      const port = Number(String(ws).match(/:(\d+)\//)?.[1] ?? "0");
      const pid = chromePidByPort.get(port);
      if (pid !== undefined) aliveChromePids.delete(pid);
      aliveChromePorts.delete(port);
      return true;
    },
    cdpReadyTimeoutMs: 1000,
    firefoxRuntime: {
      reserve: async () => reservation,
      start: async (input, hooks) => {
        receivedFirefoxArgs.push([...(input.args ?? [])]);
        ffOwnerAlive = true;
        await hooks?.onSpawn?.({ ...reservation, pid: 201, browserPid: 0 });
        ffBrowserAlive = true;
        const ready = { ...reservation, pid: 201, browserPid: 202 };
        await hooks?.onReady?.(ready);
        return ready;
      },
      call: async (_owner, op) => {
        if (!ffOwnerAlive || !ffBrowserAlive) throw new Error("owner is unavailable");
        if (op !== "status") return null as any;
        return {
          ...reservation,
          pid: 201,
          browserPid: 202,
          profileId: "real-ff",
          directory: join(root, "real-ff"),
          executablePath: "/fake/firefox.exe",
          hasPages: true,
          pageTargets: [{ id: "1", url: "https://example.com/" }],
        } as any;
      },
      close: async () => {
        ffBrowserAlive = false;
        ffOwnerAlive = false;
      },
    },
  });

  return {
    wrapped: wrapLauncherWithRuyipage(launcher),
    receivedFirefoxArgs,
    spawnedChromeArgs,
    navigatedUrls,
  };
}

describe("Real Launcher + handleRequest integration (T9, T10, T20)", () => {
  test("real Launcher: strips valid caller debug-port for Firefox & Chromium, keeps URLs/flags, and rejects out-of-range debug-port", async () => {
    makeFirefoxProfile("real-ff");
    makeChromiumProfile("real-cr");
    const { wrapped, receivedFirefoxArgs, spawnedChromeArgs, navigatedUrls } = makeRealLauncherHarness();

    // Firefox: caller --remote-debugging-port=15999 stripped before upstream validation; startup URL kept
    await wrapped.start("real-ff", ["--remote-debugging-port=15999", "https://example.com/"]);
    expect(receivedFirefoxArgs[0]).toEqual(["--remote-debugging-port=15000"]);
    expect(navigatedUrls[0]).toEqual(["https://example.com/"]);

    // Out-of-range port is NOT stripped -> upstream rejects safely
    await expect(wrapped.start("real-cr", ["--remote-debugging-port=99999"])).rejects.toThrow(/browser_launch\/preflight\/unexpected/);

    // Chromium: valid caller --remote-debugging-port=9222 stripped; launcher port 9333 + --no-first-run preserved
    await wrapped.start("real-cr", ["--remote-debugging-port=9222", "--no-first-run"]);
    const portFlags = spawnedChromeArgs[0]!.filter((a) => a.startsWith("--remote-debugging-port="));
    expect(portFlags).toEqual(["--remote-debugging-port=9333"]);
    expect(spawnedChromeArgs[0]).toContain("--no-first-run");

    await wrapped.stop("real-ff");
    await wrapped.stop("real-cr");
  });

  test("T20: real handleRequest + createRuyipageInterceptor returns AdsPower BiDi shape after core revert", async () => {
    makeFirefoxProfile("real-ff");
    const { wrapped } = makeRealLauncherHarness();
    const interceptor = createRuyipageInterceptor({ store, launcher: wrapped });

    const startReq = new Request(
      `http://127.0.0.1:50400/api/v1/browser/start?user_id=real-ff&launch_args=${encodeURIComponent(JSON.stringify(["--remote-debugging-port=15999"]))}`,
    );
    const startRes = await interceptor(startReq, () => handleRequest(startReq, wrapped, store));
    const startBody = await startRes.json();
    expect(startBody.code).toBe(0);
    expect(startBody.data).toMatchObject({
      engine: "firefox",
      debug_port: "15000",
      webSocketUrl: "ws://127.0.0.1:15000/session",
      ws: { puppeteer: "ws://127.0.0.1:15000/session" },
    });

    const activeReq = new Request("http://127.0.0.1:50400/api/v1/browser/active?user_id=real-ff");
    const activeRes = await interceptor(activeReq, () => handleRequest(activeReq, wrapped, store));
    const activeBody = await activeRes.json();
    expect(activeBody.code).toBe(0);
    expect(activeBody.data).toMatchObject({
      status: "Active",
      lifecycle: "running",
      engine: "firefox",
      debug_port: "15000",
      webSocketUrl: "ws://127.0.0.1:15000/session",
      ws: { puppeteer: "ws://127.0.0.1:15000/session" },
    });

    await wrapped.stop("real-ff");
  });
});
