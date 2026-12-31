/**
 * RuyiPage Firefox runner: binary discovery, fpfile generation for brand-new
 * profiles, user.js proxy prefs, and direct process control.
 *
 * Nothing in this file imports upstream launcher internals: only the exported
 * proxy relay contract is reused, so upstream stays untouched.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import net from "node:net";
import type { ProxySpec } from "../types.ts";
import type { RuyipageEmulationConfig } from "./meta-store.ts";
import { writeFileAtomic } from "./meta-store.ts";

export interface RuyipageBinary {
  path: string;
  major: number | null;
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform() === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function appIniCandidates(binaryPath: string): string[] {
  const dir = dirname(binaryPath);
  const candidates = [join(dir, "application.ini")];
  if (platform() === "darwin") {
    // Foo.app/Contents/MacOS/foo -> Foo.app/Contents/Resources/application.ini
    candidates.push(join(dir, "..", "Resources", "application.ini"));
  }
  candidates.push(join(dir, "..", "..", "Resources", "application.ini"));
  return candidates;
}

export function readFirefoxMajor(binaryPath: string): number | null {
  for (const ini of appIniCandidates(binaryPath)) {
    if (!existsSync(ini)) continue;
    try {
      const text = readFileSync(ini, "utf8");
      const match = text.match(/^\s*Version\s*=\s*([^\r\n]+)/m);
      if (!match) continue;
      const major = Number.parseInt(String(match[1]).trim().split(".")[0] ?? "", 10);
      if (Number.isFinite(major) && major > 0) return major;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

function settingsCandidates(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const out: string[] = [];
  if (platform() === "darwin") {
    out.push(join(home, "Library", "Application Support", "BrowserEnvService", "settings.json"));
    out.push(join(home, "Library", "Application Support", "FingerprintCrawler", "app_settings.json"));
  } else if (platform() === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    out.push(join(appData, "BrowserEnvService", "settings.json"));
    out.push(join(localAppData, "BrowserEnvService", "settings.json"));
    out.push(join(appData, "FingerprintCrawler", "app_settings.json"));
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
    out.push(join(xdg, "BrowserEnvService", "settings.json"));
    out.push(join(xdg, "FingerprintCrawler", "app_settings.json"));
  }
  return out;
}

function readBespFirefoxPath(env: NodeJS.ProcessEnv): string | null {
  for (const file of settingsCandidates(env)) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const key of ["firefox_browser_path", "firefoxBrowserPath", "firefox_path"]) {
        const value = parsed[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    } catch {
      /* ignore malformed old settings */
    }
  }
  return null;
}

export function resolveRuyipageFirefoxBinary(env: NodeJS.ProcessEnv = process.env): RuyipageBinary {
  const configured = (env.RUYIPAGE_FIREFOX_BINARY_PATH ?? "").trim();
  if (configured) {
    if (!isExecutableFile(configured)) {
      throw new Error(`RUYIPAGE_FIREFOX_BINARY_PATH is not an executable file: ${configured}`);
    }
    const resolved = realpathSync(configured);
    return { path: resolved, major: readFirefoxMajor(resolved) };
  }
  const legacy = readBespFirefoxPath(env);
  if (legacy && isExecutableFile(legacy)) {
    const resolved = realpathSync(legacy);
    return { path: resolved, major: readFirefoxMajor(resolved) };
  }
  throw new Error(
    "RuyiPage Firefox binary not found. Set RUYIPAGE_FIREFOX_BINARY_PATH to the Firefox 161 executable.",
  );
}

export function findPython(env: NodeJS.ProcessEnv): string | null {
  const explicit = (env.RUYIPAGE_PYTHON_PATH ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  const bundled = (env.ALIASMODE_BUNDLED_PYTHON_PATH ?? "").trim();
  if (bundled && existsSync(bundled)) return bundled;
  const venv = join(import.meta.dir, "..", "..", "crawler", ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  const winVenv = join(import.meta.dir, "..", "..", "crawler", ".venv", "Scripts", "python.exe");
  if (existsSync(winVenv)) return winVenv;
  for (const name of ["python3", "python"]) {
    return name;
  }
  return null;
}

const PYTHON_FP_SCRIPT = String.raw`
import dataclasses, json, os, random, re, sys, tempfile
from pathlib import Path

spec = json.loads(sys.stdin.read())

from ruyipage._fingerprint import builder as _builder

TIMEZONE_COUNTRY_FALLBACK = {
    "Asia/Shanghai": "CN",
    "Asia/Chongqing": "CN",
    "Asia/Harbin": "CN",
    "Asia/Urumqi": "CN",
    "Asia/Hong_Kong": "HK",
    "Asia/Macau": "MO",
    "Asia/Taipei": "TW",
    "Asia/Tokyo": "JP",
    "Asia/Seoul": "KR",
    "Asia/Singapore": "SG",
    "Europe/London": "GB",
    "Europe/Berlin": "DE",
    "Europe/Paris": "FR",
    "America/New_York": "US",
    "America/Chicago": "US",
    "America/Denver": "US",
    "America/Los_Angeles": "US",
}
LANG_COUNTRY_FALLBACK = {
    "zh": "CN",
    "ja": "JP",
    "ko": "KR",
    "de": "DE",
    "fr": "FR",
}

profile_id = str(spec.get("profileId") or "new-profile")
timezone = str(spec.get("timezone") or "UTC").strip() or "UTC"
locale = str(spec.get("locale") or "en-US").strip().replace("_", "-") or "en-US"
has_proxy = bool(spec.get("hasProxy"))

country = ""
if "-" in locale:
    for part in reversed(locale.split("-")[1:]):
        if len(part) == 2 and part.isalpha():
            country = part.upper()
            break
if not country:
    primary_subtag = locale.split("-")[0].lower()
    country = TIMEZONE_COUNTRY_FALLBACK.get(timezone) or LANG_COUNTRY_FALLBACK.get(primary_subtag, "")

firefox_major = spec.get("firefoxMajor")
if not firefox_major:
    firefox_major = 161

geo = _builder.GeoInfo(
    ip="0.0.0.0",
    country_code=country,
    country="",
    region="",
    city="",
    timezone=timezone,
    latitude=0.0,
    longitude=0.0,
    source="aliasmode-create",
)

raw_seed = spec.get("seed")
seed_str = str(raw_seed).strip() if raw_seed is not None and str(raw_seed).strip() else f"aliasmode-fp:{profile_id}"
rng = random.Random(seed_str)
canvas_mode = str(spec.get("canvasMode") or "pixel").strip().lower()
if canvas_mode not in ("pixel", "off"):
    canvas_mode = "pixel"
fp = _builder.pick_fingerprint(geo, firefox_version=int(firefox_major), rng=rng)
base_lang = locale.split("-")[0].lower()
if fp.language_primary.lower() != locale.lower():
    accept_language = f"{locale},{base_lang};q=0.9,en-US;q=0.8,en;q=0.7" if base_lang != "en" else (
        f"{locale},en;q=0.9" if "-" in locale else "en-US,en;q=0.9"
    )
    fp = dataclasses.replace(fp, language_primary=locale, accept_language=accept_language)

with tempfile.TemporaryDirectory(prefix="aliasmode-ruyipage-") as tmp:
    fpfile = Path(tmp) / "fpfile.txt"
    _builder.write_fpfile(
        str(fpfile),
        geo,
        fp,
        webrtc_ice_proxy_only=True if has_proxy else None,
        geolocation_enabled=False,
        geolocation_permission="prompt",
        canvas_mode=canvas_mode,
        extra={"touch.maxTouchPoints": "0"},
    )
    raw_content = fpfile.read_text(encoding="utf-8", errors="replace")

# 解析为字典后剔除离线占位 (0.0, 0.0) 地理坐标键，再统一按 LF 重新序列化
DROP_GEO_KEYS = {
    "geolocation.latitude",
    "geolocation.longitude",
    "geolocation.accuracy",
    "geolocation.altitude",
    "geolocation.altitudeAccuracy",
    "geolocation.heading",
    "geolocation.speed",
    "geolocation.timestamp",
}
CANVAS_NOISE_KEYS = {
    "canvas.seed",
    "canvas.strength",
    "canvas.preserveAlpha",
    "canvas.preserveWhitePoint",
    "canvas.pngMetadata",
}
entries = {}
for raw_line in raw_content.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
    line = raw_line.strip()
    if not line or line.startswith("#") or line.startswith("//"):
        continue
    key, sep, value = line.partition(":")
    if not sep:
        continue
    key = key.strip()
    if not key or key in DROP_GEO_KEYS:
        continue
    if canvas_mode == "off" and key in CANVAS_NOISE_KEYS:
        continue
    entries[key] = value.strip()
if canvas_mode == "off":
    entries["canvas.mode"] = "off"
content = "".join(f"{key}:{value}\n" for key, value in entries.items())

width, height = spec.get("screen") or [1920, 1080]
emulation = {
    "screen_width": int(width),
    "screen_height": int(height),
    "timezone": timezone,
    "language": locale,
    "language_primary": fp.language_primary,
    "accept_language": fp.accept_language,
    "geolocation.enabled": False,
}
print(json.dumps({"fpfileContent": content, "emulation": emulation}, ensure_ascii=False))
`;

function parseScreen(screen: string | undefined): [number, number] {
  const text = String(screen ?? "").trim().toLowerCase().replace(/_/g, "x");
  const match = text.match(/^(\d+)\s*x\s*(\d+)$/);
  if (!match) return [1920, 1080];
  const clamp = (n: number) => Math.min(7680, Math.max(320, n));
  return [clamp(Number(match[1])), clamp(Number(match[2]))];
}

export async function generateRuyipageFpfileViaPython(a: {
  proxy: ProxySpec | null;
  screen: string;
  firefoxMajor: number | null;
  profileId?: string;
  timezone?: string;
  locale?: string;
  seed?: string;
  canvasMode?: "pixel" | "off";
}): Promise<{ fpfileContent: string; emulation: RuyipageEmulationConfig }> {
  const python = findPython(process.env);
  if (!python) throw new Error("no python interpreter found for ruyipage fpfile generation (set RUYIPAGE_PYTHON_PATH)");
  const [width, height] = parseScreen(a.screen);
  const payload = {
    profileId: a.profileId ?? "",
    timezone: a.timezone || "UTC",
    locale: a.locale || "en-US",
    screen: [width, height],
    firefoxMajor: a.firefoxMajor,
    hasProxy: Boolean(a.proxy),
    ...(a.seed ? { seed: a.seed } : {}),
    ...(a.canvasMode ? { canvasMode: a.canvasMode } : {}),
  };
  // Isolated mode ignores PYTHONPATH/PYTHONHOME/user site-packages so the bundled
  // interpreter only sees its own stdlib and ruyipage; -X utf8 keeps JSON UTF-8 everywhere.
  const proc = Bun.spawn([python, "-I", "-B", "-X", "utf8", "-c", PYTHON_FP_SCRIPT], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  proc.stdin.write(JSON.stringify(payload));
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`ruyipage fpfile generation failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`);
  }
  let parsed: { fpfileContent?: unknown; emulation?: unknown };
  try {
    parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}");
  } catch {
    throw new Error(`ruyipage fpfile generation returned invalid JSON: ${stdout.slice(0, 200)}`);
  }
  if (typeof parsed.fpfileContent !== "string" || !parsed.fpfileContent) {
    throw new Error("ruyipage fpfile generation returned no fpfileContent");
  }
  const emulation = (parsed.emulation ?? {}) as RuyipageEmulationConfig;
  return { fpfileContent: parsed.fpfileContent, emulation };
}

const MANAGED_PREFS = [
  "network.proxy.type",
  "network.proxy.http",
  "network.proxy.http_port",
  "network.proxy.ssl",
  "network.proxy.ssl_port",
  "network.proxy.socks",
  "network.proxy.socks_port",
  "network.proxy.socks_remote_dns",
  "media.peerconnection.ice.proxy_only",
  "media.peerconnection.ice.default_address_only",
  "media.peerconnection.ice.no_host",
  "dom.file.createInChild",
  "permissions.default.geo",
  "permissions.default.image",
  "media.autoplay.default",
  "extensions.autoDisableScopes",
  "extensions.enabledScopes",
  "extensions.startupScanScopes",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface RuyipageUserJsOptions {
  blockMedia?: boolean;
}

/** Merge the proxy and runtime prefs we own into an existing user.js, keeping every other line intact. */
export function mergeUserJs(existing: string, effectiveProxy: ProxySpec | null, opts?: RuyipageUserJsOptions): string {
  const managed = new Set(MANAGED_PREFS);
  const kept: string[] = [];
  for (const line of String(existing ?? "").split(/\r?\n/)) {
    let isManaged = false;
    for (const key of managed) {
      if (new RegExp(`^\\s*user_pref\\s*\\(\\s*["']${escapeRegExp(key)}["']\\s*,`).test(line)) {
        isManaged = true;
        break;
      }
    }
    if (!isManaged) kept.push(line);
  }
  // Drop trailing blank lines so our block attaches cleanly.
  while (kept.length && kept[kept.length - 1]!.trim() === "") kept.pop();

  const added: string[] = [];
  const pref = (key: string, value: string) => added.push(`user_pref("${key}", ${value});`);
  if (!effectiveProxy) {
    pref("network.proxy.type", "0");
  } else {
    pref("network.proxy.type", "1");
    if (effectiveProxy.type === "socks5") {
      pref("network.proxy.socks", JSON.stringify(effectiveProxy.host));
      pref("network.proxy.socks_port", String(Number(effectiveProxy.port)));
      pref("network.proxy.socks_remote_dns", "true");
    } else {
      pref("network.proxy.http", JSON.stringify(effectiveProxy.host));
      pref("network.proxy.http_port", String(Number(effectiveProxy.port)));
      pref("network.proxy.ssl", JSON.stringify(effectiveProxy.host));
      pref("network.proxy.ssl_port", String(Number(effectiveProxy.port)));
    }
    pref("media.peerconnection.ice.proxy_only", "true");
    pref("media.peerconnection.ice.default_address_only", "true");
    pref("media.peerconnection.ice.no_host", "true");
  }
  pref("dom.file.createInChild", "true");
  // XHS 发布页上传图片后会请求定位；直接拒绝，避免弹出 Firefox 权限门牌。
  pref("permissions.default.geo", "2");
  // 节省代理流量：开关两边都显式写入，避免 Firefox 把旧值固化进 prefs.js 后无法恢复。
  const blockMedia = Boolean(opts?.blockMedia);
  pref("permissions.default.image", blockMedia ? "2" : "1");
  pref("media.autoplay.default", blockMedia ? "5" : "0");
  // 允许 Firefox 自动启用通过 <profile>/extensions/<id>.xpi 同步的已签名扩展（含存量迁移 profile 首次启动）。
  pref("extensions.autoDisableScopes", "0");
  pref("extensions.enabledScopes", "15");
  pref("extensions.startupScanScopes", "15");
  return `${[...kept, ...(kept.length ? [""] : []), ...added].join("\n")}\n`;
}

export function syncRuyipageUserJs(userDataDir: string, effectiveProxy: ProxySpec | null, opts?: RuyipageUserJsOptions): void {
  const path = join(userDataDir, "user.js");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileAtomic(path, mergeUserJs(existing, effectiveProxy, opts));
}

/** Strip CLI flags owned by RuyiPage or unsupported by Firefox 161 so both launch and in-flight coalescing agree. */
export function normalizeRuyipageExtraArgs(extraArgs: string[] = []): string[] {
  const extra: string[] = [];
  const rawExtra = extraArgs ?? [];
  for (let i = 0; i < rawExtra.length; i++) {
    const arg = rawExtra[i]!;
    const next = rawExtra[i + 1];
    if (arg.startsWith("--remote-debugging-port") || arg.startsWith("--remote-debugging-address")) {
      // Drop the value too when the flag used the space-separated form.
      if ((arg === "--remote-debugging-port" || arg === "--remote-debugging-address") && next && !next.startsWith("-")) i++;
      continue;
    }
    if (arg === "--width" || arg === "--height") {
      if (next && !next.startsWith("-")) i++;
      continue;
    }
    if (arg.startsWith("--width=") || arg.startsWith("--height=")) continue;
    extra.push(arg);
  }
  return extra;
}

export function buildRuyipageLaunchArgs(a: {
  userDataDir: string;
  fpfilePath: string;
  bidiPort: number;
  extraArgs: string[];
  headless?: boolean;
}): string[] {
  const extra = normalizeRuyipageExtraArgs(a.extraArgs);
  return [
    "-profile", a.userDataDir,
    `--fpfile=${a.fpfilePath}`,
    "-no-remote",
    "--new-instance",
    "-remote-allow-system-access",
    "--remote-debugging-port", String(a.bidiPort),
    ...(a.headless ? ["-headless"] : []),
    "-url", "about:blank",
    ...extra,
  ];
}

export function spawnRuyipageFirefox(a: { binary: string; args: string[]; stderrLogPath: string }): { pid: number } {
  mkdirSync(dirname(a.stderrLogPath), { recursive: true });
  const fd = openSync(a.stderrLogPath, "a");
  let child;
  try {
    child = spawn(a.binary, a.args, {
      detached: true,
      stdio: ["ignore", "ignore", fd],
      env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
    });
  } finally {
    // The child inherited the descriptor; closing our copy avoids holding the file open.
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
  if (!child.pid) throw new Error(`failed to spawn ruyipage Firefox: ${a.binary}`);
  child.unref();
  return { pid: child.pid };
}

export function canConnectTcp(port: number, host = "127.0.0.1", timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function readProcessCommandLine(pid: number): Promise<string> {
  if (platform() === "win32") {
    try {
      const proc = Bun.spawn(
        ["powershell", "-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
      );
      return (await new Response(proc.stdout).text()).trim();
    } catch {
      return "";
    }
  }
  try {
    const proc = Bun.spawn(["ps", "-p", String(pid), "-o", "command="], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    return (await new Response(proc.stdout).text()).trim();
  } catch {
    return "";
  }
}

export async function waitForRuyipageBidiReady(pid: number, port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidExists(pid)) throw new Error(`ruyipage Firefox (pid ${pid}) exited before BiDi port ${port} was ready`);
    if (await canConnectTcp(port, "127.0.0.1", 400)) return;
    if (Date.now() >= deadline) {
      throw new Error(`ruyipage BiDi port ${port} did not become ready within ${timeoutMs}ms`);
    }
    await sleep(150);
  }
}

function normalizePathForMatch(value: string, caseInsensitive: boolean): string {
  const normalized = value.replace(/\\/g, "/");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

export function commandLineMatchesProfile(
  cmdline: string,
  userDataDir: string,
  caseInsensitive = platform() === "win32",
): boolean {
  if (!cmdline || !userDataDir) return false;
  const command = normalizePathForMatch(cmdline, caseInsensitive);
  const dir = normalizePathForMatch(userDataDir, caseInsensitive).replace(/\/+$/, "");
  return !!dir && command.includes(dir);
}

export type RuyipageProcessProbe = "alive" | "dead" | "unknown";

interface RuyipageProbeDeps {
  pidExists?: (pid: number) => boolean;
  readCommandLine?: (pid: number) => Promise<string>;
  canConnect?: (port: number) => Promise<boolean>;
}

export async function probeRuyipageProcess(
  pid: number,
  userDataDir: string,
  port: number,
  deps: RuyipageProbeDeps = {},
): Promise<RuyipageProcessProbe> {
  if (!(deps.pidExists ?? pidExists)(pid)) return "dead";
  const cmdline = await (deps.readCommandLine ?? readProcessCommandLine)(pid);
  if (cmdline) {
    return commandLineMatchesProfile(cmdline, userDataDir) ? "alive" : "dead";
  }
  // PowerShell/ps can fail or be unavailable. If the BiDi endpoint answers, the
  // process is definitely ours; otherwise report "unknown" rather than treating
  // a probe failure as a dead browser (which would erase the launch handle).
  const connected = await (deps.canConnect ?? ((p) => canConnectTcp(p, "127.0.0.1", 500)))(port);
  return connected ? "alive" : "unknown";
}

export async function isRuyipageProcessAlive(pid: number, userDataDir: string, port: number): Promise<boolean> {
  return (await probeRuyipageProcess(pid, userDataDir, port)) !== "dead";
}

export async function stopRuyipageProcess(pid: number, userDataDir: string, timeoutMs = 5000): Promise<boolean> {
  if (!pidExists(pid)) return true;
  const cmdline = await readProcessCommandLine(pid);
  if (cmdline && !commandLineMatchesProfile(cmdline, userDataDir)) return false;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return !pidExists(pid);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidExists(pid)) return true;
    await sleep(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    if (!pidExists(pid)) return true;
    await sleep(50);
  }
  return !pidExists(pid);
}
