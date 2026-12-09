/**
 * Free CDP debug-port allocator.
 *
 * Each launched browser gets its own remote-debugging port, exactly like
 * AdsPower hands out a fresh `debug_port` per profile. We scan a range,
 * skipping ports the manager already handed out and ports that fail a real
 * bind probe (something else is listening).
 */

const DEFAULT_START = 9333;
const DEFAULT_END = 9999;

/** Remote-desktop servers a page could otherwise find on this computer: RDP, VNC, TeamViewer, AnyDesk. */
export const REMOTE_DESKTOP_PORTS = ["3389", "5900-5903", "5938-5939", "7070"];

/**
 * The loopback ports a profile's pages must find closed, as a comma list with "a-b" ranges (the
 * format of AliasMode Chromium's --aliasmode-closed-loopback-ports): the app's Local API, the debug
 * ports it hands out, this launch's proxy relay and the autofill bridge, and remote-desktop servers.
 */
export function closedLoopbackPorts(opts: {
  apiPort: number; debugPorts: { start: number; end: number }; relayPort?: number; autofillPort?: number;
}): string {
  return [
    String(opts.apiPort),
    `${opts.debugPorts.start}-${opts.debugPorts.end}`,
    ...opts.relayPort ? [String(opts.relayPort)] : [],
    ...opts.autofillPort ? [String(opts.autofillPort)] : [],
    ...REMOTE_DESKTOP_PORTS,
  ].join(",");
}

/** Returns true if `port` is bindable right now (i.e. nothing is listening). */
export function probePortFree(port: number): boolean {
  try {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

export interface AllocateOptions {
  start?: number;
  end?: number;
  /** Ports other profiles already own (including the ones still running); never reused. */
  inUse?: Set<number>;
  /** A profile's own port from its last launch: taken again whenever it is still available. */
  preferred?: number;
  /** Injectable for tests. */
  probe?: (port: number) => boolean;
}

/**
 * Find a free port in [start, end], or throw if the range is exhausted.
 *
 * A caller that passes `preferred` gets that exact port back whenever it is inside the range and
 * free, which is what keeps a profile's port stable across restarts; the scan is only the
 * first-launch / collision fallback.
 */
export function allocatePort(opts: AllocateOptions = {}): number {
  const start = opts.start ?? DEFAULT_START;
  const end = opts.end ?? DEFAULT_END;
  const inUse = opts.inUse ?? new Set<number>();
  const probe = opts.probe ?? probePortFree;
  const usable = (port: number) =>
    port >= start && port <= end && !inUse.has(port) && probe(port);
  if (opts.preferred !== undefined && usable(opts.preferred)) return opts.preferred;
  for (let port = start; port <= end; port++) {
    if (usable(port)) return port;
  }
  throw new Error(`No free debug port in range ${start}-${end}`);
}
