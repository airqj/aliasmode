/**
 * RuyiPage sidecar files: `fpfile.txt` (opaque black box) and `ruyipage-meta.json`.
 *
 * The only predicate for a RuyiPage profile is the presence of `fpfile.txt` in
 * the profile directory. Editing the fpfile parses it into ordered `key:value`
 * entries and only touches the geolocation keys, so future kernel keys keep
 * flowing through untouched.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FPFILE = "fpfile.txt";
export const META = "ruyipage-meta.json";

export interface RuyipageEmulationConfig {
  screen_width: number;
  screen_height: number;
  timezone: string;
  language?: string;
  language_primary?: string;
  accept_language?: string;
  "geolocation.enabled"?: boolean;
  "geolocation.latitude"?: number;
  "geolocation.longitude"?: number;
  "geolocation.accuracy"?: number;
  "geolocation.altitude"?: number;
  "geolocation.altitudeAccuracy"?: number;
  "geolocation.heading"?: number;
  "geolocation.speed"?: number;
  "geolocation.timestamp"?: string;
}

export interface RuyipageSidecarMeta {
  version: 1;
  /** proxyIdentityKey(profile.proxy) at the time the emulation was written. */
  lastProxyKey: string;
  emulation: RuyipageEmulationConfig;
}

export function isRuyipageDir(userDataDir: string): boolean {
  return existsSync(join(userDataDir, FPFILE));
}

let atomicTmpSeq = 0;

/** Write a file through a sibling temporary name so readers never see a partial file. */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.${++atomicTmpSeq}.tmp`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw error;
  }
}

export function readMeta(userDataDir: string): RuyipageSidecarMeta | null {
  const path = join(userDataDir, META);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as RuyipageSidecarMeta;
    if (!parsed || typeof parsed !== "object" || !parsed.emulation || typeof parsed.emulation !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeMetaAtomic(userDataDir: string, meta: RuyipageSidecarMeta): void {
  writeFileAtomic(join(userDataDir, META), `${JSON.stringify(meta, null, 2)}\n`);
}

export type FpfileEntry = { key: string; value: string } | { raw: string };

const STALE_GEOLOCATION_KEYS = new Set([
  "geolocation.latitude",
  "geolocation.longitude",
  "geolocation.accuracy",
  "geolocation.altitude",
  "geolocation.altitudeAccuracy",
  "geolocation.heading",
  "geolocation.speed",
  "latitude",
  "longitude",
]);

/**
 * Parse `key:value` lines into ordered entries. Values may contain `:` (URLs,
 * passwords, user agents), so the split happens on the first colon only. CRLF
 * and lone CR line endings are normalized; blank lines are dropped. Anything
 * without a key is kept verbatim as `raw` so unknown content round-trips.
 */
export function parseFpfile(text: string): FpfileEntry[] {
  const entries: FpfileEntry[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      entries.push({ raw: line });
      continue;
    }
    entries.push({ key: line.slice(0, colon).trim(), value: line.slice(colon + 1) });
  }
  return entries;
}

/** Serialize entries the way the kernel writer does: UTF-8, LF only, trailing LF. */
export function serializeFpfile(entries: FpfileEntry[]): string {
  if (entries.length === 0) return "";
  return entries.map((entry) => ("key" in entry ? `${entry.key}:${entry.value}` : entry.raw)).join("\n") + "\n";
}

/** Normalize line endings without altering any key or value. */
export function normalizeFpfile(text: string): string {
  return serializeFpfile(parseFpfile(text));
}

/**
 * When the proxy changed, any geolocation resolved for the old exit IP is now
 * wrong. Turn the kernel switch off and drop the stale coordinates instead of
 * handing the browser a location from another network.
 */
export function disableStaleGeolocation(
  userDataDir: string,
  meta: RuyipageSidecarMeta,
): RuyipageSidecarMeta {
  const emulation: RuyipageEmulationConfig = { ...meta.emulation, "geolocation.enabled": false };
  delete emulation["geolocation.latitude"];
  delete emulation["geolocation.longitude"];
  const next: RuyipageSidecarMeta = { ...meta, emulation };

  const fpfilePath = join(userDataDir, FPFILE);
  if (existsSync(fpfilePath)) {
    const original = readFileSync(fpfilePath, "utf8");
    const kept: FpfileEntry[] = [];
    let sawEnabled = false;
    for (const entry of parseFpfile(original)) {
      if ("key" in entry) {
        if (entry.key === "geolocation.enabled") {
          // 重复行去重为一行，与 Python dict 解析语义一致。
          if (!sawEnabled) {
            sawEnabled = true;
            kept.push({ key: "geolocation.enabled", value: "false" });
          }
          continue;
        }
        if (STALE_GEOLOCATION_KEYS.has(entry.key)) continue;
      }
      kept.push(entry);
    }
    if (!sawEnabled) kept.push({ key: "geolocation.enabled", value: "false" });
    const cleaned = serializeFpfile(kept);
    if (cleaned !== original) writeFileAtomic(fpfilePath, cleaned);
  }
  return next;
}
