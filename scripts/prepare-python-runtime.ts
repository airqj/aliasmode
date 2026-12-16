/**
 * Stages the relocatable CPython + ruyipage runtime that desktop installers carry under
 * resources/python. The app then generates ruyipage fpfile profiles without relying on a
 * Python installation or a network download on the user's machine.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const BUNDLED_PYTHON_VERSION = "3.12.8";
export const BUNDLED_PYTHON_BUILD = "20241219";
export const BUNDLED_RUYIPAGE_VERSION = "1.2.83";

export type BundledPythonTarget =
  | "aarch64-apple-darwin"
  | "x86_64-apple-darwin"
  | "x86_64-pc-windows-msvc"
  | "x86_64-unknown-linux-gnu";

export interface BundledPythonSpec {
  target: BundledPythonTarget;
  url: string;
  sha256: string;
  /** The interpreter path inside the archive's python/ directory. */
  executable: string;
}

const RELEASE_ROOT = `https://github.com/astral-sh/python-build-standalone/releases/download/${BUNDLED_PYTHON_BUILD}`;

function archiveUrl(target: BundledPythonTarget): string {
  return `${RELEASE_ROOT}/cpython-${BUNDLED_PYTHON_VERSION}%2B${BUNDLED_PYTHON_BUILD}-${target}-install_only.tar.gz`;
}

export const BUNDLED_PYTHON_SPECS: Record<BundledPythonTarget, BundledPythonSpec> = {
  "aarch64-apple-darwin": {
    target: "aarch64-apple-darwin",
    url: archiveUrl("aarch64-apple-darwin"),
    sha256: "f6a470078ddebdecfc94c8de65d4cab8ac06ef0d78e5388d3499463c0dccca93",
    executable: "bin/python3.12",
  },
  "x86_64-apple-darwin": {
    target: "x86_64-apple-darwin",
    url: archiveUrl("x86_64-apple-darwin"),
    sha256: "ab7a99c78c8afaf74e4ee2d2c696bb47b08ac76836608279729665a9162feb46",
    executable: "bin/python3.12",
  },
  "x86_64-pc-windows-msvc": {
    target: "x86_64-pc-windows-msvc",
    url: archiveUrl("x86_64-pc-windows-msvc"),
    sha256: "de7e417d1abc46f187790a06a1a691532793f509e0b7f8be79cec25c5fb5f108",
    executable: "python.exe",
  },
  "x86_64-unknown-linux-gnu": {
    target: "x86_64-unknown-linux-gnu",
    url: archiveUrl("x86_64-unknown-linux-gnu"),
    sha256: "e172c063cdad4ab016f78834b1ef9fedfac80aae08918188fe6ebb3b325ce347",
    executable: "bin/python3.12",
  },
};

/** The bundled Python build matching the host that stages the desktop bundle. */
export function bundledPythonTarget(platform: NodeJS.Platform, arch: string): BundledPythonTarget {
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  throw new Error(`no bundled Python build for ${platform} ${arch}`);
}

export interface PrepareBundledPythonOptions {
  target: BundledPythonTarget;
  /** Destination that becomes resources/python (contains bin/, lib/ or python.exe). */
  runtimeRoot: string;
  /** Parent directory for the temporary download and extraction. */
  staging: string;
  download?: (spec: BundledPythonSpec) => Promise<Uint8Array>;
  extract?: (archivePath: string, directory: string) => Promise<void>;
  install?: (executable: string, requirements: string) => Promise<void>;
  verify?: (executable: string) => Promise<void>;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

async function run(command: string[], env: Record<string, string> = {}): Promise<CommandResult> {
  const child = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    const detail = (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-5).join("\n");
    throw new Error(`${command[0]} exited with code ${exitCode}${detail ? `: ${detail}` : ""}`);
  }
  return { stdout, stderr };
}

async function downloadArchive(spec: BundledPythonSpec): Promise<Uint8Array> {
  const response = await fetch(spec.url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new Error(`bundled Python download failed (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function extractArchive(archivePath: string, directory: string): Promise<void> {
  // bsdtar ships with macOS, Linux and Windows 10+ GitHub runners.
  await run(["tar", "-xzf", archivePath, "-C", directory]);
}

const REQUIREMENTS = join(import.meta.dir, "bundled-python-requirements.txt");

async function installRuyipage(executable: string, requirements: string): Promise<void> {
  await run([
    executable,
    "-I", "-B",
    "-m", "pip", "install",
    "--no-cache-dir",
    "--disable-pip-version-check",
    "--only-binary=:all:",
    "--no-warn-script-location",
    "-r", requirements,
  ]);
}

async function verifyRuyipage(executable: string): Promise<void> {
  const { stdout } = await run([
    executable,
    "-I", "-B", "-X", "utf8", "-c",
    "import ruyipage; from ruyipage._fingerprint import builder; print(ruyipage.__version__)",
  ]);
  const version = stdout.trim().split(/\r?\n/).pop();
  if (version !== BUNDLED_RUYIPAGE_VERSION) {
    throw new Error(`bundled Python has ruyipage ${version || "unknown"}, expected ${BUNDLED_RUYIPAGE_VERSION}`);
  }
}

/** Downloads the pinned CPython, installs ruyipage into it and copies it to runtimeRoot. */
export async function prepareBundledPython(options: PrepareBundledPythonOptions): Promise<void> {
  const spec = BUNDLED_PYTHON_SPECS[options.target];
  const work = join(options.staging, "python-runtime");
  const archivePath = join(work, `${spec.target}.tar.gz`);

  rmSync(work, { recursive: true, force: true });
  rmSync(options.runtimeRoot, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const archive = await (options.download ?? downloadArchive)(spec);
    const actual = createHash("sha256").update(archive).digest("hex");
    if (actual !== spec.sha256) {
      throw new Error(`bundled Python archive SHA-256 mismatch for ${spec.target}`);
    }
    writeFileSync(archivePath, archive);

    await (options.extract ?? extractArchive)(archivePath, work);
    const extracted = join(work, "python");
    const python = join(extracted, ...spec.executable.split("/"));
    if (!statSync(python, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("bundled Python archive is incomplete");
    }

    await (options.install ?? installRuyipage)(python, REQUIREMENTS);
    await (options.verify ?? verifyRuyipage)(python);

    mkdirSync(dirname(options.runtimeRoot), { recursive: true });
    // Keep symlink targets relative (python3 -> python3.12). Node's default cpSync
    // rewrites them as absolute paths into the staging directory, which is deleted below.
    cpSync(extracted, options.runtimeRoot, { recursive: true, verbatimSymlinks: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // Check the relocated copy after staging is gone: the runtime must not depend on it.
  const staged = join(options.runtimeRoot, ...spec.executable.split("/"));
  await (options.verify ?? verifyRuyipage)(staged);
}
