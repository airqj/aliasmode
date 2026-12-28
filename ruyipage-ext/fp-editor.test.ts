import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExport } from "../parse.ts";
import { ProfileStore } from "../store.ts";
import type { Launcher } from "../launcher.ts";
import type { Profile } from "../types.ts";
import {
  CANVAS_NOISE_KEYS,
  FPFILE,
  META,
  createRuyipageInterceptor,
  parseFpfile,
  patchFpfileEntries,
  readMeta,
  serializeFpfile,
  writeMetaAtomic,
} from "./index.ts";

const cleanup: Array<() => void> = [];
let root = "";
let store: ProfileStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aliasmode-fp-viewer-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  store = new ProfileStore(":memory:");
  cleanup.push(() => store.close());
});

afterEach(() => {
  while (cleanup.length > 0) {
    cleanup.pop()!();
  }
});

function makeProfile(
  id: string,
  opts: {
    engine?: "firefox" | "chromium";
    name?: string;
    group?: string;
    timezone?: string;
    locale?: string;
    screenWidth?: number;
    screenHeight?: number;
    proxy?: Profile["proxy"];
    password?: string;
    emailPassword?: string;
    twofa?: string;
  } = {},
): Profile {
  const base = parseExport(`id=${id}\nname=${opts.name ?? id}\n******************`).profiles[0]!;
  const engine = opts.engine ?? "firefox";
  const profile: Profile = {
    ...base,
    id,
    name: opts.name ?? id,
    group: opts.group ?? "test-group",
    engine,
    timezone: opts.timezone ?? "Asia/Shanghai",
    ...(opts.locale !== undefined ? { locale: opts.locale } : { locale: "zh-CN" }),
    screenWidth: opts.screenWidth ?? 1920,
    screenHeight: opts.screenHeight ?? 1080,
    proxy: opts.proxy ?? null,
    password: opts.password ?? "acct-secret-pw",
    emailPassword: opts.emailPassword ?? "email-secret-pw",
    twofa: opts.twofa ?? "TOTPSECRET12345",
    ...(engine === "firefox"
      ? {
          firefox: {
            version: 1,
            runtimeVersion: "156.0.1-beta.36",
            config: {
              "navigator.userAgent": "Mozilla/5.0 Firefox/161.0",
              "screen.width": opts.screenWidth ?? 1920,
              "screen.height": opts.screenHeight ?? 1080,
              "window.outerWidth": 1600,
              "window.outerHeight": 900,
              "window.innerWidth": 1584,
              "window.innerHeight": 820,
              timezone: opts.timezone ?? "Asia/Shanghai",
            },
          },
        }
      : {}),
  };
  store.upsertProfile(profile);
  return profile;
}

function makeSampleFpfile(): string {
  const fixturePath = join(import.meta.dir, "testdata", "fpfile-majun003-mangled.bin");
  const fixture = readFileSync(fixturePath, "utf8");
  return (
    "# note: keep this comment with colon\n" +
    "// slash comment: also keep\n" +
    fixture.replace(/\r\n?/g, "\n") +
    "timezone:Europe/London\n" +
    "future.kernel.flag:experimental-v2\n"
  );
}

function makeRuyiDir(id: string, fpfileContent: string, profile?: Profile): string {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FPFILE), fpfileContent, "utf8");
  if (profile) {
    writeMetaAtomic(dir, {
      version: 1,
      lastProxyKey: profile.proxy ? `${profile.proxy.type}://${profile.proxy.host}:${profile.proxy.port}` : "",
      emulation: {
        screen_width: profile.screenWidth,
        screen_height: profile.screenHeight,
        timezone: profile.timezone || "UTC",
        ...(profile.locale ? { language: profile.locale, language_primary: profile.locale } : {}),
        "geolocation.enabled": false,
      },
    });
  }
  return dir;
}

function makeMockLauncher(opts: {
  activeIds?: Set<string>;
  blockedIds?: Set<string>;
  certifiedCalls?: string[];
} = {}): Launcher {
  const activeIds = opts.activeIds ?? new Set<string>();
  const blockedIds = opts.blockedIds ?? new Set<string>();
  return {
    dataRoot: root,
    userDataDir: (id: string) => join(root, id),
    certifiedActive: async (id: string) => {
      opts.certifiedCalls?.push(id);
      return activeIds.has(id);
    },
    active: async (id: string) => activeIds.has(id),
    profileDeletionBlocked: (id: string) => blockedIds.has(id),
  } as unknown as Launcher;
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const passNext = async () => Response.json({ code: 0, msg: "success", data: {} });

describe("RuyiPage read-only fingerprint viewer & regenerate API", () => {
  test("1. meta-store lossless patch preserves 50+ webgl keys, comments, unknown keys, collapses duplicate target key, and emits LF-only", () => {
    const parsed = parseFpfile(makeSampleFpfile());
    const patched = patchFpfileEntries(parsed, { timezone: "Asia/Tokyo" });
    const saved = serializeFpfile(patched);

    expect(saved).not.toContain("\r");
    expect(saved.endsWith("\n")).toBe(true);
    expect(saved).toContain("# note: keep this comment with colon\n");
    expect(saved).toContain("// slash comment: also keep\n");
    expect(saved).toContain("future.kernel.flag:experimental-v2\n");

    const reparsed = parseFpfile(saved);
    const tzLines = reparsed.filter((e) => "key" in e && e.key === "timezone");
    expect(tzLines).toHaveLength(1);
    expect(tzLines[0]).toEqual({ key: "timezone", value: "Asia/Tokyo" });

    const webglKeys = reparsed.filter((e) => "key" in e && e.key.startsWith("webgl."));
    expect(webglKeys.length).toBeGreaterThanOrEqual(50);
  });

  test("2. POST /api/v1/ruyipage/fingerprint is removed (read-only fpfile policy) and delegates to next()", async () => {
    const id = "fp-ro";
    const profile = makeProfile(id);
    const origContent = "timezone:Asia/Shanghai\nlanguage:zh-CN,zh,en\ncanvas.mode:pixel\n";
    const dir = makeRuyiDir(id, origContent, profile);
    let nextCalled = false;

    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher(),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
    });

    const res = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint", {
        user_id: id,
        mode: "raw",
        raw_fpfile: "timezone:UTC\n",
      }),
      async () => {
        nextCalled = true;
        return new Response("not found", { status: 404 });
      },
    );
    expect(nextCalled).toBe(true);
    expect(res.status).toBe(404);
    expect(readFileSync(join(dir, FPFILE), "utf8")).toBe(origContent);
  });

  test("3. regenerate with canvas_mode=off removes all 5 canvas noise keys", async () => {
    const id = "fp-canvas-off";
    const profile = makeProfile(id);
    makeRuyiDir(id, "timezone:Asia/Shanghai\nlanguage:zh-CN,zh,en\ncanvas.mode:pixel\n", profile);

    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher(),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
      generateFpfile: async (input) => ({
        fpfileContent: [
          `timezone:${input.timezone ?? "UTC"}`,
          `language:${input.locale ?? "zh-CN"},zh,en`,
          "canvas.mode:pixel",
          "canvas.seed:123456",
          "canvas.strength:low",
          "canvas.preserveAlpha:true",
          "canvas.preserveWhitePoint:true",
          "canvas.pngMetadata:false",
        ].join("\n") + "\n",
        emulation: {
          screen_width: 1920,
          screen_height: 1080,
          timezone: input.timezone ?? "UTC",
          language: input.locale ?? "zh-CN",
          language_primary: input.locale ?? "zh-CN",
          "geolocation.enabled": false,
        },
      }),
    });

    const res = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", {
        user_id: id,
        canvas_mode: "off",
      }),
      passNext,
    );
    const json = (await res.json()) as any;
    expect(json.code).toBe(0);
    expect(json.data.fp_map["canvas.mode"]).toBe("off");
    for (const k of CANVAS_NOISE_KEYS) {
      expect(json.data.fp_map[k]).toBeUndefined();
    }
    expect(json.data.warnings.length).toBeGreaterThan(0);
  });

  test("4. regenerate syncs SQLite + profile.firefox.config, and rename via user/update does not revert meta", async () => {
    const id = "fp4";
    const profile = makeProfile(id, {
      name: "before-rename",
      screenWidth: 1920,
      screenHeight: 1080,
      timezone: "UTC",
      locale: "en-US",
    });
    const dir = makeRuyiDir(id, "timezone:UTC\nlanguage:en-US,en\ncanvas.mode:pixel\n", profile);
    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher(),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
      generateFpfile: async (input) => ({
        fpfileContent: `timezone:${input.timezone}\nlanguage:${input.locale},en\ncanvas.mode:pixel\n`,
        emulation: {
          screen_width: 1440,
          screen_height: 900,
          timezone: input.timezone ?? "UTC",
          language: input.locale ?? "en-US",
          language_primary: input.locale ?? "en-US",
          "geolocation.enabled": false,
        },
      }),
    });

    const regenRes = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", {
        user_id: id,
        screen_width: 1440,
        screen_height: 900,
        timezone: "Asia/Tokyo",
        language: "ja-JP",
      }),
      passNext,
    );
    expect(((await regenRes.json()) as any).code).toBe(0);

    const updated = store.getProfile(id)!;
    expect(updated.screenWidth).toBe(1440);
    expect(updated.screenHeight).toBe(900);
    expect(updated.timezone).toBe("Asia/Tokyo");
    expect(updated.timezoneManual).toBe(true);
    expect(updated.locale).toBe("ja-JP");
    expect(updated.localeManual).toBe(true);
    expect(updated.firefox?.config["screen.width"]).toBe(1440);
    expect(updated.firefox?.config["screen.height"]).toBe(900);
    expect(updated.firefox?.config.timezone).toBe("Asia/Tokyo");

    // Rename only via /api/v1/user/update
    const renameRes = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/user/update", {
        user_id: id,
        name: "after-rename",
      }),
      async () => {
        const p = store.getProfile(id)!;
        store.upsertProfile({ ...p, name: "after-rename" });
        return Response.json({ code: 0, msg: "success", data: {} });
      },
    );
    expect(((await renameRes.json()) as any).code).toBe(0);

    const meta = readMeta(dir)!;
    expect(meta.emulation.screen_width).toBe(1440);
    expect(meta.emulation.screen_height).toBe(900);
    expect(meta.emulation.timezone).toBe("Asia/Tokyo");
    expect(meta.emulation.language).toBe("ja-JP");
  });

  test("5. regenerate uses distinct seeds, honors keep_geo_locale, and reloads live profile after await", async () => {
    const id = "fp5";
    const profile = makeProfile(id, {
      name: "original-name",
      timezone: "Asia/Shanghai",
      locale: "zh-CN",
      screenWidth: 1536,
      screenHeight: 864,
    });
    makeRuyiDir(id, "timezone:Asia/Shanghai\nlanguage:zh-CN,zh,en\ncanvas.mode:pixel\ncanvas.seed:1\n", profile);

    const seenSeeds: string[] = [];
    let callCount = 0;
    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher(),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
      generateFpfile: async (input) => {
        callCount++;
        const seed = input.seed ?? "";
        seenSeeds.push(seed);
        if (callCount === 2) {
          const latest = store.getProfile(id)!;
          store.upsertProfile({
            ...latest,
            name: "concurrently-renamed",
            proxy: { type: "http", host: "10.0.0.9", port: "8080", user: "u", pass: "p" },
          });
        }
        return {
          fpfileContent: `timezone:${input.timezone ?? "UTC"}\nlanguage:${input.locale ?? "en-US"},en\ncanvas.mode:pixel\ncanvas.seed:${callCount * 100}\n`,
          emulation: {
            screen_width: 1536,
            screen_height: 864,
            timezone: input.timezone ?? "UTC",
            language: input.locale ?? "en-US",
            language_primary: input.locale ?? "en-US",
            "geolocation.enabled": false,
          },
        };
      },
    });

    const r1 = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", {
        user_id: id,
        keep_geo_locale: true,
      }),
      passNext,
    );
    const j1 = (await r1.json()) as any;
    expect(j1.code).toBe(0);
    expect(j1.data.emulation.timezone).toBe("Asia/Shanghai");
    expect(j1.data.emulation.language).toBe("zh-CN");
    expect(j1.data.emulation.screen_width).toBe(1536);

    const r2 = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", {
        user_id: id,
        keep_geo_locale: true,
      }),
      passNext,
    );
    const j2 = (await r2.json()) as any;
    expect(j2.code).toBe(0);
    expect(seenSeeds.length).toBe(2);
    expect(seenSeeds[0]).not.toBe(seenSeeds[1]);
    expect(j1.data.fp_map["canvas.seed"]).not.toBe(j2.data.fp_map["canvas.seed"]);

    const after = store.getProfile(id)!;
    expect(after.name).toBe("concurrently-renamed");
    expect(after.proxy?.host).toBe("10.0.0.9");
  });

  test("6. non-RuyiPage profiles are rejected without creating fpfile.txt", async () => {
    const ffId = "native-ff";
    const crId = "native-cr";
    makeProfile(ffId, { engine: "firefox" });
    makeProfile(crId, { engine: "chromium" });

    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher(),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
    });

    for (const id of [ffId, crId]) {
      const getRes = await interceptor(
        new Request(`http://127.0.0.1:50400/api/v1/ruyipage/fingerprint?user_id=${id}`),
        passNext,
      );
      expect(((await getRes.json()) as any).code).toBe(-1);

      const regenRes = await interceptor(
        postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", { user_id: id }),
        passNext,
      );
      expect(((await regenRes.json()) as any).code).toBe(-1);

      expect(existsSync(join(root, id, FPFILE))).toBe(false);
    }
  });

  test("7. running profile returns restart_required=true and shared mutatingIds blocks concurrent user/update", async () => {
    const id = "fp7";
    const profile = makeProfile(id);
    makeRuyiDir(id, "timezone:Asia/Shanghai\nlanguage:zh-CN,zh,en\ncanvas.mode:pixel\n", profile);

    let releaseGen!: () => void;
    const genGate = new Promise<void>((resolve) => {
      releaseGen = resolve;
    });
    let genStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      genStarted = resolve;
    });

    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher({ activeIds: new Set([id]) }),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
      generateFpfile: async (input) => {
        genStarted();
        await genGate;
        return {
          fpfileContent: `timezone:${input.timezone ?? "UTC"}\nlanguage:${input.locale ?? "zh-CN"},zh,en\ncanvas.mode:pixel\n`,
          emulation: {
            screen_width: 1920,
            screen_height: 1080,
            timezone: input.timezone ?? "UTC",
            language: input.locale ?? "zh-CN",
            language_primary: input.locale ?? "zh-CN",
            "geolocation.enabled": false,
          },
        };
      },
    });

    const regenPromise = interceptor(
      postJson("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", { user_id: id }),
      passNext,
    );
    await startedPromise;

    const concurrentUpdate = await interceptor(
      postJson("http://127.0.0.1:50400/api/v1/user/update", { user_id: id, name: "blocked" }),
      passNext,
    );
    const updateJson = (await concurrentUpdate.json()) as any;
    expect(updateJson.code).toBe(-1);
    expect(updateJson.msg).toContain("mutation already in progress");

    releaseGen();
    const regenRes = await regenPromise;
    const regenJson = (await regenRes.json()) as any;
    expect(regenJson.code).toBe(0);
    expect(regenJson.data.running).toBe(true);
    expect(regenJson.data.restart_required).toBe(true);
  });

  test("8. GET /ruyipage-fp returns read-only HTML, responses redact secrets, and regenerate enforces CSRF checks", async () => {
    const id = "fp8";
    const profile = makeProfile(id, {
      proxy: { type: "socks5", host: "1.2.3.4", port: "1080", user: "proxy-secret-user", pass: "proxy-secret-pass" },
      password: "super-secret-password",
      emailPassword: "super-secret-email-password",
      twofa: "super-secret-2fa",
    });
    makeRuyiDir(id, "timezone:Asia/Shanghai\nlanguage:zh-CN,zh,en\ncanvas.mode:pixel\n", profile);

    const certifiedCalls: string[] = [];
    const interceptor = createRuyipageInterceptor({
      store,
      launcher: makeMockLauncher({ certifiedCalls }),
      resolveBinary: () => ({ path: "/bin/firefox", major: 161 }),
    });

    // Standalone read-only HTML page
    const pageRes = await interceptor(new Request("http://127.0.0.1:50400/ruyipage-fp"), passNext);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    const html = await pageRes.text();
    expect(html).toContain("RuyiPage");
    expect(html).toContain("只读");
    expect(html).toContain("readonly");
    expect(html).not.toContain("saveBtn");

    // List short-circuits certifiedActive when there is no launch record, and redacts secrets
    const listRes = await interceptor(new Request("http://127.0.0.1:50400/api/v1/ruyipage/profiles"), passNext);
    const listText = await listRes.text();
    expect(certifiedCalls).toHaveLength(0);
    expect(listText).toContain("socks5://1.2.3.4:1080");
    expect(listText).not.toContain("proxy-secret-user");
    expect(listText).not.toContain("proxy-secret-pass");
    expect(listText).not.toContain("super-secret-password");
    expect(listText).not.toContain("super-secret-email-password");
    expect(listText).not.toContain("super-secret-2fa");

    // Detail redacts secrets too
    const detailRes = await interceptor(
      new Request(`http://127.0.0.1:50400/api/v1/ruyipage/fingerprint?user_id=${id}`),
      passNext,
    );
    const detailText = await detailRes.text();
    expect(detailText).toContain("socks5://1.2.3.4:1080");
    expect(detailText).not.toContain("proxy-secret-user");
    expect(detailText).not.toContain("proxy-secret-pass");
    expect(detailText).not.toContain("super-secret-password");
    expect(detailText).not.toContain("super-secret-email-password");
    expect(detailText).not.toContain("super-secret-2fa");

    // Reject non-JSON Content-Type (simple-request CSRF)
    const badTypeRes = await interceptor(
      new Request("http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ user_id: id }),
      }),
      passNext,
    );
    expect(badTypeRes.status).toBe(415);
    expect(((await badTypeRes.json()) as any).code).toBe(-1);

    // Reject untrusted cross-site Origin
    const badOriginRes = await interceptor(
      postJson(
        "http://127.0.0.1:50400/api/v1/ruyipage/fingerprint/regenerate",
        { user_id: id },
        { Origin: "https://evil.example" },
      ),
      passNext,
    );
    expect(badOriginRes.status).toBe(403);
    expect(((await badOriginRes.json()) as any).code).toBe(-1);

    // Confirm meta file was not touched by rejected CSRF requests
    expect(readMeta(join(root, id))?.emulation.timezone).toBe("Asia/Shanghai");
    expect(existsSync(join(root, id, META))).toBe(true);
  });
});
