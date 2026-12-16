import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_PYTHON_SPECS,
  prepareBundledPython,
  bundledPythonTarget,
} from "./prepare-python-runtime.ts";

test("bundled Python targets match the desktop platforms that stage installers", () => {
  expect(bundledPythonTarget("darwin", "arm64")).toBe("aarch64-apple-darwin");
  expect(bundledPythonTarget("darwin", "x64")).toBe("x86_64-apple-darwin");
  expect(bundledPythonTarget("win32", "x64")).toBe("x86_64-pc-windows-msvc");
  expect(bundledPythonTarget("linux", "x64")).toBe("x86_64-unknown-linux-gnu");
  expect(() => bundledPythonTarget("linux", "arm64")).toThrow("no bundled Python build");
});

test("bundled Python specs pin the standalone CPython archives", () => {
  for (const spec of Object.values(BUNDLED_PYTHON_SPECS)) {
    expect(spec.url).toContain("python-build-standalone/releases/download/20241219/");
    expect(spec.url).toContain("cpython-3.12.8%2B20241219-");
    expect(spec.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(spec.executable).toBe(spec.target === "x86_64-pc-windows-msvc" ? "python.exe" : "bin/python3.12");
  }
});

test("bundled Python preparation rejects a mismatched archive and cleans staging", async () => {
  const root = mkdtempSync(join(tmpdir(), "aliasmode-python-test-"));
  const runtimeRoot = join(root, "resources", "python");
  const staging = join(root, "staging");
  mkdirSync(runtimeRoot, { recursive: true });
  writeFileSync(join(runtimeRoot, "stale"), "remove");
  try {
    await expect(prepareBundledPython({
      target: "aarch64-apple-darwin",
      runtimeRoot,
      staging,
      download: async () => new Uint8Array([1, 2, 3]),
    })).rejects.toThrow("SHA-256 mismatch");
    expect(existsSync(join(staging, "python-runtime"))).toBe(false);
    expect(existsSync(runtimeRoot)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
