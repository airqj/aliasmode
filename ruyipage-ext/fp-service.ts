/**
 * Service layer for RuyiPage fingerprint read-only inspection and one-click
 * regeneration.
 *
 * Strictly scoped to `aliasmode/ruyipage-ext/`: upstream files remain untouched.
 * `fpfile.txt` is treated as an immutable generated snapshot: manual field/raw
 * editing is intentionally unsupported to preserve cross-field fingerprint
 * consistency. Only `regenerateFingerprint` mutates `fpfile.txt`, enforcing
 * CSRF checks (in the HTTP layer), `isRuyipageDir`, `profileDeletionBlocked`,
 * shared `mutatingIds` locking with `handleUpdate`, post-await live profile
 * reload, and SQLite + `profile.firefox.config` synchronization.
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Launcher } from "../launcher.ts";
import type { ProfileStore } from "../store.ts";
import { assertSafeProfileId } from "../profile-id.ts";
import {
  MAX_SCREEN_DIMENSION,
  MIN_SCREEN_HEIGHT,
  MIN_SCREEN_WIDTH,
  parseStrictTimezone,
} from "../parse.ts";
import { normalizeProfileLocale } from "../profile-locale.ts";
import { proxyIdentityKey } from "../proxy.ts";
import { setFirefoxScreen, syncFirefoxTimezone } from "../firefox-config.ts";
import type { Profile, ProxySpec } from "../types.ts";
import type { RuyipageLauncherInternals } from "./launcher-patch.ts";
import {
  CANVAS_NOISE_KEYS,
  FPFILE,
  META,
  fpfileEntriesToMap,
  isRuyipageDir,
  parseFpfile,
  patchFpfileEntries,
  readMeta,
  serializeFpfile,
  validateFpfileEntries,
  writeFileAtomic,
  writeMetaAtomic,
  type RuyipageEmulationConfig,
  type RuyipageSidecarMeta,
} from "./meta-store.ts";
import { isLoopbackHostname } from "./port-forwarder.ts";
import {
  generateRuyipageFpfileViaPython,
  resolveRuyipageFirefoxBinary,
  type RuyipageBinary,
} from "./process-runner.ts";

const DEFAULT_FALLBACK_FIREFOX_MAJOR = 161;
const PROFILE_PROBE_CONCURRENCY = 4;

export interface RuyipageProfileListItem {
  user_id: string;
  name: string;
  group: string;
  running: boolean;
  is_ruyipage: boolean;
  proxy_summary: string;
  screen: string;
  timezone: string;
  language: string;
  canvas_mode: string;
  useragent: string;
  webgl_renderer: string;
}

export interface RuyipageFingerprintDetail {
  user_id: string;
  name: string;
  group: string;
  running: boolean;
  firefox_major: number;
  proxy_summary: string;
  emulation: RuyipageEmulationConfig;
  fp_map: Record<string, string>;
  raw_fpfile: string;
  key_count: number;
}

export interface RuyipageRegenerateResult {
  user_id: string;
  running: boolean;
  restart_required: boolean;
  seed_used: string;
  emulation: RuyipageEmulationConfig;
  fp_map: Record<string, string>;
  raw_fpfile: string;
  warnings: string[];
}

export interface RuyipageFpServiceDeps {
  store: ProfileStore;
  launcher: Launcher;
  mutatingIds: Set<string>;
  generateFpfile?: typeof generateRuyipageFpfileViaPython;
  resolveBinary?: () => RuyipageBinary;
}

export interface CsrfCheckError {
  status: number;
  msg: string;
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Return only `type://host:port` (never proxy credentials). */
export function proxySummary(proxy: ProxySpec | null): string {
  if (!proxy || !proxy.host) return "";
  return `${proxy.type}://${proxy.host}${proxy.port ? `:${proxy.port}` : ""}`;
}

function isPrivateIpAddress(rawHostname: string): boolean {
  let host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.startsWith("::ffff:")) {
    return isPrivateIpAddress(host.slice(7));
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    const d = Number(v4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  // Unique local (fc00::/7) and link-local (fe80::/10) IPv6 addresses.
  if (host.includes(":")) {
    if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true;
    if (/^fe[89ab][0-9a-f]{0,1}:/.test(host)) return true;
  }
  return false;
}

/**
 * Guard all mutating `/api/v1/ruyipage/*` POST endpoints against browser
 * cross-site simple-request CSRF on `0.0.0.0:50400` and loopback hosts.
 */
export function validateWriteCsrf(req: Request): CsrfCheckError | null {
  const rawType = req.headers.get("content-type") ?? "";
  const mediaType = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    return { status: 415, msg: "Content-Type must be application/json" };
  }

  const originHeader = req.headers.get("origin");
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") {
      return { status: 403, msg: "cross-origin request blocked: invalid Origin" };
    }
    let originUrl: URL;
    try {
      originUrl = new URL(trimmed);
    } catch {
      return { status: 403, msg: "cross-origin request blocked: malformed Origin" };
    }
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      return { status: 403, msg: "cross-origin request blocked: unsupported Origin protocol" };
    }
    const reqUrl = new URL(req.url);
    const hostHeader = req.headers.get("host")?.trim();
    const reqHost = (hostHeader || reqUrl.host).toLowerCase();
    const sameOrigin = originUrl.host.toLowerCase() === reqHost;
    if (!sameOrigin && !isLoopbackHostname(originUrl.hostname) && !isPrivateIpAddress(originUrl.hostname)) {
      return { status: 403, msg: `cross-origin request blocked: untrusted Origin ${originUrl.origin}` };
    }
  }
  return null;
}

function safePrimaryLocaleFromRaw(raw: string | undefined): string {
  if (!raw) return "";
  const first = raw.split(",")[0]?.trim() ?? "";
  if (!first) return "";
  try {
    return normalizeProfileLocale(first) ?? "";
  } catch {
    return "";
  }
}

function parseFiniteNumber(value: unknown, field: string): number {
  let num: number;
  if (typeof value === "number") num = value;
  else if (typeof value === "string" && value.trim()) num = Number(value.trim());
  else throw new Error(`invalid ${field}: expected a finite number`);
  if (!Number.isFinite(num)) throw new Error(`invalid ${field}: expected a finite number`);
  return num;
}

function parseStrictScreenDim(value: unknown, field: string, min: number, max: number): number {
  const num = parseFiniteNumber(value, field);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`invalid ${field}: expected an integer from ${min} to ${max}`);
  }
  return num;
}

function sanitizeEmulationGeolocation(emulation: RuyipageEmulationConfig): RuyipageEmulationConfig {
  const next: RuyipageEmulationConfig = { ...emulation };
  if (next["geolocation.enabled"] !== true) {
    next["geolocation.enabled"] = false;
    delete next["geolocation.latitude"];
    delete next["geolocation.longitude"];
    delete next["geolocation.accuracy"];
    delete next["geolocation.altitude"];
    delete next["geolocation.altitudeAccuracy"];
    delete next["geolocation.heading"];
    delete next["geolocation.speed"];
    delete next["geolocation.timestamp"];
  } else if (
    typeof next["geolocation.latitude"] !== "number" ||
    !Number.isFinite(next["geolocation.latitude"]) ||
    typeof next["geolocation.longitude"] !== "number" ||
    !Number.isFinite(next["geolocation.longitude"])
  ) {
    next["geolocation.enabled"] = false;
    delete next["geolocation.latitude"];
    delete next["geolocation.longitude"];
  }
  return next;
}

function fallbackMeta(profile: Profile, dir: string, fpMap?: Record<string, string>): RuyipageSidecarMeta {
  const existing = readMeta(dir);
  if (existing) return existing;
  const primaryLocale = safePrimaryLocaleFromRaw(profile.locale || fpMap?.language);
  return {
    version: 1,
    lastProxyKey: proxyIdentityKey(profile.proxy),
    emulation: sanitizeEmulationGeolocation({
      screen_width: profile.screenWidth,
      screen_height: profile.screenHeight,
      timezone: profile.timezone || fpMap?.timezone || "UTC",
      ...(primaryLocale ? { language: primaryLocale, language_primary: primaryLocale } : {}),
      "geolocation.enabled": false,
    }),
  };
}

function buildDisplayEmulation(
  profile: Profile,
  meta: RuyipageSidecarMeta,
  fpMap: Record<string, string>,
): RuyipageEmulationConfig {
  const primaryLocale =
    safePrimaryLocaleFromRaw(meta.emulation.language)
    || safePrimaryLocaleFromRaw(meta.emulation.language_primary)
    || safePrimaryLocaleFromRaw(profile.locale)
    || safePrimaryLocaleFromRaw(fpMap.language);
  return {
    ...meta.emulation,
    screen_width: meta.emulation.screen_width || profile.screenWidth,
    screen_height: meta.emulation.screen_height || profile.screenHeight,
    timezone: meta.emulation.timezone || fpMap.timezone || profile.timezone || "UTC",
    ...(primaryLocale ? { language: primaryLocale, language_primary: primaryLocale } : {}),
  };
}

function applyProfileSyncAndUpsert(
  store: ProfileStore,
  baseProfile: Profile,
  update: {
    screenWidth: number;
    screenHeight: number;
    timezone: string;
    locale: string;
  },
): Profile {
  const next: Profile = {
    ...baseProfile,
    ...(baseProfile.firefox
      ? { firefox: { ...baseProfile.firefox, config: { ...baseProfile.firefox.config } } }
      : {}),
  };

  let clearTimezone = false;
  if (update.timezone) {
    next.timezone = update.timezone;
    next.timezoneManual = true;
  } else {
    next.timezone = "";
    delete next.timezoneManual;
    clearTimezone = true;
  }

  if (update.locale) {
    next.locale = update.locale;
    next.localeManual = true;
  } else {
    delete next.locale;
    delete next.localeManual;
  }

  next.screenWidth = update.screenWidth;
  next.screenHeight = update.screenHeight;

  if (next.engine === "firefox" && next.firefox) {
    syncFirefoxTimezone(next);
    setFirefoxScreen(next, next.screenWidth, next.screenHeight);
  }

  store.upsertProfile(next);
  if (clearTimezone) {
    store.setTimezone(next.id, "");
  }
  return next;
}

function restoreFileSnapshot(path: string, previous: string | null): void {
  try {
    if (previous === null) {
      if (existsSync(path)) unlinkSync(path);
    } else {
      writeFileAtomic(path, previous);
    }
  } catch {
    /* best effort rollback */
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const run = async () => {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

function readFpfileIfPresent(dir: string): string {
  const path = join(dir, FPFILE);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function readMetaRawIfPresent(dir: string): string | null {
  const path = join(dir, META);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function createRuyipageFpService(deps: RuyipageFpServiceDeps) {
  const { store, launcher, mutatingIds } = deps;
  const generateFpfile = deps.generateFpfile ?? generateRuyipageFpfileViaPython;
  const resolveBinary = deps.resolveBinary ?? (() => resolveRuyipageFirefoxBinary());
  const dirOf = (id: string) => launcher.userDataDir(id);

  function probeFirefoxMajor(): number {
    try {
      return resolveBinary().major ?? DEFAULT_FALLBACK_FIREFOX_MAJOR;
    } catch {
      return DEFAULT_FALLBACK_FIREFOX_MAJOR;
    }
  }

  function hasStartHint(id: string): boolean {
    if (store.getLaunch(id)) return true;
    const internals = launcher as unknown as Partial<RuyipageLauncherInternals>;
    return Boolean(internals.__ruyipageStartsInFlight?.has(id));
  }

  function assertRuyipageProfileWritable(rawId: unknown): { userId: string; profile: Profile; dir: string } {
    assertSafeProfileId(rawId);
    const userId = String(rawId);
    const profile = store.getProfile(userId);
    if (!profile || store.isTrashed(userId)) {
      throw new Error(`profile not found: ${userId}`);
    }
    const dir = dirOf(userId);
    if (!isRuyipageDir(dir)) {
      throw new Error(`profile is not a RuyiPage environment: ${userId}`);
    }
    if (launcher.profileDeletionBlocked(userId)) {
      throw new Error(`profile lifecycle operation in progress: ${userId}`);
    }
    return { userId, profile, dir };
  }

  async function listProfiles(includeAll: boolean): Promise<{ list: RuyipageProfileListItem[] }> {
    const profiles = store.listProfiles();
    const candidates = profiles
      .map((profile) => {
        const dir = dirOf(profile.id);
        const isRuyipage = isRuyipageDir(dir);
        return { profile, dir, isRuyipage };
      })
      .filter((entry) => includeAll || entry.isRuyipage);

    const runningMap = new Map<string, boolean>();
    const maybeRunning = candidates.filter((c) => hasStartHint(c.profile.id));
    if (maybeRunning.length > 0) {
      const states = await mapWithConcurrency(
        maybeRunning,
        PROFILE_PROBE_CONCURRENCY,
        async (entry) => ({
          id: entry.profile.id,
          running: await launcher.certifiedActive(entry.profile.id).catch(() => false),
        }),
      );
      for (const s of states) runningMap.set(s.id, s.running);
    }

    const list: RuyipageProfileListItem[] = candidates.map(({ profile, dir, isRuyipage }) => {
      if (!isRuyipage) {
        return {
          user_id: profile.id,
          name: profile.name,
          group: profile.group,
          running: runningMap.get(profile.id) ?? false,
          is_ruyipage: false,
          proxy_summary: proxySummary(profile.proxy),
          screen: `${profile.screenWidth}x${profile.screenHeight}`,
          timezone: profile.timezone || "",
          language: safePrimaryLocaleFromRaw(profile.locale),
          canvas_mode: "",
          useragent: profile.ua || "",
          webgl_renderer: "",
        };
      }
      const fpMap = fpfileEntriesToMap(parseFpfile(readFpfileIfPresent(dir)));
      const meta = fallbackMeta(profile, dir, fpMap);
      const emu = buildDisplayEmulation(profile, meta, fpMap);
      return {
        user_id: profile.id,
        name: profile.name,
        group: profile.group,
        running: runningMap.get(profile.id) ?? false,
        is_ruyipage: true,
        proxy_summary: proxySummary(profile.proxy),
        screen: `${emu.screen_width}x${emu.screen_height}`,
        timezone: emu.timezone || "",
        language: emu.language || "",
        canvas_mode: fpMap["canvas.mode"] ?? "",
        useragent: fpMap.useragent ?? profile.ua ?? "",
        webgl_renderer: fpMap["webgl.unmasked_renderer"] ?? fpMap["webgl.renderer"] ?? "",
      };
    });

    return { list };
  }

  async function getFingerprint(rawId: unknown): Promise<RuyipageFingerprintDetail> {
    assertSafeProfileId(rawId);
    const userId = String(rawId);
    const profile = store.getProfile(userId);
    if (!profile || store.isTrashed(userId)) {
      throw new Error(`profile not found: ${userId}`);
    }
    const dir = dirOf(userId);
    if (!isRuyipageDir(dir)) {
      throw new Error(`profile is not a RuyiPage environment: ${userId}`);
    }
    const rawFpfile = readFpfileIfPresent(dir);
    const fpMap = fpfileEntriesToMap(parseFpfile(rawFpfile));
    const meta = fallbackMeta(profile, dir, fpMap);
    const emulation = buildDisplayEmulation(profile, meta, fpMap);
    const running = await launcher.certifiedActive(userId).catch(() => false);
    return {
      user_id: userId,
      name: profile.name,
      group: profile.group,
      running,
      firefox_major: probeFirefoxMajor(),
      proxy_summary: proxySummary(profile.proxy),
      emulation,
      fp_map: fpMap,
      raw_fpfile: rawFpfile,
      key_count: Object.keys(fpMap).length,
    };
  }

  async function regenerateFingerprint(body: unknown): Promise<RuyipageRegenerateResult> {
    if (!isObject(body)) throw new Error("request body must be a JSON object");
    const { userId, profile, dir } = assertRuyipageProfileWritable(body.user_id);
    if (mutatingIds.has(userId)) {
      throw new Error(`profile mutation already in progress: ${userId}`);
    }
    mutatingIds.add(userId);
    try {
      const keepGeoLocale = body.keep_geo_locale !== false;
      let canvasMode: "pixel" | "off" = "pixel";
      if (body.canvas_mode !== undefined) {
        if (body.canvas_mode !== "pixel" && body.canvas_mode !== "off") {
          throw new Error('invalid canvas_mode: expected "pixel" or "off"');
        }
        canvasMode = body.canvas_mode;
      }

      const existingMap = fpfileEntriesToMap(parseFpfile(readFpfileIfPresent(dir)));
      const existingMeta = fallbackMeta(profile, dir, existingMap);

      let timezone: string;
      if (Object.hasOwn(body, "timezone") && body.timezone !== undefined && body.timezone !== "") {
        timezone = parseStrictTimezone(String(body.timezone));
      } else if (keepGeoLocale) {
        timezone = existingMeta.emulation.timezone || profile.timezone || existingMap.timezone || "UTC";
      } else {
        timezone = "UTC";
      }

      let language: string;
      if (Object.hasOwn(body, "language") && body.language !== undefined && body.language !== "") {
        if (typeof body.language !== "string") {
          throw new Error("invalid locale: expected a BCP-47 language tag");
        }
        language = normalizeProfileLocale(body.language) ?? "en-US";
      } else if (keepGeoLocale) {
        language =
          safePrimaryLocaleFromRaw(existingMeta.emulation.language)
          || safePrimaryLocaleFromRaw(profile.locale)
          || safePrimaryLocaleFromRaw(existingMap.language)
          || "en-US";
      } else {
        language = "en-US";
      }

      const screenWidth = Object.hasOwn(body, "screen_width") && body.screen_width !== undefined && body.screen_width !== ""
        ? parseStrictScreenDim(body.screen_width, "screen_width", MIN_SCREEN_WIDTH, MAX_SCREEN_DIMENSION)
        : keepGeoLocale
          ? (existingMeta.emulation.screen_width || profile.screenWidth || 1920)
          : 1920;
      const screenHeight = Object.hasOwn(body, "screen_height") && body.screen_height !== undefined && body.screen_height !== ""
        ? parseStrictScreenDim(body.screen_height, "screen_height", MIN_SCREEN_HEIGHT, MAX_SCREEN_DIMENSION)
        : keepGeoLocale
          ? (existingMeta.emulation.screen_height || profile.screenHeight || 1080)
          : 1080;

      const seedUsed = `regen:${userId}:${crypto.randomUUID()}`;
      const firefoxMajor = probeFirefoxMajor();
      const generated = await generateFpfile({
        proxy: profile.proxy,
        screen: `${screenWidth}x${screenHeight}`,
        firefoxMajor,
        profileId: userId,
        timezone: timezone || undefined,
        locale: language || undefined,
        seed: seedUsed,
        canvasMode,
      });

      const warnings: string[] = [];
      let entries = parseFpfile(generated.fpfileContent);
      if (canvasMode === "off") {
        const beforeMap = fpfileEntriesToMap(entries);
        const removed = CANVAS_NOISE_KEYS.filter((k) => k in beforeMap);
        entries = patchFpfileEntries(entries, { "canvas.mode": "off" });
        if (removed.length > 0) {
          warnings.push(`canvas.mode=off: removed ${removed.join(", ")}`);
        }
      }
      const validated = validateFpfileEntries(entries);
      warnings.push(...validated.warnings);
      const finalRaw = serializeFpfile(validated.entries);
      const finalMap = validated.map;

      // Re-read live profile after await so concurrent name/proxy changes are never overwritten.
      const current = store.getProfile(userId);
      if (!current || store.isTrashed(userId)) {
        throw new Error(`profile was removed or trashed during regeneration: ${userId}`);
      }
      if (launcher.profileDeletionBlocked(userId)) {
        throw new Error(`profile lifecycle operation in progress: ${userId}`);
      }
      if (!isRuyipageDir(dir)) {
        throw new Error(`profile is no longer a RuyiPage environment: ${userId}`);
      }

      const finalEmulation = sanitizeEmulationGeolocation({
        ...generated.emulation,
        screen_width: screenWidth,
        screen_height: screenHeight,
        timezone: timezone || generated.emulation.timezone || "UTC",
        language,
        language_primary: language,
        "geolocation.enabled": false,
      });
      const nextMeta: RuyipageSidecarMeta = {
        version: 1,
        lastProxyKey: proxyIdentityKey(current.proxy),
        emulation: finalEmulation,
      };

      const fpfilePath = join(dir, FPFILE);
      const metaPath = join(dir, META);
      const originalRaw = readFpfileIfPresent(dir);
      const originalMetaRaw = readMetaRawIfPresent(dir);

      writeFileAtomic(fpfilePath, finalRaw);
      writeMetaAtomic(dir, nextMeta);
      try {
        applyProfileSyncAndUpsert(store, current, {
          screenWidth,
          screenHeight,
          timezone,
          locale: language,
        });
      } catch (error) {
        restoreFileSnapshot(fpfilePath, originalRaw);
        restoreFileSnapshot(metaPath, originalMetaRaw);
        throw error;
      }

      const running = await launcher.certifiedActive(userId).catch(() => false);
      return {
        user_id: userId,
        running,
        restart_required: running,
        seed_used: seedUsed,
        emulation: finalEmulation,
        fp_map: finalMap,
        raw_fpfile: finalRaw,
        warnings,
      };
    } finally {
      mutatingIds.delete(userId);
    }
  }

  return {
    listProfiles,
    getFingerprint,
    regenerateFingerprint,
  };
}

export type RuyipageFpService = ReturnType<typeof createRuyipageFpService>;
