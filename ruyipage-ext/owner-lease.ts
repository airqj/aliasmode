import { randomUUID } from "node:crypto";
import type { Launcher } from "../launcher.ts";
import type { ProfileStore } from "../store.ts";
import {
  callFirefoxOwner,
  FirefoxOwnerError,
  type FirefoxOwner,
} from "../firefox-runtime.ts";
import {
  probeRuyipageBidiStatus,
  startBidiFirefoxOwner,
  stopFirefoxOwner,
} from "./bidi-owner-runtime.ts";
import { isRuyipageDir } from "./meta-store.ts";
import { resolveRuyipageFirefoxBinary } from "./process-runner.ts";

export class RuyipageBidiOccupiedError extends Error {
  readonly code = "bidi_session_occupied";
  constructor(profileId: string, statusMessage: string) {
    super(`RuyiPage profile ${profileId} BiDi session is occupied (${statusMessage || "in use by another client"})`);
    this.name = "RuyipageBidiOccupiedError";
  }
}

export interface FirefoxOwnerLease {
  readonly owner: FirefoxOwner;
  readonly active: () => boolean;
  touch: () => void;
  release: () => Promise<void>;
}

export interface AcquireLeaseOptions {
  idleTimeoutMs?: number;
}

export interface RuyipageOwnerLeaseDeps {
  launcher: Pick<Launcher, "certifiedActive" | "userDataDir">;
  store: Pick<ProfileStore, "getLaunch" | "recordLaunch">;
  dirOf?: (profileId: string) => string;
  defaultIdleTimeoutMs?: number;
  probeStatus?: typeof probeRuyipageBidiStatus;
  startOwner?: typeof startBidiFirefoxOwner;
  stopOwner?: typeof stopFirefoxOwner;
  callOwner?: typeof callFirefoxOwner;
  resolveBinary?: () => { path: string };
  disableEnv?: () => boolean;
}

interface ActiveEntry {
  owner: FirefoxOwner;
  launchStartedAt: number;
  launchWs: string;
  leases: Set<string>;
  idleTimeoutMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  active: boolean;
}

export class RuyipageOwnerLeaseManager {
  private readonly dirOf: (profileId: string) => string;
  private readonly defaultIdleTimeoutMs: number;
  private readonly probeStatus: typeof probeRuyipageBidiStatus;
  private readonly startOwner: typeof startBidiFirefoxOwner;
  private readonly stopOwner: typeof stopFirefoxOwner;
  private readonly callOwner: typeof callFirefoxOwner;
  private readonly resolveBinary: () => { path: string };
  private readonly disableEnv: () => boolean;
  private readonly entries = new Map<string, ActiveEntry>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RuyipageOwnerLeaseDeps) {
    this.dirOf = deps.dirOf ?? ((id) => deps.launcher.userDataDir(id));
    this.defaultIdleTimeoutMs = deps.defaultIdleTimeoutMs ?? 120_000;
    this.probeStatus = deps.probeStatus ?? probeRuyipageBidiStatus;
    this.startOwner = deps.startOwner ?? startBidiFirefoxOwner;
    this.stopOwner = deps.stopOwner ?? stopFirefoxOwner;
    this.callOwner = deps.callOwner ?? callFirefoxOwner;
    this.resolveBinary = deps.resolveBinary ?? resolveRuyipageFirefoxBinary;
    this.disableEnv = deps.disableEnv ?? (() => process.env.ALIASMODE_RUYIPAGE_DISABLE_OWNER === "1");
  }

  private runExclusive<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(profileId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (this.queues.get(profileId) === tracked) this.queues.delete(profileId);
    });
    tracked.catch(() => {});
    this.queues.set(profileId, tracked);
    return next;
  }

  private clearIdleTimer(entry: ActiveEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private scheduleIdleTimer(profileId: string, entry: ActiveEntry): void {
    this.clearIdleTimer(entry);
    if (!entry.active || entry.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      void this.runExclusive(profileId, async () => {
        if (this.entries.get(profileId) !== entry) return;
        await this.teardownEntry(profileId, entry);
      }).catch(() => {});
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearStoreOwner(profileId: string, expectedStartedAt: number): void {
    const current = this.deps.store.getLaunch(profileId) as (ReturnType<ProfileStore["getLaunch"]> & { firefoxOwner?: FirefoxOwner }) | null;
    if (!current || current.startedAt !== expectedStartedAt) return;
    if (!current.firefoxOwner) return;
    const { firefoxOwner: _removed, ...rest } = current;
    this.deps.store.recordLaunch({ ...rest, firefoxOwner: undefined });
  }

  private async teardownEntry(profileId: string, entry: ActiveEntry): Promise<void> {
    this.clearIdleTimer(entry);
    entry.active = false;
    entry.leases.clear();
    if (this.entries.get(profileId) === entry) {
      this.entries.delete(profileId);
    }
    await this.stopOwner(entry.owner).catch(() => {});
    this.clearStoreOwner(profileId, entry.launchStartedAt);
  }

  private makeLease(profileId: string, entry: ActiveEntry, leaseId: string): FirefoxOwnerLease {
    let released = false;
    return {
      owner: entry.owner,
      active: () => !released && entry.active && entry.leases.has(leaseId),
      touch: () => {
        if (!released && entry.active && entry.leases.has(leaseId)) {
          this.scheduleIdleTimer(profileId, entry);
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        await this.runExclusive(profileId, async () => {
          if (this.entries.get(profileId) !== entry) return;
          if (!entry.leases.has(leaseId)) return;
          entry.leases.delete(leaseId);
          if (entry.leases.size === 0) {
            await this.teardownEntry(profileId, entry);
          }
        });
      },
    };
  }

  async acquire(profileId: string, opts: AcquireLeaseOptions = {}): Promise<FirefoxOwnerLease | null> {
    const dir = this.dirOf(profileId);
    if (!isRuyipageDir(dir)) return null;

    if (this.disableEnv()) {
      throw new FirefoxOwnerError("runtime_unavailable", "RuyiPage BiDi owner is disabled by ALIASMODE_RUYIPAGE_DISABLE_OWNER");
    }

    return await this.runExclusive(profileId, async () => {
      if (this.disableEnv()) {
        throw new FirefoxOwnerError("runtime_unavailable", "RuyiPage BiDi owner is disabled by ALIASMODE_RUYIPAGE_DISABLE_OWNER");
      }
      const active = await this.deps.launcher.certifiedActive(profileId).catch(() => false);
      const launch = this.deps.store.getLaunch(profileId) as (ReturnType<ProfileStore["getLaunch"]> & { firefoxOwner?: FirefoxOwner }) | null;
      if (!active || !launch || !launch.ws) {
        throw new FirefoxOwnerError("runtime_unavailable", `RuyiPage profile ${profileId} is not running`);
      }

      const idleTimeoutMs = opts.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
      const existing = this.entries.get(profileId);
      if (existing && existing.active && existing.launchStartedAt === launch.startedAt && existing.launchWs === launch.ws) {
        let alive = false;
        try {
          await this.callOwner(existing.owner, "status", {}, { timeoutMs: 2000 });
          alive = true;
        } catch {
          alive = false;
        }
        if (alive) {
          existing.idleTimeoutMs = (existing.idleTimeoutMs === 0 || idleTimeoutMs === 0)
            ? 0
            : Math.max(existing.idleTimeoutMs, idleTimeoutMs);
          const leaseId = randomUUID();
          existing.leases.add(leaseId);
          this.scheduleIdleTimer(profileId, existing);
          return this.makeLease(profileId, existing, leaseId);
        }
        await this.teardownEntry(profileId, existing);
      } else if (existing) {
        await this.teardownEntry(profileId, existing);
      }

      const status = await this.probeStatus(launch.ws, 2000);
      if (!status.ready) {
        throw new RuyipageBidiOccupiedError(profileId, status.message);
      }

      const executablePath = launch.binaryPath || this.resolveBinary().path;
      const owner = await this.startOwner({
        profileId,
        executablePath,
        userDataDir: launch.userDataDir || dir,
        ruyipage: {
          endpoint: launch.ws,
          pid: launch.pid,
          browserPid: launch.pid,
        },
        headless: launch.headless,
      });

      const currentLaunch = this.deps.store.getLaunch(profileId);
      if (!currentLaunch || currentLaunch.startedAt !== launch.startedAt) {
        await this.stopOwner(owner).catch(() => {});
        throw new FirefoxOwnerError("runtime_unavailable", `RuyiPage profile ${profileId} launch changed while attaching BiDi owner`);
      }
      this.deps.store.recordLaunch({ ...currentLaunch, firefoxOwner: owner });

      const leaseId = randomUUID();
      const entry: ActiveEntry = {
        owner,
        launchStartedAt: launch.startedAt,
        launchWs: launch.ws,
        leases: new Set([leaseId]),
        idleTimeoutMs,
        active: true,
      };
      this.entries.set(profileId, entry);
      this.scheduleIdleTimer(profileId, entry);
      return this.makeLease(profileId, entry, leaseId);
    });
  }

  async forceReleaseAll(profileId: string): Promise<void> {
    await this.runExclusive(profileId, async () => {
      const entry = this.entries.get(profileId);
      if (entry) {
        await this.teardownEntry(profileId, entry);
      }
      const launch = this.deps.store.getLaunch(profileId) as (ReturnType<ProfileStore["getLaunch"]> & { firefoxOwner?: FirefoxOwner }) | null;
      if (launch?.firefoxOwner) {
        await this.stopOwner(launch.firefoxOwner).catch(() => {});
        this.clearStoreOwner(profileId, launch.startedAt);
      }
    });
  }
}

const leaseManagers = new WeakMap<object, RuyipageOwnerLeaseManager>();

export function getOrCreateOwnerLeaseManager(
  launcher: Pick<Launcher, "certifiedActive" | "userDataDir">,
  store: Pick<ProfileStore, "getLaunch" | "recordLaunch">,
): RuyipageOwnerLeaseManager {
  let manager = leaseManagers.get(launcher);
  if (!manager) {
    manager = new RuyipageOwnerLeaseManager({ launcher, store });
    leaseManagers.set(launcher, manager);
  }
  return manager;
}

export function ruyipageOwnerAcquirer(
  launcher: Pick<Launcher, "certifiedActive" | "userDataDir">,
  store: Pick<ProfileStore, "getLaunch" | "recordLaunch">,
): (profileId: string) => Promise<FirefoxOwnerLease | null> {
  const manager = getOrCreateOwnerLeaseManager(launcher, store);
  return (profileId: string) => manager.acquire(profileId);
}
