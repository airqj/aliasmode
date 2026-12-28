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

export const FPFILE_INTERNAL_ONLY_KEYS: ReadonlySet<string> = new Set([
  "screen_width",
  "screen_height",
  "language_primary",
  "accept_language",
  "latitude",
  "longitude",
  "_userdir",
]);

export const FPFILE_DEPRECATED_KEYS: ReadonlySet<string> = new Set(["webdriver"]);

export const FPFILE_BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  "webrtc.ice_proxy_only",
  "geolocation.enabled",
  "canvas.preserveAlpha",
  "canvas.preserveWhitePoint",
  "canvas.pngMetadata",
  "webgpu.enabled",
  "proxy.rotate.enabled",
]);

export const CANVAS_NOISE_KEYS = [
  "canvas.seed",
  "canvas.strength",
  "canvas.preserveAlpha",
  "canvas.preserveWhitePoint",
  "canvas.pngMetadata",
] as const;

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

export const STALE_GEOLOCATION_KEYS: ReadonlySet<string> = new Set([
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

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Parse `key:value` lines into ordered entries. Comment lines (`#` / `//`) are
 * preserved verbatim before splitting on `:`, so `# note: manual` stays a raw
 * comment instead of turning into a key. Values may contain `:` (URLs,
 * passwords, user agents), so the split happens on the first colon only. CRLF
 * and lone CR line endings are normalized; blank lines are dropped.
 */
export function parseFpfile(text: string): FpfileEntry[] {
  const entries: FpfileEntry[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
      entries.push({ raw: line });
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      entries.push({ raw: line });
      continue;
    }
    const key = line.slice(0, colon).trim();
    if (!key) {
      entries.push({ raw: line });
      continue;
    }
    entries.push({ key, value: line.slice(colon + 1) });
  }
  return entries;
}

/** Flatten ordered entries to a key-value map (last duplicate key wins, matching kernel semantics). */
export function fpfileEntriesToMap(entries: FpfileEntry[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of entries) {
    if ("key" in entry) map[entry.key] = entry.value;
  }
  return map;
}

export function normalizeFpfileBooleanValue(value: string, key = "boolean"): "true" | "false" {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return "true";
  if (normalized === "false" || normalized === "0") return "false";
  throw new Error(`invalid boolean value for ${key}: expected true or false`);
}

function isCommentRawLine(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("#") || trimmed.startsWith("//");
}

function assertCleanFpfileScalar(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`invalid control character in ${label}`);
  }
}

export interface FpfileValidationResult {
  entries: FpfileEntry[];
  map: Record<string, string>;
  warnings: string[];
}

/**
 * Validate and normalize parsed fpfile entries for raw/full replacement writes.
 * Rejects malformed non-comment lines, control characters, BiDi internal-only
 * keys, and deprecated kernel keys; collapses duplicate keys (last value wins);
 * normalizes boolean values; and drops optional canvas noise / stale geolocation
 * keys when their parent mode switch is turned off.
 */
export function validateFpfileEntries(
  input: string | FpfileEntry[],
  opts: { allowEmpty?: boolean } = {},
): FpfileValidationResult {
  const rawEntries = typeof input === "string" ? parseFpfile(input) : input;
  const warnings: string[] = [];
  const lastValues = new Map<string, string>();
  const keyCounts = new Map<string, number>();

  for (const entry of rawEntries) {
    if (!("key" in entry)) {
      assertCleanFpfileScalar(entry.raw, `fpfile line "${entry.raw.slice(0, 40)}"`);
      if (!isCommentRawLine(entry.raw)) {
        throw new Error(`invalid fpfile line (expected key:value or comment): ${entry.raw.slice(0, 80)}`);
      }
      continue;
    }
    const key = entry.key.trim();
    if (!key) throw new Error("fpfile key cannot be empty");
    assertCleanFpfileScalar(key, `fpfile key "${key}"`);
    assertCleanFpfileScalar(entry.value, `fpfile value for "${key}"`);
    if (key.includes(":")) throw new Error(`fpfile key cannot contain ":": ${key}`);
    if (FPFILE_INTERNAL_ONLY_KEYS.has(key)) {
      throw new Error(`BiDi emulation-only key "${key}" cannot be written to fpfile.txt`);
    }
    if (FPFILE_DEPRECATED_KEYS.has(key)) {
      throw new Error(`deprecated kernel key "${key}" is not allowed in fpfile.txt`);
    }

    let value = entry.value;
    if (FPFILE_BOOLEAN_KEYS.has(key)) {
      value = normalizeFpfileBooleanValue(value, key);
    } else if (key === "canvas.mode") {
      const mode = value.trim().toLowerCase();
      if (mode !== "pixel" && mode !== "off") {
        throw new Error(`invalid canvas.mode: expected "pixel" or "off"`);
      }
      value = mode;
    }
    keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    lastValues.set(key, value);
  }

  if (lastValues.size === 0 && !opts.allowEmpty) {
    throw new Error("fpfile.txt cannot be empty");
  }

  const removeSet = new Set<string>();
  if (lastValues.get("canvas.mode") === "off") {
    const removedCanvas = CANVAS_NOISE_KEYS.filter((k) => lastValues.has(k));
    if (removedCanvas.length > 0) {
      for (const k of removedCanvas) {
        removeSet.add(k);
        lastValues.delete(k);
      }
      warnings.push(`canvas.mode=off: removed ${removedCanvas.join(", ")}`);
    }
  }
  if (lastValues.get("geolocation.enabled") === "false") {
    const removedGeo = [...STALE_GEOLOCATION_KEYS].filter((k) => lastValues.has(k));
    if (removedGeo.length > 0) {
      for (const k of removedGeo) {
        removeSet.add(k);
        lastValues.delete(k);
      }
      warnings.push(`geolocation.enabled=false: removed ${removedGeo.join(", ")}`);
    }
  }

  for (const [key, count] of keyCounts) {
    if (count > 1 && !removeSet.has(key)) {
      warnings.push(`duplicate key "${key}" collapsed (${count} lines -> kept last value)`);
    }
  }

  const emitted = new Set<string>();
  const entries: FpfileEntry[] = [];
  for (const entry of rawEntries) {
    if (!("key" in entry)) {
      entries.push({ raw: entry.raw });
      continue;
    }
    const key = entry.key.trim();
    if (removeSet.has(key) || emitted.has(key)) continue;
    emitted.add(key);
    entries.push({ key, value: lastValues.get(key)! });
  }

  return { entries, map: fpfileEntriesToMap(entries), warnings };
}

/**
 * Patch ordered fpfile entries in place while preserving comments and untouched
 * keys. For every patched key, updates its first occurrence and removes all
 * subsequent duplicate lines with the same key; new keys are appended in order.
 */
export function patchFpfileEntries(
  existingEntries: FpfileEntry[],
  patch: Record<string, string | null | undefined>,
  removeKeys?: Iterable<string>,
): FpfileEntry[] {
  const removeSet = new Set<string>();
  for (const rawKey of removeKeys ?? []) {
    const key = rawKey.trim();
    if (key) removeSet.add(key);
  }

  const normalizedPatch = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key) throw new Error("fpfile key cannot be empty");
    assertCleanFpfileScalar(key, `fpfile key "${key}"`);
    if (key.includes(":")) throw new Error(`fpfile key cannot contain ":": ${key}`);
    if (rawValue === null || rawValue === undefined) {
      removeSet.add(key);
      continue;
    }
    if (FPFILE_INTERNAL_ONLY_KEYS.has(key)) {
      throw new Error(`BiDi emulation-only key "${key}" cannot be written to fpfile.txt`);
    }
    if (FPFILE_DEPRECATED_KEYS.has(key)) {
      throw new Error(`deprecated kernel key "${key}" is not allowed in fpfile.txt`);
    }
    assertCleanFpfileScalar(rawValue, `fpfile value for "${key}"`);
    let value = rawValue;
    if (FPFILE_BOOLEAN_KEYS.has(key)) {
      value = normalizeFpfileBooleanValue(value, key);
    } else if (key === "canvas.mode") {
      const mode = value.trim().toLowerCase();
      if (mode !== "pixel" && mode !== "off") {
        throw new Error(`invalid canvas.mode: expected "pixel" or "off"`);
      }
      value = mode;
    }
    removeSet.delete(key);
    normalizedPatch.set(key, value);
  }

  if (normalizedPatch.get("canvas.mode") === "off") {
    for (const k of CANVAS_NOISE_KEYS) {
      normalizedPatch.delete(k);
      removeSet.add(k);
    }
  }

  if (normalizedPatch.get("geolocation.enabled") === "false") {
    for (const k of STALE_GEOLOCATION_KEYS) {
      normalizedPatch.delete(k);
      removeSet.add(k);
    }
  }

  const applied = new Set<string>();
  const out: FpfileEntry[] = [];
  for (const entry of existingEntries) {
    if (!("key" in entry)) {
      out.push(entry);
      continue;
    }
    if (removeSet.has(entry.key)) continue;
    if (normalizedPatch.has(entry.key)) {
      if (!applied.has(entry.key)) {
        applied.add(entry.key);
        out.push({ key: entry.key, value: normalizedPatch.get(entry.key)! });
      }
      // Drop any subsequent duplicate lines for the target key.
      continue;
    }
    out.push(entry);
  }

  for (const [key, value] of normalizedPatch) {
    if (!applied.has(key)) out.push({ key, value });
  }
  return out;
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
