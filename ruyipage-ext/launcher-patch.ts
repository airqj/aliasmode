/**
 * In-place wrapper around the upstream Launcher for RuyiPage profiles.
 *
 * A profile is in RuyiPage mode when its directory holds `fpfile.txt`. Every
 * other profile (Chromium, upstream Firefox with `firefoxOwner`) falls through
 * to the original methods unchanged, so upstream needs zero edits.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Launcher, LaunchGeneration, LaunchStartOptions, LaunchStartResult } from "../launcher.ts";
import { allocatePort } from "../ports.ts";
import type { ProxyRelay } from "../proxy-relay.ts";
import { startProxyRelay } from "../proxy-relay.ts";
import { proxyIdentityKey } from "../proxy.ts";
import type { LaunchInfo, Profile, ProxySpec } from "../types.ts";
import type { ProfileStore } from "../store.ts";
import { syncRuyipageFirefoxAddons, type SyncFirefoxAddonsResult } from "./firefox-addons.ts";
import { getOrCreateOwnerLeaseManager } from "./owner-lease.ts";
import {
  FPFILE,
  disableStaleGeolocation,
  isRuyipageDir,
  readMeta,
  writeMetaAtomic,
} from "./meta-store.ts";
import {
  buildRuyipageLaunchArgs,
  isRuyipageProcessAlive,
  normalizeRuyipageExtraArgs,
  resolveRuyipageFirefoxBinary,
  spawnRuyipageFirefox,
  stopRuyipageProcess,
  syncRuyipageUserJs,
  waitForRuyipageBidiReady,
  type RuyipageBinary,
} from "./process-runner.ts";
import { ruyipagePortForwards } from "./port-forwarder.ts";

export interface RuyipageRunnerHooks {
  resolveBinary: () => RuyipageBinary;
  spawnFirefox: (a: { binary: string; args: string[]; stderrLogPath: string }) => { pid: number };
  waitReady: (pid: number, port: number, timeoutMs: number) => Promise<void>;
  isProcessAlive: (pid: number, userDataDir: string, port: number) => Promise<boolean>;
  stopProcess: (pid: number, userDataDir: string) => Promise<boolean>;
  syncUserJs: (userDataDir: string, proxy: ProxySpec | null) => void;
  syncFirefoxAddons: (
    store: ProfileStore,
    profile: Profile,
    userDataDir: string,
    log?: (msg: string) => void,
  ) => SyncFirefoxAddonsResult | void;
}

const DEFAULT_HOOKS: RuyipageRunnerHooks = {
  resolveBinary: () => resolveRuyipageFirefoxBinary(),
  spawnFirefox: spawnRuyipageFirefox,
  waitReady: waitForRuyipageBidiReady,
  isProcessAlive: isRuyipageProcessAlive,
  stopProcess: stopRuyipageProcess,
  syncUserJs: syncRuyipageUserJs,
  syncFirefoxAddons: syncRuyipageFirefoxAddons,
};

type StartEntry = { argsKey: string; promise: Promise<LaunchStartResult> };

function RuyipageBidiReadyTimeoutMs(): number {
  const raw = Number(process.env.RUYIPAGE_BIDI_READY_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
}

export function needsRuyiRelay(proxy: ProxySpec | null): boolean {
  return !!proxy && (!!proxy.user || !!proxy.pass);
}

export function effectiveRuyipageProxy(proxy: ProxySpec | null, relay: ProxyRelay | null): ProxySpec | null {
  if (!relay || !proxy) return proxy;
  // startProxyRelay exposes a local unauthenticated HTTP/CONNECT proxy even when upstream is SOCKS5.
  return { type: "http", host: "127.0.0.1", port: String(relay.port), user: "", pass: "" };
}

export interface RuyipageLauncherInternals {
  __ruyipageStartsInFlight: Map<string, StartEntry>;
  __ruyipageStopsInFlight: Map<string, Promise<boolean>>;
  __ruyipageRelays: Map<string, ProxyRelay>;
}

export function wrapLauncherWithRuyipage(
  launcher: Launcher,
  hooks: Partial<RuyipageRunnerHooks> = {},
): Launcher {
  const runner: RuyipageRunnerHooks = { ...DEFAULT_HOOKS, ...hooks };
  const store = (launcher as unknown as { store: ProfileStore }).store;
  const rawLog = (launcher as unknown as { log?: (msg: string) => void }).log;
  const log = typeof rawLog === "function" ? rawLog.bind(launcher) : (m: string) => console.log(`[aliasmode] ${m}`);
  const dirOf = (id: string) => launcher.userDataDir(id);
  const bidiPortRange =
    (launcher as unknown as { bidiPortRange?: { start: number; end: number } }).bidiPortRange
    ?? { start: 15000, end: 19999 };

  const startsInFlight = new Map<string, StartEntry>();
  const stopsInFlight = new Map<string, Promise<boolean>>();
  const relays = new Map<string, ProxyRelay>((launcher as unknown as Partial<RuyipageLauncherInternals>).__ruyipageRelays ?? []);
  const forwards = ruyipagePortForwards(launcher);

  (launcher as unknown as RuyipageLauncherInternals).__ruyipageStartsInFlight = startsInFlight;
  (launcher as unknown as RuyipageLauncherInternals).__ruyipageStopsInFlight = stopsInFlight;
  (launcher as unknown as RuyipageLauncherInternals).__ruyipageRelays = relays;

  const origStart = launcher.start.bind(launcher);
  const origStop = launcher.stop.bind(launcher);
  const origActive = launcher.active.bind(launcher);
  const origCertifiedActive = launcher.certifiedActive.bind(launcher);
  const origCaptureLocalSession = typeof launcher.captureLocalSession === "function"
    ? launcher.captureLocalSession.bind(launcher)
    : null;
  const origCertifySurvivors = launcher.certifySurvivors.bind(launcher);
  const origReconcileOrphans = launcher.reconcileOrphans.bind(launcher);
  const origProfileDeletionBlocked = launcher.profileDeletionBlocked.bind(launcher);
  const ownerLeases = getOrCreateOwnerLeaseManager(launcher, store);

  const closeRelay = (id: string) => {
    const relay = relays.get(id);
    if (!relay) return;
    try {
      relay.close();
    } catch {
      /* best effort */
    }
    relays.delete(id);
  };

  const generationMatches = (launch: LaunchInfo | null, expected?: LaunchGeneration): boolean => {
    if (!expected) return true;
    if (!launch) return false;
    return launch.debugPort === expected.debugPort && launch.startedAt === expected.startedAt;
  };

  async function liveRuyipageLaunch(id: string): Promise<LaunchInfo | null> {
    const launch = store.getLaunch(id);
    if (!launch) return null;
    if (!isRuyipageDir(dirOf(id))) return launch;
    const alive = await runner.isProcessAlive(launch.pid, launch.userDataDir || dirOf(id), launch.debugPort);
    if (alive) return launch;
    await ownerLeases.forceReleaseAll(id).catch(() => {});
    closeRelay(id);
    await forwards.close(id);
    store.clearLaunch(id);
    return null;
  }

  async function startRuyipage(id: string, args: string[] | undefined, opts: LaunchStartOptions): Promise<LaunchStartResult> {
    const profile = store.getProfile(id);
    if (!profile) throw new Error(`no such profile: ${id}`);
    const dir = dirOf(id);
    if (!existsSync(join(dir, FPFILE))) throw new Error(`no such profile: ${id}`);

    const existing = await liveRuyipageLaunch(id);
    if (existing) {
      return { ws: existing.ws, port: existing.debugPort, reattached: true };
    }

    const prevPort = store.getBidiPort(id);
    const port = allocatePort({
      ...bidiPortRange,
      inUse: store.bidiPortsExcept(id),
      preferred: prevPort ?? undefined,
    });
    if (port !== prevPort) store.setBidiPort(id, port);

    // Proxy changes invalidate any geolocation resolved for the previous exit.
    const proxyKey = proxyIdentityKey(profile.proxy);
    let meta = readMeta(dir);
    if (meta && meta.lastProxyKey !== proxyKey) {
      meta = disableStaleGeolocation(dir, { ...meta, lastProxyKey: proxyKey });
      writeMetaAtomic(dir, meta);
    }

    let relay: ProxyRelay | null = null;
    let pid: number | null = null;
    const stderrLogPath = join(tmpdir(), `aliasmode-ruyipage-${id}.log`);
    try {
      closeRelay(id);
      await forwards.close(id);
      if (needsRuyiRelay(profile.proxy) && profile.proxy) {
        const upstream = profile.proxy;
        relay = await startProxyRelay({
          type: upstream.type === "socks5" ? "socks5" : "http",
          host: upstream.host,
          port: Number(upstream.port),
          user: upstream.user,
          pass: upstream.pass,
        });
        relays.set(id, relay);
      }
      runner.syncFirefoxAddons(store, profile, dir, log);
      runner.syncUserJs(dir, effectiveRuyipageProxy(profile.proxy, relay));

      const binary = runner.resolveBinary();
      const launchArgs = buildRuyipageLaunchArgs({
        userDataDir: dir,
        fpfilePath: join(dir, FPFILE),
        bidiPort: port,
        extraArgs: args ?? [],
        headless: Boolean(opts.headless),
      });
      const spawned = runner.spawnFirefox({ binary: binary.path, args: launchArgs, stderrLogPath });
      pid = spawned.pid;
      const prevLaunch = store.getLaunch(id);
      const startedAt = Math.max(Date.now(), (prevLaunch?.startedAt ?? 0) + 1);
      const ws = `ws://127.0.0.1:${port}/session`;
      store.recordLaunch({
        profileId: id,
        engine: "firefox",
        pid,
        debugPort: port,
        ws,
        startedAt,
        relayPort: relay?.port,
        binaryPath: binary.path,
        userDataDir: dir,
        binarySha256: "ruyipage",
        personaDigest: "ruyipage",
        headless: Boolean(opts.headless),
      });
      await runner.waitReady(pid, port, RuyipageBidiReadyTimeoutMs());
      if (process.env.ALIASMODE_RUYIPAGE_EAGER_OWNER === "1" && process.env.ALIASMODE_RUYIPAGE_DISABLE_OWNER !== "1") {
        await ownerLeases.acquire(id, { idleTimeoutMs: 0 }).catch((err) => {
          log(`ruyipage eager owner attach failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return { ws, port };
    } catch (error) {
      await ownerLeases.forceReleaseAll(id).catch(() => {});
      if (pid !== null) await runner.stopProcess(pid, dir).catch(() => false);
      store.clearLaunch(id);
      closeRelay(id);
      await forwards.close(id);
      store.setBidiPort(id, prevPort ?? 0);
      throw error;
    }
  }

  launcher.start = async (
    id: string,
    launchArgs?: string[],
    opts: LaunchStartOptions = {},
  ): Promise<LaunchStartResult> => {
    if (!isRuyipageDir(dirOf(id))) return origStart(id, launchArgs, opts);

    const argsKey = JSON.stringify(normalizeRuyipageExtraArgs(launchArgs ?? [])) + "|" + String(!!opts.headless);
    const inflight = startsInFlight.get(id);
    if (inflight) {
      if (inflight.argsKey !== argsKey) {
        throw new Error("mode_conflict: a RuyiPage launch for this profile is already in flight with different arguments");
      }
      return inflight.promise;
    }

    // A stop requested before this start must settle first; the two never spawn concurrently.
    const stopping = stopsInFlight.get(id);
    const entry: StartEntry = { argsKey, promise: Promise.resolve() as unknown as Promise<LaunchStartResult> };
    entry.promise = (async () => {
      if (stopping) await stopping.catch(() => false);
      return startRuyipage(id, launchArgs, opts);
    })();
    startsInFlight.set(id, entry);
    try {
      return await entry.promise;
    } finally {
      if (startsInFlight.get(id) === entry) startsInFlight.delete(id);
    }
  };

  launcher.stop = async (id: string, expected?: LaunchGeneration): Promise<boolean> => {
    if (!isRuyipageDir(dirOf(id))) return origStop(id, expected);

    const existingStop = stopsInFlight.get(id);
    if (existingStop) {
      const ok = await existingStop;
      if (!ok) return false;
      const launch = store.getLaunch(id);
      return !launch || generationMatches(launch, expected);
    }

    // Capture only the start that was already in flight when stop was called; a start
    // arriving later waits for this stop instead (no deadlock, no extra kill).
    const startAtStop = startsInFlight.get(id)?.promise ?? null;
    const current = store.getLaunch(id);
    if (expected && current && !generationMatches(current, expected)) return false;

    const stopPromise = (async () => {
      if (startAtStop) await startAtStop.catch(() => undefined);
      await ownerLeases.forceReleaseAll(id).catch(() => {});
      const launch = store.getLaunch(id);
      if (launch) {
        const ok = await runner.stopProcess(launch.pid, launch.userDataDir || dirOf(id));
        if (!ok) return false;
      }
      store.clearLaunch(id);
      closeRelay(id);
      await forwards.close(id);
      return true;
    })();
    stopsInFlight.set(id, stopPromise);
    try {
      return await stopPromise;
    } finally {
      if (stopsInFlight.get(id) === stopPromise) stopsInFlight.delete(id);
    }
  };

  launcher.captureLocalSession = async (id: string): Promise<boolean> => {
    // RuyiPage exposes a BiDi endpoint, not CDP. Upstream captureLocalSession connects
    // with Playwright's CDP client and would block the UI close for connectTimeoutMs.
    if (isRuyipageDir(dirOf(id))) return false;
    return origCaptureLocalSession ? origCaptureLocalSession(id) : false;
  };

  launcher.active = async (id: string): Promise<boolean> => {
    if (!isRuyipageDir(dirOf(id))) return origActive(id);
    if (startsInFlight.has(id)) return true;
    const launch = await liveRuyipageLaunch(id);
    return launch !== null;
  };

  launcher.certifiedActive = async (id: string): Promise<boolean> => {
    if (!isRuyipageDir(dirOf(id))) return origCertifiedActive(id);
    if (startsInFlight.has(id)) return true;
    return launcher.active(id);
  };

  launcher.profileDeletionBlocked = (id: string): boolean => {
    if (startsInFlight.has(id) || stopsInFlight.has(id) || relays.has(id) || forwards.hasActive(id)) return true;
    return origProfileDeletionBlocked(id);
  };

  launcher.certifySurvivors = async () => {
    let stoppedBeforeUpstream = 0;
    let hasNonRuyipage = false;
    let ruyipageCertified = 0;
    for (const launch of store.listLaunches()) {
      if (!isRuyipageDir(dirOf(launch.profileId))) {
        hasNonRuyipage = true;
        continue;
      }
      const dir = launch.userDataDir || dirOf(launch.profileId);
      const alive = await runner.isProcessAlive(launch.pid, dir, launch.debugPort);
      if (!alive || !launch.binaryPath || !launch.binarySha256 || !launch.personaDigest) {
        await ownerLeases.forceReleaseAll(launch.profileId).catch(() => {});
        if (alive) await runner.stopProcess(launch.pid, dir).catch(() => false);
        store.clearLaunch(launch.profileId);
        closeRelay(launch.profileId);
        await forwards.close(launch.profileId);
        stoppedBeforeUpstream++;
        continue;
      }
      // Re-bind the loopback auth relay on the exact port the surviving Firefox still points at.
      const profile = store.getProfile(launch.profileId);
      if (profile && needsRuyiRelay(profile.proxy) && profile.proxy && !relays.has(launch.profileId)) {
        if (!launch.relayPort) {
          await ownerLeases.forceReleaseAll(launch.profileId).catch(() => {});
          await runner.stopProcess(launch.pid, dir).catch(() => false);
          store.clearLaunch(launch.profileId);
          await forwards.close(launch.profileId);
          stoppedBeforeUpstream++;
          continue;
        }
        try {
          const upstream = profile.proxy;
          const rebound = await startProxyRelay(
            {
              type: upstream.type === "socks5" ? "socks5" : "http",
              host: upstream.host,
              port: Number(upstream.port),
              user: upstream.user,
              pass: upstream.pass,
            },
            { port: launch.relayPort },
          );
          relays.set(launch.profileId, rebound);
        } catch {
          await ownerLeases.forceReleaseAll(launch.profileId).catch(() => {});
          await runner.stopProcess(launch.pid, dir).catch(() => false);
          store.clearLaunch(launch.profileId);
          closeRelay(launch.profileId);
          await forwards.close(launch.profileId);
          stoppedBeforeUpstream++;
          continue;
        }
      }
      if ((launch as LaunchInfo & { firefoxOwner?: unknown }).firefoxOwner) {
        await ownerLeases.forceReleaseAll(launch.profileId).catch(() => {});
      }
      ruyipageCertified++;
    }
    if (!hasNonRuyipage) {
      return { certified: ruyipageCertified, stopped: stoppedBeforeUpstream };
    }
    // Upstream certifySurvivors re-scans store.listLaunches() and calls this.certifiedActive()
    // on remaining RuyiPage rows, so subtract ruyipageCertified to avoid double-counting.
    const rest = await origCertifySurvivors();
    return {
      certified: Math.max(0, rest.certified - ruyipageCertified) + ruyipageCertified,
      stopped: rest.stopped + stoppedBeforeUpstream,
    };
  };

  launcher.reconcileOrphans = async () => {
    let cleared = 0;
    let hasNonRuyipage = false;
    for (const launch of store.listLaunches()) {
      if (!isRuyipageDir(dirOf(launch.profileId))) {
        hasNonRuyipage = true;
        continue;
      }
      const alive = await runner.isProcessAlive(launch.pid, launch.userDataDir || dirOf(launch.profileId), launch.debugPort);
      if (alive) continue;
      await ownerLeases.forceReleaseAll(launch.profileId).catch(() => {});
      closeRelay(launch.profileId);
      await forwards.close(launch.profileId);
      store.clearLaunch(launch.profileId);
      cleared++;
    }
    if (!hasNonRuyipage) {
      return { cleared };
    }
    const rest = await origReconcileOrphans();
    return { cleared: rest.cleared + cleared };
  };

  return launcher;
}

/** Remove a RuyiPage data directory without leaking sidecar files. */
export function removeRuyipageDataDir(userDataDir: string): void {
  if (!existsSync(userDataDir)) return;
  if (!isRuyipageDir(userDataDir)) {
    throw new Error(`refusing to remove non-RuyiPage directory: ${userDataDir}`);
  }
  rmSync(userDataDir, { recursive: true, force: true });
}

export function isRuyipageProfileDir(userDataDir: string): boolean {
  if (!existsSync(userDataDir)) return false;
  try {
    if (!isRuyipageDir(userDataDir)) return false;
    readdirSync(userDataDir);
    return true;
  } catch {
    return false;
  }
}

/** RuyiPage directories are only created by our create/migration paths. */
export function ensureRuyipageDirEmpty(userDataDir: string): void {
  mkdirSync(userDataDir, { recursive: true });
  if (readdirSync(userDataDir).length > 0) {
    throw new Error(`profile directory already exists: ${userDataDir}`);
  }
}

