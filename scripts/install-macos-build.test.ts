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
