import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { probePortFree } from "../ports.ts";
import type { ProfileStore } from "../store.ts";
import { writeFileAtomic } from "./meta-store.ts";

export interface BidiPortRange {
  start: number;
  end: number;
}

export const DEFAULT_BIDI_PORT_RANGE: BidiPortRange = { start: 15000, end: 19999 };
export const BIDI_PORT_REGISTRY_FILE = "ruyipage-ext-bidi-ports.json";

const CALLER_DEBUG_PORT_ARG_RE = /^--remote-debugging-port=(\d{2,5})$/;

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isCallerDebugPortArg(arg: string): boolean {
  const match = CALLER_DEBUG_PORT_ARG_RE.exec(arg);
  return !!match && isValidPort(Number(match[1]));
}

interface RegistryFilePayload {
  version: number;
  ports: Record<string, number>;
}

/**
 * Persistent per-profile WebDriver BiDi port registry stored in `<dataRoot>/ruyipage-ext-bidi-ports.json`.
 * Keeps port pinning independent from core `store.ts` schema.
 */
export class BidiPortRegistry {
  private readonly filePath: string | null;
  private memoryPorts: Record<string, number> = {};

  constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  private readPorts(): Record<string, number> {
    if (this.filePath === null) {
      return { ...this.memoryPorts };
    }
    if (!existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RegistryFilePayload> | null;
      if (!parsed || typeof parsed !== "object" || !parsed.ports || typeof parsed.ports !== "object") {
        console.warn(`[ruyipage-ext] invalid BiDi port registry shape in ${this.filePath}; treating as empty`);
        return {};
      }
      const result: Record<string, number> = {};
      for (const [profileId, port] of Object.entries(parsed.ports)) {
        if (isValidPort(port)) {
          result[profileId] = port;
        }
      }
      return result;
    } catch (error) {
      console.warn(`[ruyipage-ext] failed to read BiDi port registry ${this.filePath}: ${String(error)}`);
      return {};
    }
  }

  private writePorts(ports: Record<string, number>): void {
    if (this.filePath === null) {
      this.memoryPorts = { ...ports };
      return;
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: RegistryFilePayload = { version: 1, ports };
    writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  get(profileId: string): number | null {
    const ports = this.readPorts();
    const port = ports[profileId];
    return isValidPort(port) ? port : null;
  }

  set(profileId: string, port: number): void {
    if (!isValidPort(port)) {
      throw new Error(`Invalid WebDriver BiDi port: ${String(port)}`);
    }
    const ports = this.readPorts();
    if (ports[profileId] === port) return;
    ports[profileId] = port;
    this.writePorts(ports);
  }

  delete(profileId: string): void {
    const ports = this.readPorts();
    if (!(profileId in ports)) return;
    delete ports[profileId];
    this.writePorts(ports);
  }

  portsExcept(profileId: string): Set<number> {
    const ports = this.readPorts();
    const result = new Set<number>();
    for (const [id, port] of Object.entries(ports)) {
      if (id !== profileId && isValidPort(port)) {
        result.add(port);
      }
    }
    return result;
  }

  prune(validProfileIds: Set<string>): void {
    if (this.filePath !== null && !existsSync(this.filePath)) return;
    const ports = this.readPorts();
    const keys = Object.keys(ports);
    if (keys.length === 0) return;
    let removed = false;
    for (const id of keys) {
      if (!validProfileIds.has(id)) {
        delete ports[id];
        removed = true;
      }
    }
    if (!removed) return;
    this.writePorts(ports);
  }
}

export function allocatePinnedPort(opts: {
  range?: BidiPortRange;
  preferred?: number | null;
  inUse: Set<number>;
  probe?: (port: number) => boolean;
}): number {
  const start = opts.range?.start ?? DEFAULT_BIDI_PORT_RANGE.start;
  const end = opts.range?.end ?? DEFAULT_BIDI_PORT_RANGE.end;
  const probe = opts.probe ?? probePortFree;
  const usable = (port: number) =>
    isValidPort(port) && port >= start && port <= end && !opts.inUse.has(port) && probe(port);

  if (opts.preferred !== undefined && opts.preferred !== null && usable(opts.preferred)) {
    return opts.preferred;
  }
  for (let port = start; port <= end; port++) {
    if (usable(port)) return port;
  }
  throw new Error(`No free WebDriver BiDi port in ${start}-${end}`);
}

export function resolveBidiPortRange(launcher: unknown, fallback?: BidiPortRange): BidiPortRange {
  if (fallback) return fallback;
  const raw = (launcher as { bidiPortRange?: BidiPortRange } | null | undefined)?.bidiPortRange;
  if (raw && isValidPort(raw.start) && isValidPort(raw.end) && raw.start <= raw.end) {
    return raw;
  }
  return DEFAULT_BIDI_PORT_RANGE;
}

export function stripCallerDebugPortArgs(args: string[] | undefined): string[] | undefined {
  if (args === undefined) return undefined;
  return args.filter((arg) => !isCallerDebugPortArg(arg));
}

export function bidiWsUrl(port: number): string {
  return `ws://127.0.0.1:${port}/session`;
}

export function migrateLegacyBidiPorts(store: ProfileStore, registry: BidiPortRegistry): number {
  let rows: { id: string; bidi_port: number }[] = [];
  try {
    rows = (store as unknown as { db: { query(sql: string): { all(): unknown[] } } })
      .db.query("SELECT id, bidi_port FROM profiles WHERE bidi_port > 0").all() as { id: string; bidi_port: number }[];
  } catch {
    return 0;
  }
  const valid = new Set(store.listProfiles().map((p) => p.id));
  let imported = 0;
  for (const row of rows) {
    if (!valid.has(row.id)) continue;
    if (registry.get(row.id) !== null) continue;
    const port = Number(row.bidi_port);
    if (!isValidPort(port)) continue;
    registry.set(row.id, port);
    imported++;
  }
  registry.prune(valid);
  return imported;
}

const registryByLauncher = new WeakMap<object, BidiPortRegistry>();
const migratedRegistries = new WeakSet<BidiPortRegistry>();
let warnedMemoryFallback = false;

function resolveRegistryFilePath(launcher: unknown): string | null {
  const launcherAny = launcher as { dataRoot?: unknown; userDataDir?: (id: string) => string } | null | undefined;
  if (typeof launcherAny?.dataRoot === "string" && launcherAny.dataRoot.length > 0) {
    return join(resolve(launcherAny.dataRoot), BIDI_PORT_REGISTRY_FILE);
  }
  if (typeof launcherAny?.userDataDir === "function") {
    try {
      const sampleDir = launcherAny.userDataDir("__root__");
      if (typeof sampleDir === "string" && sampleDir.length > 0) {
        return join(resolve(dirname(sampleDir)), BIDI_PORT_REGISTRY_FILE);
      }
    } catch {
      /* fall through */
    }
  }
  if (!warnedMemoryFallback) {
    warnedMemoryFallback = true;
    console.warn("[ruyipage-ext] launcher has no dataRoot/userDataDir; using in-memory BiDi port registry");
  }
  return null;
}

export function bidiPortRegistryFor(launcher: unknown, store?: ProfileStore): BidiPortRegistry {
  let registry: BidiPortRegistry | undefined;
  if (launcher && typeof launcher === "object") {
    registry = registryByLauncher.get(launcher);
    if (!registry) {
      registry = new BidiPortRegistry(resolveRegistryFilePath(launcher));
      registryByLauncher.set(launcher, registry);
    }
  } else {
    registry = new BidiPortRegistry(resolveRegistryFilePath(launcher));
  }
  if (store && !migratedRegistries.has(registry)) {
    migratedRegistries.add(registry);
    migrateLegacyBidiPorts(store, registry);
  }
  return registry;
}
