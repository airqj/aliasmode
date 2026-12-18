import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FirefoxOwner } from "../firefox-runtime.ts";
import type { LaunchInfo } from "../types.ts";
import {
  RuyipageBidiOccupiedError,
  RuyipageOwnerLeaseManager,
} from "./owner-lease.ts";
import { FPFILE } from "./meta-store.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeProfileDir(withFpfile = true): string {
  const dir = mkdtempSync(join(tmpdir(), "aliasmode-owner-lease-test-"));
  tempDirs.push(dir);
  if (withFpfile) writeFileSync(join(dir, FPFILE), "fake-fpfile", "utf8");
  return dir;
}

function makeFakeOwner(gen = "gen-1"): FirefoxOwner {
  return {
    endpoint: "http://127.0.0.1:51001/",
    token: "tok-1",
    generation: gen,
    pid: 30001,
    browserPid: 20001,
    binaryPath: "/usr/bin/node",
  };
}

function makeHarness(options: {
  dir: string;
  ready?: boolean;
  readyMessage?: string;
  disabled?: boolean;
  defaultIdleTimeoutMs?: number;
}) {
  let launch: (LaunchInfo & { firefoxOwner?: FirefoxOwner }) | null = {
    profileId: "p1",
    engine: "firefox",
    pid: 20001,
    debugPort: 16001,
    ws: "ws://127.0.0.1:16001/session",
    startedAt: 1700000000000,
    binaryPath: "/fake/firefox",
    userDataDir: options.dir,
    headless: false,
  };
  let startCount = 0;
  let stopCount = 0;
  let probeCount = 0;

  const manager = new RuyipageOwnerLeaseManager({
    launcher: {
      certifiedActive: async () => launch !== null,
      userDataDir: () => options.dir,
    },
    store: {
      getLaunch: () => launch,
      recordLaunch: (info) => { launch = info as LaunchInfo & { firefoxOwner?: FirefoxOwner }; },
    },
    defaultIdleTimeoutMs: options.defaultIdleTimeoutMs ?? 120_000,
    probeStatus: async () => {
      probeCount++;
      return { ready: options.ready ?? true, message: options.readyMessage ?? "" };
    },
    startOwner: async () => {
      startCount++;
      return makeFakeOwner(`gen-${startCount}`);
    },
    stopOwner: async () => {
      stopCount++;
    },
    callOwner: async () => ({ ok: true }) as any,
    resolveBinary: () => ({ path: "/fake/firefox" }),
    disableEnv: () => Boolean(options.disabled),
  });

  return {
    manager,
    getLaunch: () => launch,
    counts: () => ({ startCount, stopCount, probeCount }),
  };
}

test("acquire returns null for non-ruyipage profile", async () => {
  const dir = makeProfileDir(false);
  const { manager, counts } = makeHarness({ dir });
  expect(await manager.acquire("p1")).toBeNull();
  expect(counts()).toEqual({ startCount: 0, stopCount: 0, probeCount: 0 });
});

test("acquire fails fast with RuyipageBidiOccupiedError when session.status.ready is false", async () => {
  const dir = makeProfileDir(true);
  const { manager, counts } = makeHarness({
    dir,
    ready: false,
    readyMessage: "Session is already started",
  });
  let caught: unknown;
  try {
    await manager.acquire("p1");
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RuyipageBidiOccupiedError);
  expect((caught as RuyipageBidiOccupiedError).code).toBe("bidi_session_occupied");
  expect(counts()).toEqual({ startCount: 0, stopCount: 0, probeCount: 1 });
});

test("concurrent acquire coalesces, reference-counts, and clears firefoxOwner while preserving startedAt on release", async () => {
  const dir = makeProfileDir(true);
  const h = makeHarness({ dir });
  const [l1, l2] = await Promise.all([h.manager.acquire("p1"), h.manager.acquire("p1")]);
  expect(l1).not.toBeNull();
  expect(l2).not.toBeNull();
  expect(l1!.owner).toEqual(l2!.owner);
  expect(h.counts()).toEqual({ startCount: 1, stopCount: 0, probeCount: 1 });
  expect(h.getLaunch()?.firefoxOwner).toEqual(l1!.owner);
  expect(h.getLaunch()?.startedAt).toBe(1700000000000);
  expect(h.getLaunch()?.debugPort).toBe(16001);

  await l1!.release();
  expect(l1!.active()).toBe(false);
  expect(l2!.active()).toBe(true);
  expect(h.counts().stopCount).toBe(0);

  await l2!.release();
  expect(l2!.active()).toBe(false);
  expect(h.counts().stopCount).toBe(1);
  expect(h.getLaunch()?.firefoxOwner).toBeUndefined();
  expect(h.getLaunch()?.startedAt).toBe(1700000000000);
  expect(h.getLaunch()?.debugPort).toBe(16001);
});

test("idle timeout releases lease automatically and marks lease inactive", async () => {
  const dir = makeProfileDir(true);
  const h = makeHarness({ dir, defaultIdleTimeoutMs: 40 });
  const lease = await h.manager.acquire("p1");
  expect(lease!.active()).toBe(true);
  await new Promise((r) => setTimeout(r, 90));
  expect(lease!.active()).toBe(false);
  expect(h.counts().stopCount).toBe(1);
  expect(h.getLaunch()?.firefoxOwner).toBeUndefined();
  // Idempotent release after idle teardown
  await lease!.release();
  expect(h.counts().stopCount).toBe(1);
});

test("ALIASMODE_RUYIPAGE_DISABLE_OWNER=1 rejects ruyipage acquire immediately", async () => {
  const dir = makeProfileDir(true);
  const h = makeHarness({ dir, disabled: true });
  await expect(h.manager.acquire("p1")).rejects.toThrow("disabled");
  expect(h.counts()).toEqual({ startCount: 0, stopCount: 0, probeCount: 0 });
});

test("lease.touch() refreshes idle timer and idleTimeoutMs=0 is not shortened by later acquire", async () => {
  const dir = makeProfileDir(true);
  const h = makeHarness({ dir, defaultIdleTimeoutMs: 60 });
  const l1 = await h.manager.acquire("p1");
  await new Promise((r) => setTimeout(r, 35));
  l1!.touch();
  await new Promise((r) => setTimeout(r, 35));
  expect(l1!.active()).toBe(true);
  expect(h.counts().stopCount).toBe(0);
  await l1!.release();

  const eager = await h.manager.acquire("p1", { idleTimeoutMs: 0 });
  const short = await h.manager.acquire("p1", { idleTimeoutMs: 30 });
  await new Promise((r) => setTimeout(r, 60));
  expect(eager!.active()).toBe(true);
  expect(h.counts().stopCount).toBe(1);
  await short!.release();
  await eager!.release();
  expect(h.counts().stopCount).toBe(2);
});

test("acquire stops newly started owner and throws if launch changed during startOwner", async () => {
  const dir = makeProfileDir(true);
  let launch: (LaunchInfo & { firefoxOwner?: FirefoxOwner }) | null = {
    profileId: "p1",
    engine: "firefox",
    pid: 20001,
    debugPort: 16001,
    ws: "ws://127.0.0.1:16001/session",
    startedAt: 1000,
    binaryPath: "/fake/firefox",
    userDataDir: dir,
    headless: false,
  };
  let stopped = 0;
  const manager = new RuyipageOwnerLeaseManager({
    launcher: { certifiedActive: async () => true, userDataDir: () => dir },
    store: {
      getLaunch: () => launch,
      recordLaunch: (info) => { launch = info as LaunchInfo & { firefoxOwner?: FirefoxOwner }; },
    },
    probeStatus: async () => ({ ready: true, message: "" }),
    startOwner: async () => {
      // Simulate concurrent browser restart changing startedAt while sidecar was starting
      launch = { ...launch!, startedAt: 2000 };
      return makeFakeOwner("gen-stale");
    },
    stopOwner: async () => { stopped++; },
    resolveBinary: () => ({ path: "/fake/firefox" }),
  });

  await expect(manager.acquire("p1")).rejects.toThrow("launch changed");
  expect(stopped).toBe(1);
  expect(launch?.firefoxOwner).toBeUndefined();
});
