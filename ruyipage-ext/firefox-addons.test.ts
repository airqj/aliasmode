import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncRuyipageFirefoxAddons } from "./firefox-addons.ts";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aliasmode-ruyi-addons-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function createFakeXpi(id: string, bytes: string): string {
  const path = join(root, "installed", `${id}.xpi`);
  mkdirSync(join(root, "installed"), { recursive: true });
  writeFileSync(path, bytes, "utf8");
  return path;
}

test("syncRuyipageFirefoxAddons copies assigned xpis, preserves mtime when unchanged, and cleans only AliasMode-placed addons", () => {
  const addonA = "ublock@raymondhill.net";
  const addonB = "{d10d0bf8-f5b5-c8b4-a8b2-2b9879e08c5d}";
  const userInstalled = "manual@example.org";
  const pathA = createFakeXpi(addonA, "xpi-a-v1");
  const pathB = createFakeXpi(addonB, "xpi-b-v1");

  const extensions = new Map<string, { loadDir: string }>([
    [addonA, { loadDir: pathA }],
    [addonB, { loadDir: pathB }],
  ]);
  const store = { getExtension: (id: string) => extensions.get(id) };
  const userDataDir = join(root, "profile-1");
  mkdirSync(join(userDataDir, "extensions"), { recursive: true });
  const manualTarget = join(userDataDir, "extensions", `${userInstalled}.xpi`);
  writeFileSync(manualTarget, "manual-xpi", "utf8");

  const logs: string[] = [];
  const res1 = syncRuyipageFirefoxAddons(store, { id: "p1", extensions: [addonA, addonB] }, userDataDir, (m) => logs.push(m));
  expect(res1).toEqual({ assigned: 2, missing: [] });
  expect(logs).toEqual([]);

  const targetA = join(userDataDir, "extensions", `${addonA}.xpi`);
  const targetB = join(userDataDir, "extensions", `${addonB}.xpi`);
  expect(readFileSync(targetA, "utf8")).toBe("xpi-a-v1");
  expect(readFileSync(targetB, "utf8")).toBe("xpi-b-v1");
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([addonA, addonB]);

  // Set a deterministic past mtime and re-sync with identical bytes: mtime must stay unchanged.
  const pastTime = new Date(1_700_000_000_000);
  utimesSync(targetA, pastTime, pastTime);
  const mtimeBefore = statSync(targetA).mtimeMs;
  const res2 = syncRuyipageFirefoxAddons(store, { id: "p1", extensions: [addonA, addonB] }, userDataDir);
  expect(res2).toEqual({ assigned: 2, missing: [] });
  expect(statSync(targetA).mtimeMs).toBe(mtimeBefore);

  // Content change updates the target .xpi.
  writeFileSync(pathA, "xpi-a-v2", "utf8");
  syncRuyipageFirefoxAddons(store, { id: "p1", extensions: [addonA, addonB] }, userDataDir);
  expect(readFileSync(targetA, "utf8")).toBe("xpi-a-v2");

  // Unassign addonB: removes addonB.xpi, keeps addonA.xpi and user-installed manual@example.org.xpi.
  const res3 = syncRuyipageFirefoxAddons(store, { id: "p1", extensions: [addonA] }, userDataDir);
  expect(res3).toEqual({ assigned: 1, missing: [] });
  expect(existsSync(targetA)).toBe(true);
  expect(existsSync(targetB)).toBe(false);
  expect(existsSync(manualTarget)).toBe(true);
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([addonA]);

  // Unassign all: removes addonA.xpi, writes empty tracking array, keeps manual xpi.
  const res4 = syncRuyipageFirefoxAddons(store, { id: "p1", extensions: [] }, userDataDir);
  expect(res4).toEqual({ assigned: 0, missing: [] });
  expect(existsSync(targetA)).toBe(false);
  expect(existsSync(manualTarget)).toBe(true);
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([]);
});

test("syncRuyipageFirefoxAddons filters Chromium IDs and logs missing Firefox add-ons with upstream wording", () => {
  const chromiumId = "a".repeat(32);
  const missingOne = "missing1@example.com";
  const missingTwo = "missing2@example.com";
  const userDataDir = join(root, "profile-missing");
  mkdirSync(userDataDir, { recursive: true });

  const store = { getExtension: () => null };
  const logs: string[] = [];

  const resSingle = syncRuyipageFirefoxAddons(
    store,
    { id: "p-miss", extensions: [chromiumId, missingOne] },
    userDataDir,
    (m) => logs.push(m),
  );
  expect(resSingle).toEqual({ assigned: 0, missing: [missingOne] });
  expect(logs).toEqual([`profile p-miss: assigned add-on ${missingOne} not installed on this device; skipped`]);
  expect(existsSync(join(userDataDir, "aliasmode-addons.json"))).toBe(false);

  logs.length = 0;
  const resPlural = syncRuyipageFirefoxAddons(
    store,
    { id: "p-miss", extensions: [chromiumId, missingOne, missingTwo] },
    userDataDir,
    (m) => logs.push(m),
  );
  expect(resPlural).toEqual({ assigned: 0, missing: [missingOne, missingTwo] });
  expect(logs).toEqual([`profile p-miss: assigned add-ons ${missingOne}, ${missingTwo} not installed on this device; skipped`]);
});

test("syncRuyipageFirefoxAddons cleans previously placed xpi when the add-on is removed from store", () => {
  const addonId = "removed@example.com";
  const pathA = createFakeXpi(addonId, "xpi-v1");
  const extensions = new Map<string, { loadDir: string }>([[addonId, { loadDir: pathA }]]);
  const store = { getExtension: (id: string) => extensions.get(id) };
  const userDataDir = join(root, "profile-uninstalled");
  mkdirSync(userDataDir, { recursive: true });

  const target = join(userDataDir, "extensions", `${addonId}.xpi`);
  expect(syncRuyipageFirefoxAddons(store, { id: "p-del", extensions: [addonId] }, userDataDir)).toEqual({
    assigned: 1,
    missing: [],
  });
  expect(existsSync(target)).toBe(true);

  // Simulate uninstall/missing device add-on while profile.extensions still lists the ID.
  extensions.delete(addonId);
  const logs: string[] = [];
  const res = syncRuyipageFirefoxAddons(
    store,
    { id: "p-del", extensions: [addonId] },
    userDataDir,
    (m) => logs.push(m),
  );
  expect(res).toEqual({ assigned: 0, missing: [addonId] });
  expect(existsSync(target)).toBe(false);
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([]);
  expect(logs).toEqual([`profile p-del: assigned add-on ${addonId} not installed on this device; skipped`]);
});

test("syncRuyipageFirefoxAddons recovers from corrupted or non-array aliasmode-addons.json", () => {
  const addonId = "recover@example.com";
  const pathA = createFakeXpi(addonId, "xpi-recover");
  const store = { getExtension: (id: string) => (id === addonId ? { loadDir: pathA } : null) };
  const userDataDir = join(root, "profile-corrupt");
  mkdirSync(userDataDir, { recursive: true });

  writeFileSync(join(userDataDir, "aliasmode-addons.json"), "{not-valid-json", "utf8");
  expect(syncRuyipageFirefoxAddons(store, { id: "p-corrupt", extensions: [addonId] }, userDataDir)).toEqual({
    assigned: 1,
    missing: [],
  });
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([addonId]);

  writeFileSync(join(userDataDir, "aliasmode-addons.json"), '{"not":"array"}', "utf8");
  expect(syncRuyipageFirefoxAddons(store, { id: "p-corrupt", extensions: [addonId] }, userDataDir)).toEqual({
    assigned: 1,
    missing: [],
  });
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([addonId]);
});

test("syncRuyipageFirefoxAddons deduplicates repeated IDs and treats directory loadDir as missing", () => {
  const addonId = "dup@example.com";
  const dirAddonId = "dir-bad@example.com";
  const pathA = createFakeXpi(addonId, "xpi-dup");
  const badDir = join(root, "installed", "not-a-file-dir");
  mkdirSync(badDir, { recursive: true });

  const store = {
    getExtension: (id: string) =>
      id === addonId ? { loadDir: pathA } : id === dirAddonId ? { loadDir: badDir } : null,
  };
  const userDataDir = join(root, "profile-dedup");
  mkdirSync(userDataDir, { recursive: true });

  const logs: string[] = [];
  const res = syncRuyipageFirefoxAddons(
    store,
    { id: "p-dedup", extensions: [addonId, addonId, dirAddonId, dirAddonId] },
    userDataDir,
    (m) => logs.push(m),
  );
  expect(res).toEqual({ assigned: 1, missing: [dirAddonId] });
  expect(JSON.parse(readFileSync(join(userDataDir, "aliasmode-addons.json"), "utf8"))).toEqual([addonId]);
  expect(logs).toEqual([`profile p-dedup: assigned add-on ${dirAddonId} not installed on this device; skipped`]);
});
