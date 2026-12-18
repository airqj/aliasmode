import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExport } from "../parse.ts";
import { ProfileStore } from "../store.ts";
import {
  allocatePinnedPort,
  BIDI_PORT_REGISTRY_FILE,
  BidiPortRegistry,
  bidiPortRegistryFor,
  bidiWsUrl,
  DEFAULT_BIDI_PORT_RANGE,
  migrateLegacyBidiPorts,
  resolveBidiPortRange,
  stripCallerDebugPortArgs,
} from "./bidi-port-registry.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ruyi-bidi-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o755);
    } catch {
      /* best effort */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("allocatePinnedPort (T1-T3)", () => {
  test("T1: returns preferred when preferred is in range, not inUse, and probe returns true", () => {
    const port = allocatePinnedPort({
      range: { start: 15000, end: 15010 },
      preferred: 15005,
      inUse: new Set([15000, 15001]),
      probe: () => true,
    });
    expect(port).toBe(15005);
  });

  test("T2: skips preferred when inUse, out of range, or rejected by probe", () => {
    expect(
      allocatePinnedPort({
        range: { start: 15000, end: 15010 },
        preferred: 15002,
        inUse: new Set([15000, 15002]),
        probe: () => true,
      }),
    ).toBe(15001);

    expect(
      allocatePinnedPort({
        range: { start: 15000, end: 15010 },
        preferred: 14999,
        inUse: new Set(),
        probe: () => true,
      }),
    ).toBe(15000);

    expect(
      allocatePinnedPort({
        range: { start: 15000, end: 15010 },
        preferred: 15003,
        inUse: new Set(),
        probe: (p) => p !== 15000 && p !== 15003,
      }),
    ).toBe(15001);
  });

  test("T3: throws when no free port exists in range", () => {
    expect(() =>
      allocatePinnedPort({
        range: { start: 15000, end: 15002 },
        preferred: 15001,
        inUse: new Set([15000, 15001]),
        probe: (p) => p !== 15002,
      }),
    ).toThrow(/No free WebDriver BiDi port/);
  });
});

describe("BidiPortRegistry (T4-T5, T21)", () => {
  test("T4: set/get/delete/portsExcept persist across instances", () => {
    const dir = makeTempDir();
    const file = join(dir, BIDI_PORT_REGISTRY_FILE);
    const reg1 = new BidiPortRegistry(file);
    reg1.set("p1", 15100);
    reg1.set("p2", 15101);
    expect(reg1.get("p1")).toBe(15100);
    expect(reg1.portsExcept("p1")).toEqual(new Set([15101]));

    const reg2 = new BidiPortRegistry(file);
    expect(reg2.get("p1")).toBe(15100);
    expect(reg2.get("p2")).toBe(15101);

    reg2.delete("p1");
    expect(reg1.get("p1")).toBeNull();
    expect(reg1.portsExcept("p2")).toEqual(new Set());
  });

  test("T5: handles corrupt JSON and invalid port values gracefully", () => {
    const dir = makeTempDir();
    const file = join(dir, BIDI_PORT_REGISTRY_FILE);
    writeFileSync(file, "{not-valid-json", "utf8");

    const reg = new BidiPortRegistry(file);
    expect(reg.get("p1")).toBeNull();
    expect(reg.portsExcept("p1")).toEqual(new Set());

    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        ports: {
          zero: 0,
          neg: -1,
          float: 15000.5,
          tooBig: 70000,
          str: "15000",
          valid: 15200,
        },
      }),
      "utf8",
    );
    expect(reg.get("zero")).toBeNull();
    expect(reg.get("neg")).toBeNull();
    expect(reg.get("float")).toBeNull();
    expect(reg.get("tooBig")).toBeNull();
    expect(reg.get("str")).toBeNull();
    expect(reg.get("valid")).toBe(15200);
    expect(reg.portsExcept("other")).toEqual(new Set([15200]));
  });

  test("T4/T21: same-value set and no-op prune do not rewrite disk; read-only/missing dataRoot does not mkdir", async () => {
    const dir = makeTempDir();
    const missingDir = join(dir, "nonexistent-readonly");
    const missingReg = new BidiPortRegistry(join(missingDir, BIDI_PORT_REGISTRY_FILE));
    expect(missingReg.get("p1")).toBeNull();
    missingReg.prune(new Set(["p1"]));
    missingReg.delete("p1");
    expect(existsSync(missingDir)).toBe(false);

    const file = join(dir, BIDI_PORT_REGISTRY_FILE);
    const reg = new BidiPortRegistry(file);
    reg.set("p1", 15300);
    const mtime1 = statSync(file).mtimeMs;
    await Bun.sleep(15);

    // Same-value set does not write
    reg.set("p1", 15300);
    expect(statSync(file).mtimeMs).toBe(mtime1);

    // Prune with nothing to remove does not write
    reg.prune(new Set(["p1", "p2"]));
    expect(statSync(file).mtimeMs).toBe(mtime1);

    // Prune with stale entry writes and removes it
    reg.set("stale", 15301);
    reg.prune(new Set(["p1"]));
    expect(reg.get("stale")).toBeNull();
    expect(reg.get("p1")).toBe(15300);

    // Empty registry prune does not write
    reg.delete("p1");
    const mtimeEmpty = statSync(file).mtimeMs;
    await Bun.sleep(15);
    reg.prune(new Set());
    expect(statSync(file).mtimeMs).toBe(mtimeEmpty);

    // Read-only directory with no file: prune/get/delete do not fail
    const roDir = makeTempDir();
    chmodSync(roDir, 0o555);
    const roReg = new BidiPortRegistry(join(roDir, BIDI_PORT_REGISTRY_FILE));
    expect(roReg.get("p1")).toBeNull();
    expect(() => roReg.prune(new Set(["p1"]))).not.toThrow();
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed).toEqual({ version: 1, ports: {} });
  });
});

describe("migrateLegacyBidiPorts (T6)", () => {
  test("T6: migrates legacy profiles.bidi_port without overwriting existing registry entries and prunes stale ids", () => {
    const dir = makeTempDir();
    const store = new ProfileStore(":memory:");
    const base = parseExport("id=p1\nname=p1\n******************").profiles[0]!;
    const p1 = { ...base, id: "p1", name: "p1" };
    const p2 = { ...base, id: "p2", name: "p2" };
    const p3 = { ...base, id: "p3", name: "p3" };
    store.upsertProfile(p1);
    store.upsertProfile(p2);
    store.upsertProfile(p3);

    // Simulate legacy fork DB schema having bidi_port column
    const db = (store as unknown as { db: { exec(sql: string): void; query(sql: string): { run(...args: unknown[]): void } } }).db;
    try {
      db.exec("ALTER TABLE profiles ADD COLUMN bidi_port INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* column already exists on pre-revert fork */
    }
    db.query("UPDATE profiles SET bidi_port = ? WHERE id = ?").run(15401, p1.id);
    db.query("UPDATE profiles SET bidi_port = ? WHERE id = ?").run(15402, p2.id);
    db.query("UPDATE profiles SET bidi_port = ? WHERE id = ?").run(15403, p3.id);

    const reg = new BidiPortRegistry(join(dir, BIDI_PORT_REGISTRY_FILE));
    reg.set(p2.id, 15999);
    reg.set("deleted-profile", 15888);

    const imported = migrateLegacyBidiPorts(store, reg);
    expect(imported).toBe(2);
    expect(reg.get(p1.id)).toBe(15401);
    expect(reg.get(p2.id)).toBe(15999);
    expect(reg.get(p3.id)).toBe(15403);
    expect(reg.get("deleted-profile")).toBeNull();
    store.close();
  });

  test("T6: returns 0 without throwing when bidi_port column does not exist", () => {
    const dir = makeTempDir();
    const store = new ProfileStore(":memory:");
    // Ensure column doesn't exist by mocking db.query if running before Phase 4
    const fakeStore = {
      db: {
        query() {
          throw new Error("no such column: bidi_port");
        },
      },
      listProfiles: () => [],
    } as unknown as ProfileStore;
    const reg = new BidiPortRegistry(join(dir, BIDI_PORT_REGISTRY_FILE));
    expect(migrateLegacyBidiPorts(fakeStore, reg)).toBe(0);
    store.close();
  });
});

describe("helpers: stripCallerDebugPortArgs, resolveBidiPortRange, bidiWsUrl, bidiPortRegistryFor", () => {
  test("stripCallerDebugPortArgs removes =port form and preserves others", () => {
    expect(stripCallerDebugPortArgs(undefined)).toBeUndefined();
    const input = [
      "--no-first-run",
      "--remote-debugging-port=9222",
      "--remote-debugging-port=15001",
      "--remote-debugging-port",
      "9223",
      "https://example.com",
    ];
    const out = stripCallerDebugPortArgs(input);
    expect(out).toEqual([
      "--no-first-run",
      "--remote-debugging-port",
      "9223",
      "https://example.com",
    ]);
    // Input array is not mutated
    expect(input).toHaveLength(6);
  });

  test("resolveBidiPortRange prioritizes fallback, then launcher.bidiPortRange, then default", () => {
    expect(resolveBidiPortRange({})).toEqual(DEFAULT_BIDI_PORT_RANGE);
    expect(resolveBidiPortRange({ bidiPortRange: { start: 16000, end: 16100 } })).toEqual({
      start: 16000,
      end: 16100,
    });
    expect(
      resolveBidiPortRange(
        { bidiPortRange: { start: 16000, end: 16100 } },
        { start: 17000, end: 17050 },
      ),
    ).toEqual({ start: 17000, end: 17050 });
  });

  test("bidiWsUrl formats WebDriver BiDi endpoint", () => {
    expect(bidiWsUrl(15123)).toBe("ws://127.0.0.1:15123/session");
  });

  test("bidiPortRegistryFor caches per launcher and uses dataRoot", () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const launcherA = { dataRoot: dirA };
    const launcherB = { dataRoot: dirB };

    const regA1 = bidiPortRegistryFor(launcherA);
    const regA2 = bidiPortRegistryFor(launcherA);
    const regB = bidiPortRegistryFor(launcherB);

    expect(regA1).toBe(regA2);
    expect(regA1).not.toBe(regB);
    regA1.set("p1", 15500);
    expect(existsSync(join(dirA, BIDI_PORT_REGISTRY_FILE))).toBe(true);
    expect(regB.get("p1")).toBeNull();
  });
});
