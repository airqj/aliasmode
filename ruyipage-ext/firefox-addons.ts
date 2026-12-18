/**
 * RuyiPage Firefox add-on synchronization.
 *
 * Mirrors upstream Launcher.syncFirefoxAddons semantics inside ruyipage-ext so
 * `launcher.ts` stays completely untouched.
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isFirefoxAddonId } from "../extensions.ts";
import { writeFileAtomic } from "./meta-store.ts";

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

export interface SyncFirefoxAddonsResult {
  assigned: number;
  missing: string[];
}

export function syncRuyipageFirefoxAddons(
  store: { getExtension(id: string): { loadDir: string } | null | undefined },
  profile: { id: string; extensions?: string[] },
  userDataDir: string,
  log?: (msg: string) => void,
): SyncFirefoxAddonsResult {
  const dir = join(userDataDir, "extensions");
  const listPath = join(userDataDir, "aliasmode-addons.json");
  let placed: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(listPath, "utf8"));
    if (Array.isArray(parsed)) placed = parsed;
  } catch {
    /* first sync or corrupted tracking file */
  }
  const seen = new Set<string>();
  const assigned: string[] = [];
  const missing: string[] = [];
  for (const id of profile.extensions ?? []) {
    if (!isFirefoxAddonId(id) || seen.has(id)) continue;
    seen.add(id);
    const addon = store.getExtension(id);
    if (!addon || !isRegularFile(addon.loadDir)) {
      missing.push(id);
      continue;
    }
    mkdirSync(dir, { recursive: true });
    const target = join(dir, `${id}.xpi`);
    const targetIsFile = isRegularFile(target);
    if (!targetIsFile && pathExists(target)) {
      rmSync(target, { recursive: true, force: true });
    }
    // Copy only on change: a new file time makes Firefox reinstall the add-on.
    if (!targetIsFile || !readFileSync(target).equals(readFileSync(addon.loadDir))) {
      copyFileSync(addon.loadDir, target);
    }
    assigned.push(id);
  }
  for (const id of placed) {
    if (typeof id === "string" && isFirefoxAddonId(id) && !assigned.includes(id)) {
      rmSync(join(dir, `${id}.xpi`), { force: true });
    }
  }
  if (assigned.length || placed.length) {
    writeFileAtomic(listPath, JSON.stringify(assigned));
  }
  if (missing.length) {
    log?.(
      `profile ${profile.id}: assigned add-on${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not installed on this device; skipped`,
    );
  }
  return { assigned: assigned.length, missing };
}
