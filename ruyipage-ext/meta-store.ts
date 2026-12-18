/**
 * RuyiPage sidecar files: `fpfile.txt` (opaque black box) and `ruyipage-meta.json`.
 *
 * The only predicate for a RuyiPage profile is the presence of `fpfile.txt` in
 * the profile directory. Nothing here parses the fpfile except the single-line
 * geolocation kill switch, so future kernel keys keep flowing through untouched.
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

const GEOLOCATION_ENABLED_LINE = /^\s*geolocation\.enabled\s*:\s*"?true"?\s*$/gm;
const GEOLOCATION_DETAIL_LINE = /^\s*(?:geolocation\.(?:latitude|longitude|accuracy|altitude|altitudeAccuracy|heading|speed)|latitude|longitude)\s*:.*$/gm;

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
    const hadEnabledKey = /^\s*geolocation\.enabled\s*:/m.test(original);
    let matches = 0;
    let updated = original.replace(GEOLOCATION_ENABLED_LINE, () => {
      matches++;
      return "geolocation.enabled:false";
    });
    if (hadEnabledKey && matches === 0) {
      console.warn(`[ruyipage-ext] fpfile has geolocation.enabled but not an enabled:true line: ${fpfilePath}`);
      // The key is already false/absent; make sure the explicit switch exists.
      if (!/^\s*geolocation\.enabled\s*:/m.test(updated)) {
        updated = `${updated.replace(/\n*$/, "\n")}geolocation.enabled:false\n`;
      }
    }
    const cleaned = updated.replace(GEOLOCATION_DETAIL_LINE, "");
    if (cleaned !== original) writeFileAtomic(fpfilePath, cleaned);
  }
  return next;
}
