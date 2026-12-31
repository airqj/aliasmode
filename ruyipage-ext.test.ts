import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileStore } from "./store.ts";
import { deterministicSeed } from "./fingerprint.ts";
import { proxyIdentityKey } from "./proxy.ts";
import type { Launcher } from "./launcher.ts";
import type { LaunchStartResult } from "./launcher.ts";
import type { Profile } from "./types.ts";
import { commandLineMatchesProfile, probeRuyipageProcess } from "./ruyipage-ext/process-runner.ts";
import { bidiPortRegistryFor } from "./ruyipage-ext/bidi-port-registry.ts";
import {
  FPFILE,
  META,
  RuyipageOwnerLeaseManager,
  buildRuyipageLaunchArgs,
  createRuyipageInterceptor,
  disableStaleGeolocation,
  effectiveRuyipageProxy,
  isRuyipageDir,
  mergeUserJs,
  normalizeFpfile,
  parseFpfile,
  readMeta,
  serializeFpfile,
  wrapLauncherWithRuyipage,
  writeMetaAtomic,
  type RuyipageEmulationConfig,
  type RuyipageRunnerHooks,
} from "./ruyipage-ext/index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

let root = "";
let store: ProfileStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aliasmode-ruyipage-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  store = new ProfileStore(":memory:");
  cleanup.push(() => store.close());
});

function seedProfile(id: string, overrides: Partial<Profile> = {}): Profile {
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
    firefox: { version: 1, runtimeVersion: "161.0", config: { "navigator.userAgent": "Mozilla/5.0 Firefox/161.0" } },
    ...overrides,
  };
  store.upsertProfile(profile);
  return profile;
}

function ruyiDir(id: string, meta?: Record<string, unknown>, fpfile = "navigator.userAgent:Mozilla/5.0 Firefox/161.0\n"): string {
  const dir = join(root, "profiles", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FPFILE), fpfile, "utf8");
  writeMetaAtomic(dir, {
    version: 1,
    lastProxyKey: "null",
    emulation: {
      screen_width: 1920,
      screen_height: 1080,
      timezone: "Asia/Shanghai",
      language: "zh-CN",
      ...(meta ?? {}),
    } as RuyipageEmulationConfig,
  });
  return dir;
}

test("mergeUserJs keeps user prefs, replaces proxy block and adds file upload pref", () => {
  const existing = [
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("network.proxy.type", 1);',
    'user_pref("network.proxy.http", "10.0.0.1");',
    'user_pref("network.proxy.http_port", 8080);',
    'user_pref("permissions.default.geo", 0);',
  ].join("\n");
  const out = mergeUserJs(existing, { type: "http", host: "127.0.0.1", port: "41234", user: "", pass: "" });
  expect(out).toContain('user_pref("browser.startup.homepage", "about:blank");');
  expect(out).toContain('user_pref("network.proxy.http", "127.0.0.1");');
  expect(out).toContain('user_pref("network.proxy.http_port", 41234);');
  expect(out).toContain('user_pref("network.proxy.ssl", "127.0.0.1");');
  expect(out).toContain('user_pref("media.peerconnection.ice.proxy_only", true);');
  expect(out).toContain('user_pref("dom.file.createInChild", true);');
  expect(out).toContain('user_pref("permissions.default.geo", 2);');
  expect(out).not.toContain('user_pref("permissions.default.geo", 0);');
  expect(out).not.toContain("10.0.0.1");
  expect(out.match(/network\.proxy\.type/g)?.length).toBe(1);

  const direct = mergeUserJs(out, null);
  expect(direct).toContain('user_pref("network.proxy.type", 0);');
  expect(direct).not.toContain("media.peerconnection.ice.proxy_only");
  expect(direct).toContain('user_pref("dom.file.createInChild", true);');
  expect(direct).toContain('user_pref("permissions.default.geo", 2);');

  const socks = mergeUserJs("", { type: "socks5", host: "127.0.0.1", port: "5000", user: "", pass: "" });
  expect(socks).toContain('user_pref("network.proxy.socks", "127.0.0.1");');
  expect(socks).toContain('user_pref("network.proxy.socks_remote_dns", true);');
});

test("mergeUserJs explicitly toggles blockMedia prefs on and back to defaults", () => {
  const existing = [
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("permissions.default.image", 3);',
    'user_pref("media.autoplay.default", 1);',
  ].join("\n");

  const blocked = mergeUserJs(existing, null, { blockMedia: true });
  expect(blocked).toContain('user_pref("browser.startup.homepage", "about:blank");');
  expect(blocked).toContain('user_pref("permissions.default.image", 2);');
  expect(blocked).toContain('user_pref("media.autoplay.default", 5);');
  expect(blocked.match(/permissions\.default\.image/g)?.length).toBe(1);
  expect(blocked.match(/media\.autoplay\.default/g)?.length).toBe(1);
  expect(mergeUserJs(blocked, null, { blockMedia: true })).toBe(blocked);

  const restored = mergeUserJs(blocked, null, { blockMedia: false });
  expect(restored).toContain('user_pref("permissions.default.image", 1);');
  expect(restored).toContain('user_pref("media.autoplay.default", 0);');
  expect(restored).not.toContain('user_pref("permissions.default.image", 2);');
  expect(restored).not.toContain('user_pref("media.autoplay.default", 5);');
  expect(mergeUserJs(restored, null)).toBe(restored);
});

test("buildRuyipageLaunchArgs matches the Firefox 161 contract", () => {
  const args = buildRuyipageLaunchArgs({
    userDataDir: "/tmp/p",
    fpfilePath: "/tmp/p/fpfile.txt",
    bidiPort: 9500,
    extraArgs: ["--remote-debugging-port=9222", "--remote-debugging-address=127.0.0.1", "--width", "800", "--height", "600", "--lang=zh-CN"],
  });
  expect(args.slice(0, 10)).toEqual([
    "-profile", "/tmp/p",
    "--fpfile=/tmp/p/fpfile.txt",
    "-no-remote",
    "--new-instance",
    "-remote-allow-system-access",
    "--remote-debugging-port", "9500",
    "-url", "about:blank",
  ]);
  expect(args).toContain("--lang=zh-CN");
  expect(args).not.toContain("--width");
  expect(args).not.toContain("800");
  expect(args).not.toContain("--height");
  expect(args).not.toContain("600");
  expect(args.some((a) => a.startsWith("--remote-debugging-port=9222"))).toBe(false);
});

test("disableStaleGeolocation patches only the geolocation lines and meta", () => {
  const dir = ruyiDir("geo", { "geolocation.enabled": true, "geolocation.latitude": 31.2, "geolocation.longitude": 121.4 });
  const fp = [
    "navigator.userAgent:Mozilla/5.0 Firefox/161.0",
    "geolocation.enabled:true",
    "geolocation.latitude:31.2",
    "geolocation.longitude:121.4",
    "geolocation.accuracy:15000",
    "latitude:31.2",
    "screen.width:1920",
  ].join("\n");
  writeFileSync(join(dir, FPFILE), `${fp}\n`, "utf8");
  const meta = readMeta(dir)!;
  const next = disableStaleGeolocation(dir, meta);
  expect(next.emulation["geolocation.enabled"]).toBe(false);
  expect(next.emulation["geolocation.latitude"]).toBeUndefined();
  const text = readFileSync(join(dir, FPFILE), "utf8");
  expect(text).toContain("geolocation.enabled:false\n");
  expect(text).not.toMatch(/geolocation\.latitude:/);
  expect(text).not.toMatch(/^latitude:/m);
  expect(text).toContain("navigator.userAgent:Mozilla/5.0 Firefox/161.0\n");
  expect(text).toContain("screen.width:1920\n");
});

test("disableStaleGeolocation tolerates CRLF fpfile without gluing lines", () => {
  const dir = ruyiDir("geo-crlf", { "geolocation.enabled": true, "geolocation.latitude": 31.2 });
  const lines = [
    "webrtc.ice_proxy_only:true",
    "timezone:Asia/Shanghai",
    "language:zh-CN,zh,en",
    "geolocation.enabled:true",
    "geolocation.latitude:31.2",
    "geolocation.longitude:121.4",
    "geolocation.accuracy:15000",
    "geolocation.timestamp:now",
    "geolocation.permission:prompt",
    "screen.width:1920",
  ];
  writeFileSync(join(dir, FPFILE), `${lines.join("\r\n")}\r\n`, "utf8");
  disableStaleGeolocation(dir, readMeta(dir)!);
  const text = readFileSync(join(dir, FPFILE), "utf8");
  expect(text).not.toContain("\r");
  expect(text).toContain("language:zh-CN,zh,en\ngeolocation.enabled:false\n");
  expect(text).not.toMatch(/geolocation\.(?:latitude|longitude|accuracy):/);
  expect(text).toContain("geolocation.timestamp:now\n");
  expect(text).toContain("screen.width:1920\n");
  expect(text).not.toMatch(/\n\n/);
});

test("disableStaleGeolocation repairs an already mangled CRLF fpfile", () => {
  const dir = ruyiDir("geo-mangled", { "geolocation.enabled": false });
  const mangled = [
    "webrtc.ice_proxy_only:true\r",
    "timezone:Asia/Shanghai\r",
    "language:zh-CN,zh,en\rgeolocation.enabled:false\n" +
      "\r\r\r\r\r\r\r\n" +
      "geolocation.timestamp:now\r",
    "geolocation.permission:prompt\r",
    "screen.width:1920",
  ].join("\n") + "\n";
  writeFileSync(join(dir, FPFILE), mangled, "utf8");
  disableStaleGeolocation(dir, readMeta(dir)!);
  const text = readFileSync(join(dir, FPFILE), "utf8");
  expect(text).toBe([
    "webrtc.ice_proxy_only:true",
    "timezone:Asia/Shanghai",
    "language:zh-CN,zh,en",
    "geolocation.enabled:false",
    "geolocation.timestamp:now",
    "geolocation.permission:prompt",
    "screen.width:1920",
  ].join("\n") + "\n");
});

test("fpfile parse/serialize keeps colons in values, order, and unknown lines", () => {
  const entries = parseFpfile(
    [
      "timezone:Asia/Shanghai",
      "useragent:Mozilla/5.0 (Windows; x:y) Firefox/161.0",
      "geolocation.enabled : true",
      "geolocation.latitude:31.2",
      "# stray line without colon",
      "geolocation.enabled:true",
      "",
    ].join("\r\n"),
  );
  expect(entries).toEqual([
    { key: "timezone", value: "Asia/Shanghai" },
    { key: "useragent", value: "Mozilla/5.0 (Windows; x:y) Firefox/161.0" },
    { key: "geolocation.enabled", value: " true" },
    { key: "geolocation.latitude", value: "31.2" },
    { raw: "# stray line without colon" },
    { key: "geolocation.enabled", value: "true" },
  ]);
  const text = serializeFpfile(entries);
  expect(text).toBe(
    [
      "timezone:Asia/Shanghai",
      "useragent:Mozilla/5.0 (Windows; x:y) Firefox/161.0",
      "geolocation.enabled: true",
      "geolocation.latitude:31.2",
      "# stray line without colon",
      "geolocation.enabled:true",
    ].join("\n") + "\n",
  );
  expect(normalizeFpfile("a:1\r\nb:2\rc:3\n\n")).toBe("a:1\nb:2\nc:3\n");
});

test("disableStaleGeolocation inserts the kill switch when the key is absent", () => {
  const dir = ruyiDir("geo-absent", { "geolocation.enabled": true });
  writeFileSync(
    join(dir, FPFILE),
    "timezone:Asia/Shanghai\r\nlanguage:zh-CN,zh,en\r\nuseragent:Mozilla/5.0 (x:y)\r\n",
    "utf8",
  );
  disableStaleGeolocation(dir, readMeta(dir)!);
  expect(readFileSync(join(dir, FPFILE), "utf8")).toBe(
    [
      "timezone:Asia/Shanghai",
      "language:zh-CN,zh,en",
      "useragent:Mozilla/5.0 (x:y)",
      "geolocation.enabled:false",
    ].join("\n") + "\n",
  );
});

test("parseFpfile ignores whitespace-only lines and disableStaleGeolocation dedupes enabled switch", () => {
  expect(normalizeFpfile("a:1\n   \t \nb:2\n")).toBe("a:1\nb:2\n");
  const dir = ruyiDir("geo-dupe", { "geolocation.enabled": true });
  writeFileSync(
    join(dir, FPFILE),
    "timezone:Asia/Shanghai\ngeolocation.enabled:true\ngeolocation.latitude:31.2\ngeolocation.enabled:true\n",
    "utf8",
  );
  disableStaleGeolocation(dir, readMeta(dir)!);
  expect(readFileSync(join(dir, FPFILE), "utf8")).toBe(
    "timezone:Asia/Shanghai\ngeolocation.enabled:false\n",
  );
});

function fakeLauncher(origCalls: string[] = []): Launcher {
  const fake: Record<string, any> = {
    store,
    userDataDir: (id: string) => join(root, "profiles", id),
    async start() { origCalls.push("start"); throw new Error("unexpected original start"); },
    async stop() { origCalls.push("stop"); return true; },
    async active() { origCalls.push("active"); return false; },
    async certifiedActive() { origCalls.push("certifiedActive"); return false; },
    async captureLocalSession(id: string) { origCalls.push(`capture:${id}`); return true; },
    async certifySurvivors() { origCalls.push("certifySurvivors"); return { certified: 0, stopped: 0 }; },
    async reconcileOrphans() { origCalls.push("reconcileOrphans"); return { cleared: 0 }; },
    profileDeletionBlocked() { origCalls.push("profileDeletionBlocked"); return false; },
  };
  return fake as unknown as Launcher;
}

function hooks(overrides: Partial<RuyipageRunnerHooks> = {}) {
  const state = { spawns: 0, ready: 0, killed: [] as number[], pid: 4321 };
  const base: RuyipageRunnerHooks = {
    resolveBinary: () => ({ path: "/fake/firefox", major: 161 }),
    spawnFirefox: () => ({ pid: state.pid }),
    waitReady: async () => { state.ready++; },
    isProcessAlive: async () => true,
    stopProcess: async (pid) => { state.killed.push(pid); return true; },
    syncUserJs: () => {},
    syncFirefoxAddons: () => ({ assigned: 0, missing: [] }),
    ...overrides,
  };
  return { state, hooks: base };
}

test("non-ruyipage profiles pass straight through the wrapped launcher", async () => {
  seedProfile("chromium-one");
  const calls: string[] = [];
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(calls), hooks().hooks);
  await expect(launcher.start("chromium-one")).rejects.toThrow("unexpected original start");
  expect(await launcher.stop("chromium-one")).toBe(true);
  expect(calls).toEqual(["start", "stop"]);
});

test("start launches ruyipage, records no firefoxOwner and keeps the BiDi port stable", async () => {
  seedProfile("ruyi-one");
  ruyiDir("ruyi-one");
  let spawns = 0;
  const { state, hooks: h } = hooks({ spawnFirefox: () => { spawns++; return { pid: 4321 }; } });
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  const first = await launcher.start("ruyi-one", ["--lang=zh-CN"]);
  expect(first.port).toBeGreaterThanOrEqual(15000);
  expect(first.port).toBeLessThanOrEqual(19999);
  expect(first.ws).toBe(`ws://127.0.0.1:${first.port}/session`);
  const row = store.getLaunch("ruyi-one")!;
  expect(row.firefoxOwner).toBeUndefined();
  expect(row.engine).toBe("firefox");
  expect(spawns).toBe(1);
  expect(state.ready).toBe(1);
  expect(await launcher.active("ruyi-one")).toBe(true);
  expect(await launcher.stop("ruyi-one")).toBe(true);
  expect(store.getLaunch("ruyi-one")).toBeNull();
  const second = await launcher.start("ruyi-one");
  expect(spawns).toBe(2);
  expect(second.port).toBe(first.port);
  expect(bidiPortRegistryFor(launcher, store).get("ruyi-one")).toBe(first.port);
});

test("captureLocalSession is skipped for RuyiPage profiles and passes through otherwise", async () => {
  seedProfile("ruyi-capture");
  ruyiDir("ruyi-capture");
  seedProfile("chromium-capture");
  const calls: string[] = [];
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(calls), hooks().hooks);
  expect(await launcher.captureLocalSession("ruyi-capture")).toBe(false);
  expect(calls).toEqual([]);
  expect(await launcher.captureLocalSession("chromium-capture")).toBe(true);
  expect(calls).toEqual(["capture:chromium-capture"]);
});

test("process probe keeps RuyiPage launches when the command line cannot be read", async () => {
  const dir = "C:\\Users\\Test\\profiles\\ruyi";
  expect(commandLineMatchesProfile('firefox.exe -profile "c:/users/test/profiles/ruyi"', dir, true)).toBe(true);
  expect(commandLineMatchesProfile("firefox.exe -profile /tmp/other", dir, true)).toBe(false);
  const pidExists = () => true;
  expect(await probeRuyipageProcess(42, dir, 15000, {
    pidExists,
    readCommandLine: async () => "",
    canConnect: async () => false,
  })).toBe("unknown");
  expect(await probeRuyipageProcess(42, dir, 15000, {
    pidExists,
    readCommandLine: async () => "",
    canConnect: async () => true,
  })).toBe("alive");
  expect(await probeRuyipageProcess(42, dir, 15000, {
    pidExists: () => false,
    readCommandLine: async () => dir,
    canConnect: async () => true,
  })).toBe("dead");
  expect(await probeRuyipageProcess(42, dir, 15000, {
    pidExists,
    readCommandLine: async () => "firefox.exe -profile C:\\Other",
    canConnect: async () => true,
  })).toBe("dead");
});

test("concurrent starts coalesce; different launch args conflict", async () => {
  seedProfile("ruyi-two");
  ruyiDir("ruyi-two");
  let releaseReady: () => void = () => {};
  const readyGate = new Promise<void>((resolve) => { releaseReady = resolve; });
  let spawns = 0;
  const { hooks: h } = hooks({
    spawnFirefox: () => { spawns++; return { pid: 5001 }; },
    waitReady: async () => { await readyGate; },
  });
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  const a = launcher.start("ruyi-two", ["--remote-debugging-port=54001"]);
  const b = launcher.start("ruyi-two", ["--remote-debugging-port=54002", "--width", "1280"]);
  await expect(launcher.start("ruyi-two", ["--headless"])).rejects.toThrow("mode_conflict");
  expect(await launcher.active("ruyi-two")).toBe(true);
  expect(launcher.profileDeletionBlocked("ruyi-two")).toBe(true);
  releaseReady();
  const [ra, rb] = await Promise.all([a, b]);
  expect(spawns).toBe(1);
  expect(ra.port).toBe(rb.port);
  expect(store.listLaunches().filter((l) => l.profileId === "ruyi-two").length).toBe(1);
});

test("stop called during start waits for the spawn and terminates it", async () => {
  seedProfile("ruyi-three");
  ruyiDir("ruyi-three");
  let releaseReady: () => void = () => {};
  const readyGate = new Promise<void>((resolve) => { releaseReady = resolve; });
  const killed: number[] = [];
  const { hooks: h } = hooks({
    spawnFirefox: () => ({ pid: 6001 }),
    waitReady: async () => { await readyGate; },
    stopProcess: async (pid) => { killed.push(pid); return true; },
  });
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  const startPromise = launcher.start("ruyi-three");
  const stopPromise = launcher.stop("ruyi-three");
  releaseReady();
  await startPromise;
  expect(await stopPromise).toBe(true);
  expect(killed).toEqual([6001]);
  expect(store.getLaunch("ruyi-three")).toBeNull();
});

test("start failure rolls the port back to prev (or null) and clears the launch", async () => {
  seedProfile("ruyi-four");
  ruyiDir("ruyi-four");
  const { hooks: h } = hooks({
    spawnFirefox: () => ({ pid: 7001 }),
    waitReady: async () => { throw new Error("BiDi timeout"); },
  });
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  bidiPortRegistryFor(launcher, store).set("ruyi-four", 15410);
  await expect(launcher.start("ruyi-four")).rejects.toThrow("BiDi timeout");
  expect(bidiPortRegistryFor(launcher, store).get("ruyi-four")).toBe(15410);
  expect(store.getLaunch("ruyi-four")).toBeNull();
  expect(launcher.profileDeletionBlocked("ruyi-four")).toBe(false);

  const fresh = hooks({ waitReady: async () => { throw new Error("BiDi timeout"); } });
  const launcher2 = wrapLauncherWithRuyipage(fakeLauncher(), fresh.hooks);
  seedProfile("ruyi-five");
  ruyiDir("ruyi-five");
  await expect(launcher2.start("ruyi-five")).rejects.toThrow("BiDi timeout");
  expect(bidiPortRegistryFor(launcher2, store).get("ruyi-five")).toBeNull();
});

test("reconcileOrphans clears dead ruyipage launches and keeps live ones", async () => {
  seedProfile("ruyi-dead");
  ruyiDir("ruyi-dead");
  const alive = hooks();
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), {
    ...alive.hooks,
    isProcessAlive: async (pid) => pid === 8101,
  });
  store.recordLaunch({ profileId: "ruyi-dead", engine: "firefox", pid: 8100, debugPort: 9401, ws: "ws://dead", startedAt: 1 });
  seedProfile("ruyi-live");
  ruyiDir("ruyi-live");
  store.recordLaunch({ profileId: "ruyi-live", engine: "firefox", pid: 8101, debugPort: 9402, ws: "ws://live", startedAt: 2 });
  const result = await launcher.reconcileOrphans();
  expect(result.cleared).toBe(1);
  expect(store.getLaunch("ruyi-dead")).toBeNull();
  expect(store.getLaunch("ruyi-live")).not.toBeNull();
});

const baseEmulation: RuyipageEmulationConfig = {
  screen_width: 1920,
  screen_height: 1080,
  timezone: "Asia/Shanghai",
  language: "zh-CN",
  language_primary: "zh-CN",
  "geolocation.enabled": false,
};

function fakeNextUserList(payload: any) {
  return async () => Response.json(payload);
}

const longId = "a".repeat(32);

test("create: custom user_id + deterministicSeed + sidecars", async () => {
  const dirs = join(root, "profiles", longId);
  let calledGeo = 0;
  const interceptor = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher(),
    geoipFetch: async () => { calledGeo++; return { json: async () => ({}) }; },
    generateFpfile: async () => ({
      fpfileContent: "navigator.userAgent:Mozilla/5.0 Firefox/161.0\ngeolocation.enabled:false\n",
      emulation: baseEmulation,
    }),
    resolveBinary: () => ({ path: "/fake/firefox", major: 161 }),
  });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: longId,
      name: "",
      group_id: "0",
      domain_name: "xiaohongshu.com",
      user_proxy_config: { proxy_host: "1.2.3.4", proxy_port: "8080", proxy_type: "http", proxy_user: "", proxy_password: "" },
      fingerprint_config: { timezone: "Asia/Tokyo", language: "ja-JP", screen_resolution: "1920_1080" },
      firefox_runtime: "ruyipage",
    }),
  });
  const res = await interceptor(req, async () => { throw new Error("should not pass through"); });
  const json = await res.json() as any;
  expect(json.code).toBe(0);
  expect(json.data.id).toBe(longId);
  expect(calledGeo).toBe(0);
  const profile = store.getProfile(longId)!;
  expect(profile.fingerprintSeed).toBe(deterministicSeed(longId));
  expect(profile.name).toBe(longId);
  expect(profile.timezone).toBe("Asia/Tokyo");
  expect(profile.locale).toBe("ja-JP");
  expect(profile.proxy?.host).toBe("1.2.3.4");
  expect(isRuyipageDir(dirs)).toBe(true);
  const meta = readMeta(dirs)!;
  expect(meta.lastProxyKey).toBe(proxyIdentityKey(profile.proxy));
  expect(meta.emulation.timezone).toBe("Asia/Tokyo");
  expect(meta.emulation["geolocation.enabled"]).toBe(false);
  expect(readFileSync(join(dirs, "user.js"), "utf8")).toContain('user_pref("dom.file.createInChild", true);');
  expect(readFileSync(join(dirs, "user.js"), "utf8")).toContain('user_pref("permissions.default.geo", 2);');
  expect(existsSync(join(dirs, META))).toBe(true);
});

test("create: blank custom user id rejects existing, trashed and case-variant ids", async () => {
  const existing = "b".repeat(32);
  seedProfile(existing);
  const interceptor = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher(),
    generateFpfile: async () => ({ fpfileContent: "x\n", emulation: baseEmulation }),
  });
  const mk = (id: string) => new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: id, engine: "firefox", firefox_runtime: "ruyipage" }),
  });
  let res = await interceptor(mk(existing), async () => { throw new Error("no"); });
  expect((await res.json() as any).code).toBe(-1);

  res = await interceptor(mk(existing.toUpperCase()), async () => { throw new Error("no"); });
  expect((await res.json() as any).code).toBe(-1);

  const trashed = "c".repeat(32);
  seedProfile(trashed);
  store.trashProfile(trashed);
  res = await interceptor(mk(trashed), async () => { throw new Error("no"); });
  expect((await res.json() as any).code).toBe(-1);
});

test("create: non-ruyipage request passes through untouched", async () => {
  let passed = false;
  const interceptor = createRuyipageInterceptor({ store, launcher: fakeLauncher() });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ engine: "chromium", name: "chrome" }),
  });
  const res = await interceptor(req, async () => {
    passed = true;
    const body = await req.json() as any;
    expect(body.name).toBe("chrome");
    return Response.json({ code: 0, data: { id: "from-upstream" } });
  });
  expect(passed).toBe(true);
  expect((await res.json() as any).data.id).toBe("from-upstream");
});

test("create: invalid timezone fails cleanly and removes the directory", async () => {
  const id = "d".repeat(32);
  const interceptor = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher(),
    generateFpfile: async () => ({ fpfileContent: "x\n", emulation: baseEmulation }),
  });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: id, name: "x", fingerprint_config: { timezone: "Not/AZone" }, firefox_runtime: "ruyipage" }),
  });
  const res = await interceptor(req, async () => { throw new Error("no"); });
  expect((await res.json() as any).code).toBe(-1);
  expect(existsSync(join(root, "profiles", id))).toBe(false);
});

test("create: explicit timezone/locale are backfilled after attachTimezones and survive", async () => {
  const id = "e".repeat(32);
  const interceptor = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher(),
    generateFpfile: async (_args) => {
      return { fpfileContent: "x\n", emulation: { ...baseEmulation, timezone: "America/New_York", language: "en-US" } };
    },
  });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: id,
      name: "explicit",
      firefox_runtime: "ruyipage",
      fingerprint_config: { timezone: "Europe/Berlin", language: "de-DE" },
    }),
  });
  const res = await interceptor(req, async () => { throw new Error("no"); });
  expect((await res.json() as any).code).toBe(0);
  const profile = store.getProfile(id)!;
  expect(profile.timezone).toBe("Europe/Berlin");
  expect(profile.locale).toBe("de-DE");
  const meta = readMeta(join(root, "profiles", id))!;
  expect(meta.emulation.timezone).toBe("Europe/Berlin");
  expect(meta.emulation.language).toBe("de-DE");
});

test("list enriches profiles with user_proxy_config, firefox_runtime and fingerprint_config", async () => {
  const id = "f".repeat(32);
  const profile = seedProfile(id, {
    proxy: { type: "http", host: "9.9.9.9", port: "3128", user: "u", pass: "p" },
    timezone: "Asia/Shanghai",
  });
  ruyiDir(id, { timezone: "Asia/Shanghai" });
  const interceptor = createRuyipageInterceptor({ store, launcher: fakeLauncher() });
  const res = await interceptor(
    new Request(`http://127.0.0.1:50400/api/v1/user/list?user_id=${id}`, { method: "GET" }),
    fakeNextUserList({ code: 0, data: { list: [{ user_id: id, name: "x" }] } }),
  );
  const json = await res.json() as any;
  const item = json.data.list[0];
  expect(item.user_proxy_config).toEqual({
    proxy_soft: "other",
    proxy_type: profile.proxy!.type,
    proxy_host: "9.9.9.9",
    proxy_port: "3128",
    proxy_user: "u",
    proxy_password: "p",
  });
  expect(item.firefox_runtime).toBe("ruyipage");
  expect(item.engine).toBe("firefox");
  expect(item.fingerprint_config.timezone).toBe("Asia/Shanghai");
  expect(item.fingerprint_config.screen_width).toBe(1920);
});

test("update clones the request before next() so the body survives and metadata refreshes", async () => {
  const id = "g".repeat(32);
  const oldProxy = { type: "http" as const, host: "1.1.1.1", port: "8080", user: "", pass: "" };
  seedProfile(id, { proxy: oldProxy });
  const dir = ruyiDir(id, { "geolocation.enabled": true, "geolocation.latitude": 1, "geolocation.longitude": 2 });
  writeMetaAtomic(dir, {
    version: 1,
    lastProxyKey: proxyIdentityKey(oldProxy),
    emulation: { ...baseEmulation, "geolocation.enabled": true, "geolocation.latitude": 1, "geolocation.longitude": 2 },
  });
  const interceptor = createRuyipageInterceptor({ store, launcher: fakeLauncher() });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: id, name: "renamed", user_proxy_config: { proxy_soft: "no_proxy" } }),
  });
  const res = await interceptor(req, async () => {
    const body = await req.json() as any; // original handler consumes the body
    expect(body.user_id).toBe(id);
    store.upsertProfile({ ...store.getProfile(id)!, name: "renamed", proxy: null });
    return Response.json({ code: 0, msg: "success", data: {} });
  });
  expect((await res.json() as any).code).toBe(0);
  const meta = readMeta(dir)!;
  expect(meta.lastProxyKey).toBe(proxyIdentityKey(null));
  expect(meta.emulation["geolocation.enabled"]).toBe(false);
  expect(meta.emulation["geolocation.latitude"]).toBeUndefined();
});

test("browser/start response gains firefox_runtime and fingerprint_config for ruyipage profiles", async () => {
  const id = "h".repeat(32);
  seedProfile(id);
  ruyiDir(id, { timezone: "Asia/Shanghai" });
  const interceptor = createRuyipageInterceptor({ store, launcher: fakeLauncher() });
  const res = await interceptor(
    new Request(`http://127.0.0.1:50400/api/v1/browser/start?user_id=${id}`, { method: "GET" }),
    async () => Response.json({ code: 0, data: { ws: { puppeteer: "ws://127.0.0.1:9400/session" }, debug_port: "9400" } }),
  );
  const json = await res.json() as any;
  expect(json.data.firefox_runtime).toBe("ruyipage");
  expect(json.data.fingerprint_config.timezone).toBe("Asia/Shanghai");
  expect(json.data.debug_port).toBe("9400");
});

test("effectiveRuyipageProxy converts authenticated socks5 proxy to local http relay", () => {
  const effective = effectiveRuyipageProxy(
    { type: "socks5", host: "1.2.3.4", port: "1080", user: "u", pass: "p" },
    { port: 43111, close() {} },
  );
  expect(effective).toEqual({
    type: "http",
    host: "127.0.0.1",
    port: "43111",
    user: "",
    pass: "",
  });
  const js = mergeUserJs("", effective);
  expect(js).toContain('pref("network.proxy.http", "127.0.0.1");');
  expect(js).toContain('pref("network.proxy.http_port", 43111);');
  expect(js).not.toContain('pref("network.proxy.socks"');
});

test("certifySurvivors counts live ruyipage once and stops survivor if auth relay cannot rebind", async () => {
  seedProfile("ruyi-survive-ok");
  ruyiDir("ruyi-survive-ok");
  store.recordLaunch({
    profileId: "ruyi-survive-ok",
    engine: "firefox",
    pid: 9101,
    debugPort: 15101,
    ws: "ws://127.0.0.1:15101/session",
    startedAt: 100,
    binaryPath: "/bin/firefox",
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
  });

  seedProfile("ruyi-survive-no-relay", {
    proxy: { type: "socks5", host: "1.2.3.4", port: "1080", user: "u", pass: "p" },
  });
  ruyiDir("ruyi-survive-no-relay");
  store.recordLaunch({
    profileId: "ruyi-survive-no-relay",
    engine: "firefox",
    pid: 9102,
    debugPort: 15102,
    ws: "ws://127.0.0.1:15102/session",
    startedAt: 100,
    binaryPath: "/bin/firefox",
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
    // relayPort omitted -> cannot rebind
  });

  // Also seed a non-ruyipage row so origCertifySurvivors runs and we verify no double count
  seedProfile("chrome-survive");
  mkdirSync(join(root, "profiles", "chrome-survive"), { recursive: true });
  store.recordLaunch({
    profileId: "chrome-survive",
    engine: "chromium",
    pid: 9103,
    debugPort: 9503,
    ws: "ws://127.0.0.1:9503/devtools",
    startedAt: 100,
    binaryPath: "/bin/chrome",
    binarySha256: "abc",
    personaDigest: "def",
    headless: false,
  });

  const stoppedPids: number[] = [];
  const { hooks: h } = hooks({
    isProcessAlive: async () => true,
    stopProcess: async (pid) => { stoppedPids.push(pid); return true; },
  });
  const baseLauncher = fakeLauncher();
  baseLauncher.certifySurvivors = async () => ({
    certified: store.listLaunches().length, // simulates upstream scanning all rows including ruyipage
    stopped: 0,
  });
  const launcher = wrapLauncherWithRuyipage(baseLauncher, h);
  const res = await launcher.certifySurvivors();
  expect(res).toEqual({ certified: 2, stopped: 1 });
  expect(stoppedPids).toEqual([9102]);
  expect(store.getLaunch("ruyi-survive-no-relay")).toBeNull();
  expect(store.getLaunch("ruyi-survive-ok")).not.toBeNull();
});

test("create response returns id, user_id and name", async () => {
  const id = "k".repeat(32);
  const interceptor = createRuyipageInterceptor({
    store,
    launcher: fakeLauncher(),
    generateFpfile: async () => ({ fpfileContent: "x\n", emulation: baseEmulation }),
  });
  const req = new Request("http://127.0.0.1:50400/api/v1/user/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: id,
      name: "my-ruyi-profile",
      firefox_runtime: "ruyipage",
    }),
  });
  const res = await interceptor(req, async () => { throw new Error("no"); });
  const json = await res.json() as any;
  expect(json.code).toBe(0);
  expect(json.data).toEqual({
    id,
    user_id: id,
    name: "my-ruyi-profile",
  });
});

test("mergeUserJs enforces extensions.autoDisableScopes=0 across overrides, syntax variants, deletion, and idempotency", () => {
  const withVariants = [
    'user_pref("browser.startup.homepage", "about:home");',
    "  user_pref( 'extensions.autoDisableScopes' ,  15 );",
    'user_pref ("extensions.autoDisableScopes", 3);',
    'user_pref("extensions.autoDisableScopes", 7);',
    'user_pref("extensions.enabledScopes", 1);',
    'user_pref("extensions.startupScanScopes", 0);',
    'user_pref("dom.file.createInChild", false);',
    'user_pref("permissions.default.geo", 1);',
  ].join("\n");
  const proxy = { type: "http" as const, host: "127.0.0.1", port: "41234", user: "", pass: "" };

  const merged = mergeUserJs(withVariants, proxy);
  expect(merged).toContain('user_pref("browser.startup.homepage", "about:home");');
  expect(merged).toContain('user_pref("extensions.autoDisableScopes", 0);');
  expect(merged).not.toMatch(/extensions\.autoDisableScopes["']\s*,\s*(?:15|7|3)/);
  expect(merged.match(/extensions\.autoDisableScopes/g)?.length).toBe(1);
  expect(merged).toContain('user_pref("extensions.enabledScopes", 15);');
  expect(merged).toContain('user_pref("extensions.startupScanScopes", 15);');
  expect(merged.match(/extensions\.enabledScopes/g)?.length).toBe(1);
  expect(merged.match(/extensions\.startupScanScopes/g)?.length).toBe(1);
  expect(merged).toContain('user_pref("dom.file.createInChild", true);');
  expect(merged).toContain('user_pref("permissions.default.geo", 2);');
  expect(merged).toContain('user_pref("network.proxy.http", "127.0.0.1");');

  // Strict idempotency on repeated calls.
  expect(mergeUserJs(merged, proxy)).toBe(merged);

  // Removing the line and re-merging restores extensions.autoDisableScopes=0.
  const deleted = merged
    .split("\n")
    .filter((line) => !/extensions\.(?:autoDisableScopes|enabledScopes|startupScanScopes)/.test(line))
    .join("\n");
  const restored = mergeUserJs(deleted, null);
  expect(restored).toContain('user_pref("extensions.autoDisableScopes", 0);');
  expect(restored).toContain('user_pref("extensions.enabledScopes", 15);');
  expect(restored).toContain('user_pref("extensions.startupScanScopes", 15);');
  expect(restored).toContain('user_pref("network.proxy.type", 0);');
  expect(restored).toContain('user_pref("dom.file.createInChild", true);');
  expect(restored).toContain('user_pref("permissions.default.geo", 2);');
});

test("startRuyipage invokes syncFirefoxAddons before spawnFirefox", async () => {
  seedProfile("ruyi-addons", { extensions: ["ublock@raymondhill.net"] });
  const dir = ruyiDir("ruyi-addons");
  const callOrder: string[] = [];
  let syncedProfileId = "";
  let syncedDir = "";

  const { hooks: h } = hooks({
    syncFirefoxAddons: (_s, profile, userDataDir) => {
      callOrder.push("syncFirefoxAddons");
      syncedProfileId = profile.id;
      syncedDir = userDataDir;
      return { assigned: 0, missing: [] };
    },
    syncUserJs: () => {
      callOrder.push("syncUserJs");
    },
    spawnFirefox: () => {
      callOrder.push("spawnFirefox");
      return { pid: 9001 };
    },
  });

  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  await launcher.start("ruyi-addons");

  expect(syncedProfileId).toBe("ruyi-addons");
  expect(syncedDir).toBe(dir);
  expect(callOrder.indexOf("syncFirefoxAddons")).toBeGreaterThanOrEqual(0);
  expect(callOrder.indexOf("spawnFirefox")).toBeGreaterThan(callOrder.indexOf("syncFirefoxAddons"));
  expect(callOrder).toEqual(["syncFirefoxAddons", "syncUserJs", "spawnFirefox"]);
});

test("startRuyipage with default addon & user.js hooks writes xpi, tracking file, user.js, and logs missing add-ons", async () => {
  const installedId = "installed@example.com";
  const missingId = "missing@example.com";
  const xpiSourceDir = join(root, "ext-store", installedId);
  mkdirSync(xpiSourceDir, { recursive: true });
  const xpiSource = join(xpiSourceDir, `${installedId}.xpi`);
  writeFileSync(xpiSource, "fake-signed-xpi-bytes", "utf8");
  store.addExtension({ id: installedId, name: "Installed Addon", loadDir: xpiSource });

  seedProfile("ruyi-real-addons", { extensions: [installedId, missingId] });
  const dir = ruyiDir("ruyi-real-addons");
  const launcherLogs: string[] = [];
  const baseLauncher = fakeLauncher();
  (baseLauncher as unknown as { log: (msg: string) => void }).log = (msg) => launcherLogs.push(msg);

  // Do NOT override syncFirefoxAddons or syncUserJs: exercise DEFAULT_HOOKS end-to-end.
  const launcher = wrapLauncherWithRuyipage(baseLauncher, {
    resolveBinary: () => ({ path: "/fake/firefox", major: 161 }),
    spawnFirefox: () => ({ pid: 9002 }),
    waitReady: async () => {},
    isProcessAlive: async () => true,
    stopProcess: async () => true,
  });

  await launcher.start("ruyi-real-addons");

  expect(readFileSync(join(dir, "extensions", `${installedId}.xpi`), "utf8")).toBe("fake-signed-xpi-bytes");
  expect(JSON.parse(readFileSync(join(dir, "aliasmode-addons.json"), "utf8"))).toEqual([installedId]);
  expect(readFileSync(join(dir, "user.js"), "utf8")).toContain('user_pref("extensions.autoDisableScopes", 0);');
  expect(launcherLogs).toEqual([
    `profile ruyi-real-addons: assigned add-on ${missingId} not installed on this device; skipped`,
  ]);
});

test("startRuyipage attaches no sidecar by default and passes opts.headless", async () => {
  seedProfile("ruyi-headless");
  ruyiDir("ruyi-headless");
  let spawnedArgs: string[] = [];
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), {
    resolveBinary: () => ({ path: "/fake/firefox", major: 161 }),
    spawnFirefox: ({ args }) => {
      spawnedArgs = args;
      return { pid: 9010 };
    },
    waitReady: async () => {},
    isProcessAlive: async () => true,
    stopProcess: async () => true,
    syncFirefoxAddons: () => {},
    syncUserJs: () => {},
  });

  await launcher.start("ruyi-headless", undefined, { headless: true });
  expect(spawnedArgs).toContain("-headless");
  const launch = store.getLaunch("ruyi-headless") as any;
  expect(launch?.headless).toBe(true);
  expect(launch?.firefoxOwner).toBeUndefined();
});

test("launcher lifecycle cleans up leftover firefoxOwner on stop, dead active, certifySurvivors, and reconcileOrphans", async () => {
  seedProfile("ruyi-cleanup-1");
  seedProfile("ruyi-cleanup-2");
  seedProfile("ruyi-cleanup-3");
  const owner = (gen: string) => ({
    endpoint: "http://127.0.0.1:59999/",
    token: "tok",
    generation: gen,
    pid: 999991,
    browserPid: 9001,
  });

  let alive1 = true;
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), {
    resolveBinary: () => ({ path: "/fake/firefox", major: 161 }),
    spawnFirefox: () => ({ pid: 9011 }),
    waitReady: async () => {},
    isProcessAlive: async (_pid, dir) => (dir.endsWith("ruyi-cleanup-1") ? alive1 : false),
    stopProcess: async () => true,
    syncFirefoxAddons: () => {},
    syncUserJs: () => {},
  });

  store.recordLaunch({
    profileId: "ruyi-cleanup-1",
    engine: "firefox",
    pid: 9011,
    debugPort: 16011,
    ws: "ws://127.0.0.1:16011/session",
    startedAt: 1000,
    binaryPath: "/fake/firefox",
    userDataDir: ruyiDir("ruyi-cleanup-1"),
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
    firefoxOwner: owner("g1"),
  });
  // Restart survive path: alive1 === true, leftover firefoxOwner should be cleared while keeping launch
  const cert = await launcher.certifySurvivors();
  expect(cert.certified).toBe(1);
  expect((store.getLaunch("ruyi-cleanup-1") as any)?.firefoxOwner).toBeUndefined();

  // Dead path via liveRuyipageLaunch (active)
  alive1 = false;
  expect(await launcher.active("ruyi-cleanup-1")).toBe(false);
  expect(store.getLaunch("ruyi-cleanup-1")).toBeNull();

  // stop() cleans up owner
  store.recordLaunch({
    profileId: "ruyi-cleanup-2",
    engine: "firefox",
    pid: 9012,
    debugPort: 16012,
    ws: "ws://127.0.0.1:16012/session",
    startedAt: 2000,
    binaryPath: "/fake/firefox",
    userDataDir: ruyiDir("ruyi-cleanup-2"),
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
    firefoxOwner: owner("g2"),
  });
  expect(await launcher.stop("ruyi-cleanup-2")).toBe(true);
  expect(store.getLaunch("ruyi-cleanup-2")).toBeNull();

  // reconcileOrphans cleans up owner
  store.recordLaunch({
    profileId: "ruyi-cleanup-3",
    engine: "firefox",
    pid: 9013,
    debugPort: 16013,
    ws: "ws://127.0.0.1:16013/session",
    startedAt: 3000,
    binaryPath: "/fake/firefox",
    userDataDir: ruyiDir("ruyi-cleanup-3"),
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
    firefoxOwner: owner("g3"),
  });
  const rec = await launcher.reconcileOrphans();
  expect(rec.cleared).toBe(1);
  expect(store.getLaunch("ruyi-cleanup-3")).toBeNull();
});

test("api-interceptor handles ruyipage /browser/cookies, /browser/stop, and drops ws.playwright on LAN forwarding", async () => {
  seedProfile("ruyi-api");
  const dir = ruyiDir("ruyi-api");
  store.recordLaunch({
    profileId: "ruyi-api",
    engine: "firefox",
    pid: 9020,
    debugPort: 16020,
    ws: "ws://127.0.0.1:16020/session",
    startedAt: 5000,
    binaryPath: "/fake/firefox",
    userDataDir: dir,
    binarySha256: "ruyipage",
    personaDigest: "ruyipage",
    headless: false,
  });

  let stopOwnerCount = 0;
  let startOwnerCount = 0;
  const fakeOwner = {
    endpoint: "http://127.0.0.1:59998/",
    token: "tok",
    generation: "g-api",
    pid: 999998,
    browserPid: 9020,
  };
  const baseLauncher = fakeLauncher();
  baseLauncher.certifiedActive = async () => true;
  const ownerLeases = new RuyipageOwnerLeaseManager({
    launcher: baseLauncher,
    store,
    probeStatus: async () => ({ ready: true, message: "" }),
    startOwner: async () => { startOwnerCount++; return fakeOwner; },
    stopOwner: async () => { stopOwnerCount++; },
    callOwner: async () => ({ ok: true }) as any,
    resolveBinary: () => ({ path: "/fake/firefox" }),
  });

  const interceptor = createRuyipageInterceptor({
    store,
    launcher: baseLauncher,
    ownerLeases,
    callOwner: async (_owner, op, payload) => {
      expect(op).toBe("cookie-harvest");
      expect(payload).toEqual({ urls: ["https://example.com"] });
      return [{ name: "sid", value: "v1" }] as any;
    },
    resolveForwardTarget: () => ({ listenHost: "192.168.1.10", publicHost: "192.168.1.10" }),
    ensureForwarder: async () => ({ listenHost: "192.168.1.10", targetPort: 16020, host: "192.168.1.10", port: 17777, publicHost: "192.168.1.10" }),
  });

  // 1) /api/v1/browser/cookies acquires and immediately releases
  const cookiesRes = await interceptor(
    new Request("http://127.0.0.1:50400/api/v1/browser/cookies?user_id=ruyi-api&urls=https://example.com"),
    async () => new Response("unexpected", { status: 500 }),
  );
  expect(cookiesRes.status).toBe(200);
  expect(await cookiesRes.json()).toEqual({
    code: 0,
    msg: "success",
    data: { cookies: [{ name: "sid", value: "v1" }] },
  });
  expect(startOwnerCount).toBe(1);
  expect(stopOwnerCount).toBe(1);
  expect((store.getLaunch("ruyi-api") as any)?.firefoxOwner).toBeUndefined();

  // 2) /api/v1/browser/active LAN forwarding removes ws.playwright instead of rewriting it
  const activeRes = await interceptor(
    new Request("http://192.168.1.10:50400/api/v1/browser/active?user_id=ruyi-api"),
    async () => Response.json({
      code: 0,
      msg: "success",
      data: {
        status: "Active",
        debug_port: "16020",
        ws: {
          puppeteer: "ws://127.0.0.1:16020/session",
          playwright: "ws://127.0.0.1:54321/abc",
        },
        webSocketUrl: "ws://127.0.0.1:16020/session",
      },
    }),
  );
  const activeBody = await activeRes.json() as any;
  expect(activeBody.data.ws.puppeteer).toBe("ws://192.168.1.10:17777/session");
  expect(activeBody.data.ws.playwright).toBeUndefined();
  expect(activeBody.data.public_debug_port).toBe("17777");

  // 3) /api/v1/browser/stop releases any leftover owner BEFORE next()
  store.recordLaunch({ ...(store.getLaunch("ruyi-api")!), firefoxOwner: fakeOwner });
  let sawOwnerInNext: unknown = "unset";
  const stopRes = await interceptor(
    new Request("http://127.0.0.1:50400/api/v1/browser/stop?user_id=ruyi-api"),
    async () => {
      sawOwnerInNext = (store.getLaunch("ruyi-api") as any)?.firefoxOwner;
      return Response.json({ code: 0, msg: "success", data: {} });
    },
  );
  expect(stopRes.status).toBe(200);
  expect(sawOwnerInNext).toBeUndefined();
  expect(stopOwnerCount).toBe(2);
});

const REAL_MANGLED_FPFILE = readFileSync(
  join(import.meta.dir, "ruyipage-ext", "testdata", "fpfile-majun003-mangled.bin"),
  "utf8",
);

test("real 靳总-马-003 fpfile normalizes losslessly", () => {
  expect(REAL_MANGLED_FPFILE.includes("\r")).toBe(true);
  expect(REAL_MANGLED_FPFILE).toContain("language:zh-CN,zh,en\rgeolocation.enabled:false");
  const healed = normalizeFpfile(REAL_MANGLED_FPFILE);
  expect(healed.includes("\r")).toBe(false);
  expect(healed).toContain("\nlanguage:zh-CN,zh,en\ngeolocation.enabled:false\n");
  const lines = healed.split("\n").filter(Boolean);
  expect(lines.length).toBe(75);
  const keyOf = (line: string) => line.slice(0, line.indexOf(":"));
  const beforeKeys = REAL_MANGLED_FPFILE.replace(/\r\n?/g, "\n")
    .split("\n")
    .filter(Boolean)
    .map(keyOf);
  expect(lines.map(keyOf)).toEqual(beforeKeys);
  expect(new Set(lines.map(keyOf)).size).toBe(lines.length);
  expect(healed).toContain("geolocation.enabled:false\n");
  expect(healed).not.toMatch(/geolocation\.(?:latitude|longitude):/);
});

test("disableStaleGeolocation repairs the real 靳总-马-003 fpfile", () => {
  const dir = ruyiDir("geo-majun003", { "geolocation.enabled": false });
  writeFileSync(join(dir, FPFILE), REAL_MANGLED_FPFILE, "utf8");
  disableStaleGeolocation(dir, readMeta(dir)!);
  const text = readFileSync(join(dir, FPFILE), "utf8");
  expect(text).toBe(normalizeFpfile(REAL_MANGLED_FPFILE));
});

test("startRuyipage self-heals the real mangled fpfile even when the proxy key matches", async () => {
  seedProfile("ruyi-heal");
  const dir = ruyiDir("ruyi-heal", undefined, REAL_MANGLED_FPFILE);
  const { hooks: h } = hooks({ spawnFirefox: () => ({ pid: 4322 }) });
  const launcher = wrapLauncherWithRuyipage(fakeLauncher(), h);
  await launcher.start("ruyi-heal");
  const healed = readFileSync(join(dir, FPFILE), "utf8");
  expect(healed).toBe(normalizeFpfile(REAL_MANGLED_FPFILE));
  expect(healed.includes("\r")).toBe(false);
  expect(healed).toContain("language:zh-CN,zh,en\ngeolocation.enabled:false\n");
  await launcher.stop("ruyi-heal");
});
