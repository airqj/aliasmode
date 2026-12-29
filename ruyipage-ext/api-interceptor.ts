/**
 * AdsPower-compatible API interception for RuyiPage profiles.
 *
 * Only requests that opt in with `firefox_runtime: "ruyipage"` (create) or
 * responses that belong to a profile directory holding `fpfile.txt` are
 * touched. Everything else is passed straight to the original handler.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Launcher } from "../launcher.ts";
import type { ProfileStore } from "../store.ts";
import type { NewProfileInput } from "../create.ts";
import { buildNewProfile, generateId } from "../create.ts";
import { assertSafeProfileId } from "../profile-id.ts";
import { parseStrictCores, parseStrictResolution, parseStrictTimezone } from "../parse.ts";
import { normalizeProfileLocale } from "../profile-locale.ts";
import { normalizeProxySpec, proxyIdentityKey } from "../proxy.ts";
import { attachTimezones } from "../geoip.ts";
import { completeProfileFingerprint, syncFirefoxTimezone } from "../firefox-config.ts";
import { deterministicSeed, editedProfileHardware } from "../fingerprint.ts";
import { creationFingerprintEdits } from "../fingerprint-presets.ts";
import type { Profile, ProxySpec } from "../types.ts";
import { callFirefoxOwner } from "../firefox-runtime.ts";
import { getOrCreateOwnerLeaseManager, type RuyipageOwnerLeaseManager } from "./owner-lease.ts";
import {
  FPFILE,
  disableStaleGeolocation,
  normalizeFpfile,
  isRuyipageDir,
  readMeta,
  writeFileAtomic,
  writeMetaAtomic,
  type RuyipageEmulationConfig,
  type RuyipageSidecarMeta,
} from "./meta-store.ts";
import { needsRuyiRelay } from "./launcher-patch.ts";
import {
  bidiPortRegistryFor,
  bidiWsUrl,
  resolveBidiPortRange,
  type BidiPortRange,
  type BidiPortRegistry,
} from "./bidi-port-registry.ts";
import {
  generateRuyipageFpfileViaPython,
  resolveRuyipageFirefoxBinary,
  syncRuyipageUserJs,
  type RuyipageBinary,
} from "./process-runner.ts";
import {
  debugPortFromPayload,
  resolveRuyipageForwardTarget,
  rewriteLoopbackWsUrl,
  ruyipagePortForwards,
  type EnsureForwardOptions,
  type RuyipageForwardEndpoint,
  type RuyipageForwardTarget,
} from "./port-forwarder.ts";
import { createRuyipageFpService, validateWriteCsrf } from "./fp-service.ts";
import { renderRuyipageFpPage } from "./fp-ui.ts";

type GeoipFetch = (url: string, init: RequestInit) => Promise<{ json(): Promise<any> }>;

export interface RuyipageInterceptorDeps {
  store: ProfileStore;
  launcher: Launcher;
  /** When false (Cloud/hub owns the roster), create/update stay on the original path. */
  localCreate?: boolean;
  geoipFetch?: GeoipFetch;
  generateFpfile?: typeof generateRuyipageFpfileViaPython;
  resolveBinary?: () => RuyipageBinary;
  resolveForwardTarget?: (req: Request) => RuyipageForwardTarget | null;
  ensureForwarder?: (
    profileId: string,
    target: RuyipageForwardTarget,
    targetPort: number,
    opts?: EnsureForwardOptions,
  ) => Promise<RuyipageForwardEndpoint | null>;
  ownerLeases?: RuyipageOwnerLeaseManager;
  callOwner?: typeof callFirefoxOwner;
  bidiPortRange?: BidiPortRange;
}

function parseDirectDebugPort(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  if (typeof value === "string" && /^\d{1,5}$/.test(value.trim())) {
    const port = Number(value.trim());
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  }
  return null;
}

/**
 * Inject AdsPower-compatible WebDriver BiDi fields (`debug_port`, `webSocketUrl`, `ws.puppeteer`)
 * into a Firefox `/browser/start` or `/browser/active` response `data` object.
 *
 * Returns `null` when `data.engine !== "firefox"` or when no valid BiDi port can be resolved.
 * Native Firefox strictly reads from `registry` (never `launch.debugPort` or `ws.playwright`).
 */
export function injectFirefoxBidiFields(
  data: Record<string, any>,
  opts: {
    profileId: string;
    profile: Profile | null;
    isRuyipage: boolean;
    store: ProfileStore;
    registry: BidiPortRegistry;
  },
): Record<string, any> | null {
  if (data.engine !== "firefox") return null;
  let port: number | null = opts.registry.get(opts.profileId);
  if (port === null && opts.isRuyipage) {
    const launchPort = opts.store.getLaunch(opts.profileId)?.debugPort;
    port = parseDirectDebugPort(launchPort) ?? parseDirectDebugPort(data.debug_port);
  }
  if (port === null) return null;

  const url = bidiWsUrl(port);
  const next: Record<string, any> = {
    ...data,
    debug_port: String(port),
    webSocketUrl: url,
  };
  const nextWs: Record<string, any> = isObject(data.ws) ? { ...data.ws } : {};
  nextWs.puppeteer = url;
  if (opts.isRuyipage) delete nextWs.playwright;
  next.ws = nextWs;
  return next;
}

/**
 * Response-only BiDi decorator for remote/cloud browser control paths that bypass
 * the full local Ruyipage interceptor (no LAN rewriting).
 */
export async function decorateBidiResponse(
  req: Request,
  res: Response,
  deps: { launcher: Launcher; store: ProfileStore },
): Promise<Response> {
  if (!res.ok) return res;
  const url = new URL(req.url);
  if (url.pathname !== "/api/v1/browser/start" && url.pathname !== "/api/v1/browser/active") {
    return res;
  }
  let payload: any;
  try {
    payload = await res.clone().json();
  } catch {
    return res;
  }
  if (!isObject(payload) || payload.code !== 0 || !isObject(payload.data)) return res;
  const userId = url.searchParams.get("user_id") ?? "";
  if (!userId) return res;
  const profile = deps.store.getProfile(userId);
  if (!profile) return res;
  const ruyipage = isRuyipageDir(deps.launcher.userDataDir(userId));
  const data = payload.data;

  if (data.engine === "firefox") {
    const injected = injectFirefoxBidiFields(data, {
      profileId: userId,
      profile,
      isRuyipage: ruyipage,
      store: deps.store,
      registry: bidiPortRegistryFor(deps.launcher, deps.store),
    });
    if (!injected) return res;
    payload.data = injected;
    return Response.json(payload, { status: res.status });
  }

  if (ruyipage && url.pathname === "/api/v1/browser/start") {
    const port = parseDirectDebugPort(data.debug_port);
    if (port === null) return res;
    const wsUrl = bidiWsUrl(port);
    const nextWs: Record<string, any> = isObject(data.ws) ? { ...data.ws } : {};
    nextWs.puppeteer = wsUrl;
    delete nextWs.playwright;
    payload.data = {
      ...data,
      debug_port: String(port),
      webSocketUrl: wsUrl,
      ws: nextWs,
    };
    return Response.json(payload, { status: res.status });
  }

  return res;
}

const ruyipageInterceptors = new WeakMap<Launcher, ReturnType<typeof createRuyipageInterceptor>>();

export async function interceptAutomationRequest(
  req: Request,
  opts: { launcher: Launcher; store: ProfileStore; remoteOrCloud?: boolean },
  next: () => Promise<Response>,
): Promise<Response> {
  const { launcher, store } = opts;
  if (opts.remoteOrCloud) {
    const res = await next();
    return decorateBidiResponse(req, res, { launcher, store });
  }
  let interceptor = ruyipageInterceptors.get(launcher);
  if (!interceptor) {
    interceptor = createRuyipageInterceptor({ store, launcher, localCreate: true });
    ruyipageInterceptors.set(launcher, interceptor);
  }
  return interceptor(req, next);
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(msg: string, status = 200): Response {
  return Response.json({ code: -1, msg, data: {} }, { status });
}

function ok(data: unknown): Response {
  return Response.json({ code: 0, msg: "success", data });
}

function normalizeGroup(g: unknown): string {
  const s = String(g ?? "").trim();
  return s === "0" ? "" : s;
}

function proxyFromCreateBody(px: any): ProxySpec | null {
  if (!isObject(px) || !nonEmptyString(px.proxy_host)) return null;
  return normalizeProxySpec({
    type: String(px.proxy_type || "http"),
    host: String(px.proxy_host).trim(),
    port: String(px.proxy_port ?? ""),
    user: String(px.proxy_user ?? ""),
    pass: String(px.proxy_password ?? ""),
  });
}

function screenFromBody(body: any): string {
  const raw = nonEmptyString(body?.fingerprint_config?.screen_resolution) ?? nonEmptyString(body?.screen);
  if (raw) {
    try {
      const { width, height } = parseStrictResolution(raw.replace(/_/g, "x"));
      if (width >= 320 && width <= 7680 && height >= 320 && height <= 7680) return `${width}x${height}`;
    } catch {
      /* fall through to the builder default */
    }
  }
  return "";
}

function inputFromRuyipageCreateBody(body: any, id: string): NewProfileInput {
  return {
    name: (typeof body?.name === "string" ? body.name : "").trim() || id,
    group: normalizeGroup(body?.group_id),
    platform: typeof body?.domain_name === "string" ? body.domain_name : "",
    username: typeof body?.username === "string" ? body.username : "",
    password: typeof body?.password === "string" ? body.password : "",
    email: typeof body?.email === "string" ? body.email : "",
    emailPassword: typeof body?.email_password === "string"
      ? body.email_password
      : (typeof body?.emailPassword === "string" ? body.emailPassword : ""),
    twofa: typeof body?.fakey === "string"
      ? body.fakey
      : (typeof body?.twofa === "string" ? body.twofa : ""),
    proxy: proxyFromCreateBody(body?.user_proxy_config),
    screen: screenFromBody(body),
    engine: "firefox",
  };
}

function adsPowerProxyConfig(proxy: ProxySpec | null): Record<string, unknown> {
  if (!proxy) return { proxy_soft: "no_proxy" };
  return {
    proxy_soft: "other",
    proxy_type: proxy.type,
    proxy_host: proxy.host,
    proxy_port: proxy.port,
    proxy_user: proxy.user,
    proxy_password: proxy.pass,
  };
}

const EMULATION_NUMBER_KEYS = [
  "screen_width",
  "screen_height",
  "geolocation.latitude",
  "geolocation.longitude",
  "geolocation.accuracy",
  "geolocation.altitude",
  "geolocation.altitudeAccuracy",
  "geolocation.heading",
  "geolocation.speed",
] as const;
const EMULATION_STRING_KEYS = ["timezone", "language", "language_primary", "accept_language", "geolocation.timestamp"] as const;

function coerceEmulation(input: unknown): Partial<RuyipageEmulationConfig> {
  const out: Record<string, unknown> = {};
  if (!isObject(input)) return out as Partial<RuyipageEmulationConfig>;
  for (const key of EMULATION_NUMBER_KEYS) {
    const value = input[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) out[key] = Number(value);
  }
  for (const key of EMULATION_STRING_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) out[key] = value.trim();
  }
  if (typeof input["geolocation.enabled"] === "boolean") out["geolocation.enabled"] = input["geolocation.enabled"];
  return out as Partial<RuyipageEmulationConfig>;
}

function sanitizeGeolocation(emulation: RuyipageEmulationConfig): RuyipageEmulationConfig {
  const next: RuyipageEmulationConfig = { ...emulation };
  if (next["geolocation.enabled"] !== true) {
    next["geolocation.enabled"] = false;
    delete next["geolocation.latitude"];
    delete next["geolocation.longitude"];
  } else if (
    typeof next["geolocation.latitude"] !== "number" ||
    typeof next["geolocation.longitude"] !== "number"
  ) {
    next["geolocation.enabled"] = false;
    delete next["geolocation.latitude"];
    delete next["geolocation.longitude"];
  }
  return next;
}

function fallbackMetaFromProfile(profile: Profile, dir: string): RuyipageSidecarMeta {
  const existing = readMeta(dir);
  if (existing) return existing;
  return {
    version: 1,
    lastProxyKey: proxyIdentityKey(profile.proxy),
    emulation: sanitizeGeolocation({
      screen_width: profile.screenWidth,
      screen_height: profile.screenHeight,
      timezone: profile.timezone || "UTC",
      ...(profile.locale ? { language: profile.locale, language_primary: profile.locale } : {}),
      "geolocation.enabled": false,
    }),
  };
}

function existingProfileCheck(store: ProfileStore): (id: string) => boolean {
  return (id) => !!store.getProfile(id) || store.isTrashed(id) || store.hasCaseVariant(id);
}

export function createRuyipageInterceptor(deps: RuyipageInterceptorDeps) {
  const creatingIds = new Set<string>();
  const mutatingIds = new Set<string>();
  const generateFpfile = deps.generateFpfile ?? generateRuyipageFpfileViaPython;
  const resolveBinary = deps.resolveBinary ?? (() => resolveRuyipageFirefoxBinary());
  const fpService = createRuyipageFpService({
    store: deps.store,
    launcher: deps.launcher,
    mutatingIds,
    generateFpfile,
    resolveBinary,
  });
  const resolveTarget =
    deps.resolveForwardTarget ?? ((req: Request) => resolveRuyipageForwardTarget(new URL(req.url).hostname));
  const ensureForward =
    deps.ensureForwarder
    ?? ((profileId, target, targetPort, opts) =>
      ruyipagePortForwards(deps.launcher).ensure(profileId, target, targetPort, opts));
  const dirOf = (id: string) => deps.launcher.userDataDir(id);

  async function handleCreate(req: Request, next: () => Promise<Response>): Promise<Response> {
    // Read a clone so the original request body stays untouched for next().
    const body = await req.clone().json().catch(() => null);
    if (!isObject(body) || body.firefox_runtime !== "ruyipage") return next();
    if (deps.localCreate === false) return next();

    let finalId: string;
    let empty = false;
    const exists = existingProfileCheck(deps.store);
    try {
      if (body.user_id !== undefined && body.user_id !== null && body.user_id !== "") {
        assertSafeProfileId(body.user_id);
        finalId = body.user_id;
        if (exists(finalId)) return fail(`profile already exists: ${finalId}`);
      } else {
        finalId = generateId(exists);
      }
      empty = !nonEmptyString(body.name);
    } catch (error) {
      return fail(errorMessage(error));
    }
    void empty;

    if (creatingIds.has(finalId)) return fail(`profile create already in progress: ${finalId}`);
    creatingIds.add(finalId);

    let dir: string | null = null;
    try {
      let profile = buildNewProfile(
        inputFromRuyipageCreateBody(body, finalId),
        exists,
        () => deterministicSeed(finalId),
      );
      profile.id = finalId;
      profile.name = (typeof body.name === "string" ? body.name : "").trim() || finalId;
      profile.engine = profile.engine ?? "firefox";

      const fpCfg = isObject(body.fingerprint_config) ? body.fingerprint_config : {};
      const emuIn = coerceEmulation(body.ruyipage_emulation);
      const timezoneInput = nonEmptyString(fpCfg.timezone) ?? nonEmptyString(emuIn.timezone);
      const localeInput = nonEmptyString(fpCfg.language) ?? nonEmptyString(fpCfg.locale) ?? nonEmptyString(emuIn.language);
      const coresInput = fpCfg.cores ?? emuIn["cores" as keyof typeof emuIn];
      const blockMediaInput = fpCfg.block_media ?? fpCfg.blockMedia;

      const hasExplicitGeo = !!(timezoneInput || localeInput);
      if (!hasExplicitGeo && profile.proxy) {
        await attachTimezones([profile], deps.geoipFetch, true).catch(() => undefined);
      }

      const edits = creationFingerprintEdits({
        timezone: timezoneInput,
        locale: localeInput,
        cores: coresInput,
        blockMedia: blockMediaInput,
      });
      if (edits.timezone !== undefined) {
        profile.timezone = parseStrictTimezone(edits.timezone);
        profile.timezoneManual = true;
      }
      if (edits.locale !== undefined) {
        const locale = normalizeProfileLocale(edits.locale);
        if (locale) {
          profile.locale = locale;
          profile.localeManual = true;
        }
      }
      if (edits.cores !== undefined) {
        const hardware = editedProfileHardware(profile, parseStrictCores(edits.cores));
        if (hardware) profile.hardware = hardware;
        else delete profile.hardware;
      }
      if (edits.blockMedia === true) profile.blockMedia = true;

      if (profile.timezone && profile.engine === "firefox") {
        try {
          syncFirefoxTimezone(profile);
        } catch {
          /* a profile built without a Firefox block keeps its stored timezone */
        }
      }
      profile = completeProfileFingerprint(profile);

      const profileDir = dirOf(finalId);
      if (existsSync(profileDir) && readdirSync(profileDir).length > 0) {
        throw new Error(`profile directory already exists: ${profileDir}`);
      }
      mkdirSync(profileDir, { recursive: true });
      dir = profileDir;

      let fpfileContent: string;
      let generatedEmulation: RuyipageEmulationConfig;
      const providedFpfile = typeof body.fpfile_content === "string" ? body.fpfile_content : "";
      if (providedFpfile.trim()) {
        fpfileContent = normalizeFpfile(providedFpfile);
        generatedEmulation = {
          screen_width: profile.screenWidth,
          screen_height: profile.screenHeight,
          timezone: profile.timezone || nonEmptyString(emuIn.timezone) || "UTC",
          ...(profile.locale ? { language: profile.locale } : {}),
          ...(nonEmptyString(emuIn.accept_language) ? { accept_language: nonEmptyString(emuIn.accept_language) } : {}),
          "geolocation.enabled": false,
        };
      } else {
        let major: number | null = null;
        try {
          major = resolveBinary().major;
        } catch {
          /* fpfile generation falls back to the pinned 161 kernel version */
        }
        const generated = await generateFpfile({
          proxy: profile.proxy,
          screen: `${profile.screenWidth}x${profile.screenHeight}`,
          firefoxMajor: major,
          profileId: finalId,
          timezone: profile.timezone || undefined,
          locale: profile.locale || undefined,
        });
        fpfileContent = normalizeFpfile(generated.fpfileContent);
        generatedEmulation = generated.emulation;
      }
      writeFileAtomic(join(profileDir, FPFILE), fpfileContent);

      const emulation = sanitizeGeolocation({
        ...generatedEmulation,
        ...emuIn,
        screen_width: profile.screenWidth,
        screen_height: profile.screenHeight,
        timezone: profile.timezone || emuIn.timezone || generatedEmulation.timezone || "UTC",
        ...(profile.locale
          ? { language: profile.locale, language_primary: profile.locale }
          : {}),
      });
      writeMetaAtomic(profileDir, {
        version: 1,
        lastProxyKey: proxyIdentityKey(profile.proxy),
        emulation,
      });
      syncRuyipageUserJs(profileDir, needsRuyiRelay(profile.proxy) ? null : profile.proxy);

      deps.store.upsertProfile(profile);
      return ok({ id: finalId, user_id: finalId, name: profile.name });
    } catch (error) {
      if (dir) rmSync(dir, { recursive: true, force: true });
      return fail(errorMessage(error));
    } finally {
      creatingIds.delete(finalId);
    }
  }

  async function handleUpdate(req: Request, next: () => Promise<Response>): Promise<Response> {
    // Inspect user_id before next() so updates serialize with fingerprint edits
    // and regeneration via the shared mutatingIds lock.
    const body = await req.clone().json().catch(() => null);
    const id = typeof body?.user_id === "string" ? body.user_id : "";
    if (id && mutatingIds.has(id)) {
      return fail(`profile mutation already in progress: ${id}`);
    }
    let lockId = "";
    if (id) {
      try {
        if (isRuyipageDir(dirOf(id))) lockId = id;
      } catch {
        // Leave invalid user_id handling to next()
      }
    }
    if (lockId) mutatingIds.add(lockId);
    try {
      const res = await next();
      if (!res.ok) return res;
      let payload: any;
      try {
        payload = await res.clone().json();
      } catch {
        return res;
      }
      if (!payload || payload.code !== 0) return res;
      if (!id || !isObject(body)) return res;

      try {
        const profile = deps.store.getProfile(id);
        const dir = dirOf(id);
        if (!profile || !isRuyipageDir(dir)) return res;

        let meta = fallbackMetaFromProfile(profile, dir);
        const proxyKey = proxyIdentityKey(profile.proxy);
        if (meta.lastProxyKey !== proxyKey) {
          meta = disableStaleGeolocation(dir, { ...meta, lastProxyKey: proxyKey });
        }

        const fpCfg = isObject(body.fingerprint_config) ? body.fingerprint_config : {};
        const emuIn = coerceEmulation(body.ruyipage_emulation);
        const timezone = nonEmptyString(fpCfg.timezone) ?? nonEmptyString(emuIn.timezone) ?? profile.timezone;
        const language = nonEmptyString(fpCfg.language) ?? nonEmptyString(fpCfg.locale) ?? nonEmptyString(emuIn.language) ?? profile.locale;
        meta.emulation = sanitizeGeolocation({
          ...meta.emulation,
          ...emuIn,
          screen_width: profile.screenWidth,
          screen_height: profile.screenHeight,
          ...(timezone ? { timezone } : {}),
          ...(language ? { language, language_primary: language } : {}),
        });
        writeMetaAtomic(dir, meta);
        syncRuyipageUserJs(dir, needsRuyiRelay(profile.proxy) ? null : profile.proxy);
      } catch (error) {
        console.warn(`[ruyipage-ext] update refresh failed for ${id}: ${errorMessage(error)}`);
      }
      return res;
    } finally {
      if (lockId) mutatingIds.delete(lockId);
    }
  }

  async function handleList(_req: Request, next: () => Promise<Response>): Promise<Response> {
    const res = await next();
    if (!res.ok) return res;
    let payload: any;
    try {
      payload = await res.clone().json();
    } catch {
      return res;
    }
    const list = payload?.data?.list;
    if (!Array.isArray(list)) return res;
    for (const item of list) {
      if (!isObject(item)) continue;
      const id = typeof item.user_id === "string" ? item.user_id : "";
      if (!id) continue;
      const profile = deps.store.getProfile(id);
      if (!profile) continue;
      item.user_proxy_config = adsPowerProxyConfig(profile.proxy);
      item.engine = profile.engine;
      const dir = dirOf(id);
      if (isRuyipageDir(dir)) {
        item.engine = "firefox";
        item.firefox_runtime = "ruyipage";
        item.fingerprint_config = { ...fallbackMetaFromProfile(profile, dir).emulation };
      }
    }
    return Response.json(payload, { status: res.status });
  }

  async function applyLanForwarding(
    req: Request,
    profileId: string,
    payload: Record<string, any>,
  ): Promise<Record<string, any> | Response> {
    const data = payload.data;
    if (!isObject(data)) return payload;
    const localPort = debugPortFromPayload(data);
    if (localPort === null) return payload;
    const target = resolveTarget(req);
    if (!target) return payload;

    const portRange = resolveBidiPortRange(deps.launcher, deps.bidiPortRange);
    const reservedPorts = bidiPortRegistryFor(deps.launcher, deps.store).portsExcept(profileId);
    const endpoint = await ensureForward(profileId, target, localPort, {
      portRange,
      reservedPorts,
    });
    if (!endpoint) {
      console.error(
        `[ruyipage-ext] failed to bind LAN BiDi forwarder on ${target.listenHost} for port ${localPort} (profile=${profileId})`,
      );
      return fail(`failed to bind LAN BiDi forwarder on ${target.listenHost} for port ${localPort}`);
    }

    const nextData: Record<string, any> = {
      ...data,
      public_debug_port: String(endpoint.port),
    };
    if (isObject(data.ws)) {
      const nextWs: Record<string, any> = { ...data.ws };
      if (typeof nextWs.puppeteer === "string") {
        nextWs.puppeteer = rewriteLoopbackWsUrl(nextWs.puppeteer, endpoint.publicHost, endpoint.port);
      }
      // ws.playwright points at the local PlaywrightServer random port, never the BiDi forwarder.
      delete nextWs.playwright;
      nextData.ws = nextWs;
    }
    if (typeof nextData.webSocketUrl === "string") {
      nextData.webSocketUrl = rewriteLoopbackWsUrl(
        nextData.webSocketUrl,
        endpoint.publicHost,
        endpoint.port,
      );
    }
    return { ...payload, data: nextData };
  }

  async function handleBrowserStart(
    req: Request,
    url: URL,
    next: () => Promise<Response>,
  ): Promise<Response> {
    const res = await next();
    if (!res.ok) return res;
    let payload: any;
    try {
      payload = await res.clone().json();
    } catch {
      return res;
    }
    if (!payload || payload.code !== 0 || !isObject(payload.data)) return res;
    const userId = url.searchParams.get("user_id") ?? "";
    if (!userId) return res;
    const profile = deps.store.getProfile(userId);
    if (!profile) return res;
    const dir = dirOf(userId);
    const ruyipage = isRuyipageDir(dir);
    const isFirefox = ruyipage || profile.engine === "firefox";
    if (!isFirefox) return res;

    let changed = false;
    if (ruyipage) {
      payload.data = {
        ...payload.data,
        firefox_runtime: "ruyipage",
        fingerprint_config: { ...fallbackMetaFromProfile(profile, dir).emulation },
      };
      changed = true;
    }
    const injected = injectFirefoxBidiFields(payload.data, {
      profileId: userId,
      profile,
      isRuyipage: ruyipage,
      store: deps.store,
      registry: bidiPortRegistryFor(deps.launcher, deps.store),
    });
    if (injected !== null) {
      payload.data = injected;
      changed = true;
    }
    if (isFirefox) {
      const forwarded = await applyLanForwarding(req, userId, payload);
      if (forwarded instanceof Response) return forwarded;
      if (forwarded !== payload) return Response.json(forwarded, { status: res.status });
    }
    return changed ? Response.json(payload, { status: res.status }) : res;
  }

  async function handleBrowserActive(
    req: Request,
    url: URL,
    next: () => Promise<Response>,
  ): Promise<Response> {
    const res = await next();
    if (!res.ok) return res;
    let payload: any;
    try {
      payload = await res.clone().json();
    } catch {
      return res;
    }
    if (!payload || payload.code !== 0 || !isObject(payload.data)) return res;
    const userId = url.searchParams.get("user_id") ?? "";
    if (!userId) return res;
    const profile = deps.store.getProfile(userId);
    if (!profile) return res;
    const dir = dirOf(userId);
    const ruyipage = isRuyipageDir(dir);
    const isFirefox = ruyipage || profile.engine === "firefox";
    if (!isFirefox) return res;

    let changed = false;
    const injected = injectFirefoxBidiFields(payload.data, {
      profileId: userId,
      profile,
      isRuyipage: ruyipage,
      store: deps.store,
      registry: bidiPortRegistryFor(deps.launcher, deps.store),
    });
    if (injected !== null) {
      payload.data = injected;
      changed = true;
    }
    if (isFirefox) {
      const forwarded = await applyLanForwarding(req, userId, payload);
      if (forwarded instanceof Response) return forwarded;
      if (forwarded !== payload) return Response.json(forwarded, { status: res.status });
    }
    return changed ? Response.json(payload, { status: res.status }) : res;
  }

  async function handleBrowserCookies(url: URL, next: () => Promise<Response>): Promise<Response> {
    const userId = url.searchParams.get("user_id") ?? "";
    if (!userId) return next();
    const dir = dirOf(userId);
    if (!isRuyipageDir(dir)) return next();

    if (!(await deps.launcher.certifiedActive(userId))) {
      return fail(`profile not safely running: ${userId}`);
    }
    const launch = deps.store.getLaunch(userId);
    if (!launch) return fail(`profile not running: ${userId}`);

    const urlsParam = url.searchParams.get("urls");
    const urls = urlsParam
      ? urlsParam.split(",").map((u) => u.trim()).filter(Boolean)
      : ["https://x.com", "https://twitter.com"];

    const ownerLeases = deps.ownerLeases ?? getOrCreateOwnerLeaseManager(deps.launcher, deps.store);
    const callOwner = deps.callOwner ?? callFirefoxOwner;
    let lease: Awaited<ReturnType<RuyipageOwnerLeaseManager["acquire"]>> = null;
    try {
      lease = await ownerLeases.acquire(userId);
      if (!lease) return fail(`Firefox owner is unavailable: ${userId}`);
      const cookies = await callOwner(lease.owner, "cookie-harvest", { urls });
      return ok({ cookies });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    } finally {
      await lease?.release().catch(() => {});
    }
  }

  async function handleBrowserStop(url: URL, next: () => Promise<Response>): Promise<Response> {
    const userId = url.searchParams.get("user_id") ?? "";
    if (userId && isRuyipageDir(dirOf(userId))) {
      const ownerLeases = deps.ownerLeases ?? getOrCreateOwnerLeaseManager(deps.launcher, deps.store);
      await ownerLeases.forceReleaseAll(userId).catch(() => {});
    }
    const res = await next();
    if (userId && res.ok) {
      let stopped = false;
      try {
        const payload = await res.clone().json();
        stopped = isObject(payload) && payload.code === 0;
      } catch {
        stopped = false;
      }
      if (stopped) {
        await ruyipagePortForwards(deps.launcher).close(userId).catch(() => {});
      } else if (typeof deps.launcher.active === "function") {
        const stillActive = await deps.launcher.active(userId).catch(() => true);
        if (!stillActive) {
          await ruyipagePortForwards(deps.launcher).close(userId).catch(() => {});
        }
      }
    }
    return res;
  }

  return async function interceptRuyipageRequest(
    req: Request,
    next: () => Promise<Response>,
  ): Promise<Response> {
    const url = new URL(req.url);
    if (deps.localCreate !== false) {
      if (req.method === "GET" && url.pathname === "/ruyipage-fp") {
        return new Response(renderRuyipageFpPage(), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/ruyipage/profiles") {
        try {
          return ok(await fpService.listProfiles(url.searchParams.get("all") === "1"));
        } catch (error) {
          return fail(errorMessage(error));
        }
      }
      if (req.method === "GET" && url.pathname === "/api/v1/ruyipage/fingerprint") {
        try {
          return ok(await fpService.getFingerprint(url.searchParams.get("user_id") ?? ""));
        } catch (error) {
          return fail(errorMessage(error));
        }
      }
      if (req.method === "POST" && url.pathname === "/api/v1/ruyipage/fingerprint/regenerate") {
        const csrfError = validateWriteCsrf(req);
        if (csrfError) return fail(csrfError.msg, csrfError.status);
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return fail("invalid JSON body");
        }
        try {
          return ok(await fpService.regenerateFingerprint(body));
        } catch (error) {
          return fail(errorMessage(error));
        }
      }
    }
    if (req.method === "POST" && url.pathname === "/api/v1/user/create") {
      return handleCreate(req, next);
    }
    if (req.method === "POST" && url.pathname === "/api/v1/user/update") {
      return handleUpdate(req, next);
    }
    if (req.method === "GET" && url.pathname === "/api/v1/user/list") {
      return handleList(req, next);
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/v1/browser/start") {
      return handleBrowserStart(req, url, next);
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/v1/browser/active") {
      return handleBrowserActive(req, url, next);
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/v1/browser/cookies") {
      return handleBrowserCookies(url, next);
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/v1/browser/stop") {
      return handleBrowserStop(url, next);
    }
    return next();
  };
}

export type { RuyipageInterceptorDeps as RuyipageInterceptor };
