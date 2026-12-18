import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { WebSocket } from "ws";
import {
  callFirefoxOwner,
  firefoxEndpoint,
  firefoxOwnerReady,
  forgetFirefoxOwner,
  reserveFirefoxOwner,
  FirefoxOwnerError,
  type FirefoxOwner,
  type FirefoxOwnerCallbacks,
} from "../firefox-runtime.ts";
import {
  PLAYWRIGHT_MAX_MESSAGE_BYTES,
  PLAYWRIGHT_PROTOCOL_VERSION,
  playwrightWorkerEnvironment,
  resolvePlaywrightRuntime,
} from "../playwright-runtime.ts";

export interface BidiSessionStatus {
  ready: boolean;
  message: string;
}

export interface StartBidiFirefoxOwnerInput {
  profileId: string;
  executablePath: string;
  userDataDir: string;
  ruyipage: {
    endpoint: string;
    pid?: number;
    browserPid?: number;
  };
  headless?: boolean;
  downloadsPath?: string;
  timeoutMs?: number;
}

export type BidiFirefoxOwnerHandle = FirefoxOwner;

function readReady(child: ChildProcess, timeoutMs?: number): Promise<FirefoxOwner> {
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      fail(new FirefoxOwnerError("timeout", "Firefox BiDi owner readiness timed out"));
      try { child.kill(); } catch {}
    }, timeoutMs);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };
    const succeed = (owner: FirefoxOwner) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(owner);
    };
    child.once("error", () => fail(new FirefoxOwnerError("runtime_unavailable", "Firefox BiDi owner could not start")));
    child.once("close", () => fail(new FirefoxOwnerError("runtime_unavailable", "Firefox BiDi owner stopped before ready")));
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      output += chunk.toString();
      if (Buffer.byteLength(output) > PLAYWRIGHT_MAX_MESSAGE_BYTES) {
        fail(new FirefoxOwnerError("invalid_response", "Firefox BiDi owner readiness exceeded its limit"));
        return;
      }
      const newline = output.indexOf("\n");
      if (newline < 0) return;
      let response: unknown;
      try {
        response = JSON.parse(output.slice(0, newline));
      } catch {
        fail(new FirefoxOwnerError("invalid_response", "Firefox BiDi owner readiness is invalid"));
        return;
      }
      try {
        succeed(firefoxOwnerReady(response));
      } catch (error) {
        fail(error instanceof Error ? error : new FirefoxOwnerError("invalid_response", "Firefox BiDi owner readiness is invalid"));
      }
    });
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export async function probeRuyipageBidiStatus(wsUrl: string, timeoutMs = 2000): Promise<BidiSessionStatus> {
  if (typeof wsUrl !== "string" || !wsUrl) {
    throw new FirefoxOwnerError("invalid_request", "BiDi WebSocket URL is required");
  }
  return await new Promise<BidiSessionStatus>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket;
    const finish = (err: Error | null, status?: BidiSessionStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (err) reject(err);
      else resolve(status!);
    };
    const timer = setTimeout(() => {
      try { ws?.terminate(); } catch {}
      finish(new FirefoxOwnerError("timeout", `BiDi session.status timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
      ws = new WebSocket(wsUrl);
    } catch (error) {
      finish(new FirefoxOwnerError("runtime_unavailable", error instanceof Error ? error.message : String(error)));
      return;
    }
    ws.once("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: "session.status", params: {} }));
      } catch (error) {
        finish(new FirefoxOwnerError("runtime_unavailable", error instanceof Error ? error.message : String(error)));
      }
    });
    ws.on("message", (data) => {
      let msg: any;
      try {
        const raw = typeof data === "string" ? data : Buffer.from(data as any).toString("utf8");
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg?.id !== 1) return;
      if (msg.type === "error" || msg.error) {
        finish(new FirefoxOwnerError("operation_failed", msg.message || msg.error || "BiDi session.status failed"));
        return;
      }
      const ready = Boolean(msg.result?.ready);
      const message = typeof msg.result?.message === "string" ? msg.result.message : "";
      finish(null, { ready, message });
    });
    ws.once("error", (error) => {
      finish(new FirefoxOwnerError("runtime_unavailable", error instanceof Error ? error.message : String(error)));
    });
    ws.once("close", () => {
      finish(new FirefoxOwnerError("runtime_unavailable", "BiDi socket closed before session.status response"));
    });
  });
}

export async function startBidiFirefoxOwner(
  input: StartBidiFirefoxOwnerInput,
  callbacks: FirefoxOwnerCallbacks & { workerPath?: string } = {},
): Promise<BidiFirefoxOwnerHandle> {
  if (!input
    || typeof input.profileId !== "string" || !input.profileId
    || typeof input.executablePath !== "string" || !input.executablePath
    || typeof input.userDataDir !== "string" || !input.userDataDir
    || !input.ruyipage || typeof input.ruyipage.endpoint !== "string" || !input.ruyipage.endpoint
    || (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1))) {
    throw new FirefoxOwnerError("invalid_request", "Firefox BiDi owner input is invalid");
  }

  const reservation = callbacks.reservation ?? await reserveFirefoxOwner();
  if (typeof reservation.endpoint !== "string" || !reservation.endpoint
    || typeof reservation.token !== "string" || !reservation.token
    || typeof reservation.generation !== "string" || !reservation.generation) {
    throw new FirefoxOwnerError("invalid_request", "Firefox BiDi owner reservation is invalid");
  }

  const runtime = resolvePlaywrightRuntime();
  const workerPath = callbacks.workerPath ?? (runtime.kind === "source"
    ? join(import.meta.dir, "bidi-owner-worker.mjs")
    : join(runtime.root, "ruyipage-bidi-worker.mjs"));

  let stderrPath: string | undefined;
  let stderrFd: number | "ignore" = "ignore";
  try {
    stderrPath = join(tmpdir(), `aliasmode-ruyipage-bidi-owner-${randomBytes(8).toString("hex")}.log`);
    stderrFd = openSync(stderrPath, "a");
  } catch {
    stderrPath = undefined;
  }

  let child: ChildProcess;
  try {
    child = spawn(runtime.nodeExecutable, [workerPath, `--aliasmode-firefox-bidi-owner=${reservation.generation}`], {
      detached: true,
      windowsHide: true,
      stdio: ["pipe", "pipe", stderrFd],
      env: playwrightWorkerEnvironment(),
    });
  } catch {
    throw new FirefoxOwnerError("runtime_unavailable", "Firefox BiDi owner could not start");
  } finally {
    if (typeof stderrFd === "number") try { closeSync(stderrFd); } catch {}
  }

  child.once("exit", (code, signal) => {
    let stderrTail = "";
    if (stderrPath) {
      try { stderrTail = readFileSync(stderrPath, "utf8").slice(-2000); } catch {}
      try { unlinkSync(stderrPath); } catch {}
    }
    try { callbacks.onExit?.({ code, signal, stderrTail }); } catch {}
  });

  if (!child.pid || !child.stdin) {
    child.kill();
    throw new FirefoxOwnerError("runtime_unavailable", "Firefox BiDi owner could not start");
  }

  const provisional: FirefoxOwner = {
    endpoint: reservation.endpoint,
    token: reservation.token,
    generation: reservation.generation,
    pid: child.pid,
    browserPid: input.ruyipage.browserPid || input.ruyipage.pid || 0,
    binaryPath: child.spawnfile,
  };

  try {
    await callbacks.onSpawn?.(provisional);
  } catch {
    child.kill();
    throw new FirefoxOwnerError("operation_failed", "Firefox BiDi owner reservation was not saved");
  }

  const ready = readReady(child, input.timeoutMs);
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ version: PLAYWRIGHT_PROTOCOL_VERSION, ...input, owner: reservation }));

  let owner: FirefoxOwner | undefined;
  try {
    const result = await ready;
    if (result.endpoint !== reservation.endpoint || result.generation !== reservation.generation || result.pid !== child.pid) {
      throw new FirefoxOwnerError("invalid_response", "Firefox BiDi owner readiness is invalid");
    }
    owner = { ...provisional, browserPid: result.browserPid };
    firefoxEndpoint(owner);
    await callbacks.onReady?.(owner);
  } catch (error) {
    if (owner) forgetFirefoxOwner(owner);
    child.kill();
    throw error;
  }

  child.unref();
  (child.stdout as any)?.unref?.();
  return owner;
}

export async function stopFirefoxOwner(owner: FirefoxOwner, options: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 4000;
  try {
    await callFirefoxOwner(owner, "shutdown", {}, { timeoutMs });
  } catch {
    if (isPidAlive(owner.pid)) {
      try { process.kill(owner.pid, "SIGTERM"); } catch {}
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && isPidAlive(owner.pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (isPidAlive(owner.pid)) {
        try { process.kill(owner.pid, "SIGKILL"); } catch {}
      }
    }
  } finally {
    forgetFirefoxOwner(owner);
  }
}
