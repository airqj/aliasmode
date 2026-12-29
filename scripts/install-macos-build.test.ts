import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("the local build installer installs what desktop:build:macos writes, and downloads nothing", () => {
  const installer = read("scripts/install-macos-build.sh");
  const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;

  expect(scripts["desktop:build:macos"]).toContain("tauri build");
  // Tauri's bundle directory for --bundles app; the installer must never look anywhere else by default.
  expect(installer).toContain('source_app="$root/src-tauri/target/release/bundle/macos/AliasMode.app"');
  // A build is installed as-is: no release download, and no version to look up.
  expect(installer).not.toContain("curl");
  expect(installer).not.toContain("ALIASMODE_RELEASE_BASE");
  // The source bundle is verified before it replaces a working install.
  expect(installer).toContain('codesign --verify --deep --strict "$source_app"');
  expect(installer).toContain('echo "AliasMode install failed: $1" >&2');
});

test.skipIf(process.platform !== "darwin")("it refuses a missing build before touching the installed app", () => {
  const result = spawnSync("bash", [join(import.meta.dir, "install-macos-build.sh"), "--app", "/nonexistent/AliasMode.app"], { encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("no built app at /nonexistent/AliasMode.app");
  expect(result.stderr).toContain("bun run desktop:build:macos");
});

test("the local rebuild script builds only the .app and delegates the replacement", () => {
  const builder = read("scripts/build-and-install-macos.sh");
  const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;

  expect(scripts["desktop:rebuild:macos"]).toContain("scripts/build-and-install-macos.sh");
  expect(builder).toContain("bun install --frozen-lockfile");
  expect(builder).toContain("bun run desktop:prepare:macos");
  expect(builder).toContain("bun x tauri build --bundles app");
  // The .app is enough for local replacement; skip the DMG step that can stall locally.
  expect(builder).not.toContain("app,dmg");
  expect(builder).toContain('built_app="$root/src-tauri/target/release/bundle/macos/AliasMode.app"');
  expect(builder).toContain('exec bash "$root/scripts/install-macos-build.sh" --app "$built_app"');
});

test("the local rebuild script exposes help without starting a build", () => {
  const result = spawnSync("bash", [join(import.meta.dir, "build-and-install-macos.sh"), "--help"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("--skip-deps");
  expect(result.stdout).toContain("--no-install");
});
