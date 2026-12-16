import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPython } from "./process-runner.ts";

test("findPython prefers an explicit interpreter, then the bundled runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "aliasmode-find-python-"));
  const explicit = join(root, "explicit-python");
  const bundled = join(root, "bundled-python");
  writeFileSync(explicit, "");
  writeFileSync(bundled, "");
  try {
    expect(findPython({
      RUYIPAGE_PYTHON_PATH: explicit,
      ALIASMODE_BUNDLED_PYTHON_PATH: bundled,
    })).toBe(explicit);
    expect(findPython({
      RUYIPAGE_PYTHON_PATH: join(root, "missing"),
      ALIASMODE_BUNDLED_PYTHON_PATH: bundled,
    })).toBe(bundled);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
