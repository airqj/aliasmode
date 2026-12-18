import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const RUNTIME_ROOT = existsSync(join(HERE, "playwright-worker.mjs")) ? HERE : resolve(HERE, "..");
const require = createRequire(join(RUNTIME_ROOT, "playwright-worker.mjs"));

const { MAX_BYTES, VERSION, operatePersistentContext } = await import(
  pathToFileURL(join(RUNTIME_ROOT, "playwright-worker.mjs")).href
);
const { WebSocket: WsWebSocket } = require(join(RUNTIME_ROOT, "node_modules", "ws"));

const ERROR_MESSAGES = {
  invalid_request: "Firefox owner request is invalid",
  invalid_response: "Firefox owner response is invalid",
  operation_failed: "Firefox owner operation failed",
  runtime_unavailable: "Firefox owner runtime is unavailable",
  timeout: "Firefox owner operation timed out",
};

function typed(code, details) {
  const error = new Error(ERROR_MESSAGES[code] || ERROR_MESSAGES.operation_failed);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]" || hostname === "localhost";
}

function isLoopbackEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:"
      && isLoopbackHost(url.hostname)
      && !!url.port
      && url.pathname === "/";
  } catch {
    return false;
  }
}

function isWsEndpoint(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "ws:" || url.protocol === "wss:")
      && isLoopbackHost(url.hostname)
      && !!url.port;
  } catch {
    return false;
  }
}

/**
 * BiDi WebSocket transport matching playwright-core 1.58.2 bidiConnection.js:54-60:
 * - send(obj) serializes with JSON.stringify
 * - onmessage(parsedObj) delivers JSON.parse result
 * - onclose(reason) fires at most once
 */
export class BidiSocketTransport {
  constructor(url, { timeoutMs = 15_000, WebSocketClass = WsWebSocket } = {}) {
    this._url = url;
    this._ws = undefined;
    this._opened = false;
    this._closed = false;
    this._notified = false;
    this._notifyClose = undefined;
    this.onmessage = undefined;
    this.onclose = undefined;
    this._open = new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const settleOpen = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) rejectOpen(error);
        else {
          this._opened = true;
          resolveOpen();
        }
      };
      const notifyClose = (reason) => {
        if (this._notified) return;
        this._notified = true;
        this._closed = true;
        settleOpen(new Error(`BiDi socket closed before open: ${this._url}`));
        try {
          this.onclose?.(reason);
        } catch {}
      };
      this._notifyClose = notifyClose;
      let ws;
      try {
        ws = new WebSocketClass(url, { maxPayload: 256 * 1024 * 1024 });
      } catch (error) {
        settleOpen(error);
        return;
      }
      this._ws = ws;
      const timer = setTimeout(() => {
        settleOpen(new Error(`Timed out after ${timeoutMs}ms opening ${url}`));
        try {
          ws.terminate?.();
        } catch {}
        try {
          ws.close();
        } catch {}
      }, timeoutMs);
      ws.on("open", () => settleOpen());
      ws.on("close", (_code, reason) => notifyClose(reason?.toString?.() || "socket closed"));
      ws.on("error", (error) => {
        if (!settled) settleOpen(error instanceof Error ? error : new Error(String(error)));
      });
      ws.on("message", (data) => {
        let parsed;
        try {
          const raw = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        try {
          this.onmessage?.(parsed);
        } catch {}
      });
    });
  }

  async ready() {
    await this._open;
    return this;
  }

  async send(message) {
    if (this._closed) throw new Error("BiDi socket is closed");
    if (!this._opened) throw new Error("BiDi socket is not open");
    this._ws.send(JSON.stringify(message));
  }

  close() {
    if (this._closed && this._notified) return;
    this._closed = true;
    const ws = this._ws;
    if (ws) {
      const killTimer = setTimeout(() => {
        try {
          ws.terminate?.();
        } catch {}
      }, 500);
      killTimer.unref?.();
      try {
        ws.once?.("close", () => clearTimeout(killTimer));
        ws.close();
      } catch {
        clearTimeout(killTimer);
        try {
          ws.terminate?.();
        } catch {}
      }
    }
    this._notifyClose?.("transport closed");
  }
}

export function validateRuyipageConfig(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || input.version !== VERSION
    || typeof input.profileId !== "string" || !input.profileId
    || typeof input.executablePath !== "string" || !input.executablePath
    || typeof input.userDataDir !== "string" || !input.userDataDir
    || !input.owner || !isLoopbackEndpoint(input.owner.endpoint)
    || typeof input.owner.token !== "string" || !input.owner.token
    || typeof input.owner.generation !== "string" || !input.owner.generation
    || !input.ruyipage || typeof input.ruyipage !== "object" || Array.isArray(input.ruyipage)
    || typeof input.ruyipage.endpoint !== "string" || !isWsEndpoint(input.ruyipage.endpoint)
    || (input.ruyipage.pid !== undefined && (!Number.isSafeInteger(input.ruyipage.pid) || input.ruyipage.pid < 0))
    || (input.ruyipage.browserPid !== undefined && (!Number.isSafeInteger(input.ruyipage.browserPid) || input.ruyipage.browserPid < 0))
    || (input.headless !== undefined && typeof input.headless !== "boolean")
    || (input.downloadsPath !== undefined && (typeof input.downloadsPath !== "string" || !input.downloadsPath))) {
    throw typed("invalid_request");
  }
  return input;
}

export function buildRuyipageStatus(input, pageTargets, hasPages) {
  return {
    generation: input.owner.generation,
    directory: input.userDataDir,
    executablePath: input.executablePath,
    pid: process.pid,
    browserPid: input.ruyipage.browserPid || input.ruyipage.pid || 0,
    profileId: input.profileId,
    pageTargets,
    hasPages,
  };
}

async function readConfig() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw typed("invalid_request");
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw typed("invalid_request");
  }
  return validateRuyipageConfig(input);
}

function sameToken(expected, actual) {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readRequest(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw typed("invalid_request");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw typed("invalid_request");
  }
  if (value?.version !== VERSION || typeof value.operation !== "string" || !value.payload || typeof value.payload !== "object") {
    throw typed("invalid_request");
  }
  return value;
}

function responseBody(response) {
  const body = JSON.stringify(response);
  if (Buffer.byteLength(body) <= MAX_BYTES) return body;
  return JSON.stringify({ version: VERSION, ok: false, error: { code: "operation_failed", message: ERROR_MESSAGES.operation_failed } });
}

function send(response, status, body, { closeConnection = false } = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(closeConnection ? { connection: "close" } : {}),
  });
  response.end(body);
}

function trackPages(context) {
  let crashed = false;
  const watch = (page) => page.once?.("crash", () => { crashed = true; });
  for (const page of context.pages()) watch(page);
  context.on?.("page", watch);
  return () => crashed || context.pages().length > 0;
}

async function connectBidiBrowser(input) {
  let createPlaywright;
  let RecentLogsCollector;
  try {
    ({ createPlaywright } = require(join(RUNTIME_ROOT, "node_modules", "playwright-core", "lib", "server")));
    ({ RecentLogsCollector } = require(join(RUNTIME_ROOT, "node_modules", "playwright-core", "lib", "server", "utils", "debugLogger.js")));
  } catch {
    throw typed("runtime_unavailable");
  }
  const pw = createPlaywright({ sdkLanguage: "javascript", isServer: true });
  const transport = await new BidiSocketTransport(input.ruyipage.endpoint).ready();

  let bidiBrowserRef = null;
  let endedSession = false;
  const endSessionAndCloseTransport = async () => {
    if (!endedSession) {
      endedSession = true;
      const session = bidiBrowserRef?._browserSession;
      if (session && !bidiBrowserRef?._connection?.isClosed?.()) {
        await Promise.race([
          session.send("session.end", {}).catch(() => {}),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      } else if (transport._opened && !transport._closed) {
        // Fallback if connectToTransport failed after session.new before bidiBrowserRef was assigned.
        try {
          await transport.send({ id: 999_999, method: "session.end", params: {} });
          await new Promise((r) => setTimeout(r, 150));
        } catch {}
      }
    }
    transport.close();
  };

  const artifactsDir = join(tmpdir(), `aliasmode-ruyipage-artifacts-${input.owner.generation}`);
  mkdirSync(artifactsDir, { recursive: true });
  const noProcess = {
    pid: input.ruyipage.browserPid || input.ruyipage.pid || 0,
    on() {},
    once() {},
    off() {},
    kill: () => { void endSessionAndCloseTransport(); },
    close: endSessionAndCloseTransport,
  };
  let browser;
  try {
    browser = await pw.firefox._bidiFirefox.connectToTransport(transport, {
      name: "firefox",
      isChromium: false,
      originalLaunchOptions: {},
      persistent: { noDefaultViewport: true, acceptDownloads: "accept" },
      proxy: undefined,
      downloadsPath: input.downloadsPath || join(homedir(), "Downloads"),
      artifactsDir,
      tracesDir: join(artifactsDir, "traces"),
      headful: input.headless !== true,
      browserProcess: noProcess,
      protocolLogger: () => {},
      browserLogsCollector: new RecentLogsCollector(),
    });
  } catch {
    await endSessionAndCloseTransport().catch(() => {});
    try { rmSync(artifactsDir, { recursive: true, force: true }); } catch {}
    throw typed("operation_failed");
  }
  bidiBrowserRef = browser;
  return { browser, transport, endSessionAndCloseTransport, artifactsDir };
}

async function connectRuyipageOwner(input) {
  const { browser: bidiBrowser, transport, endSessionAndCloseTransport, artifactsDir } = await connectBidiBrowser(input);
  let PlaywrightServer;
  try {
    ({ PlaywrightServer } = require(join(RUNTIME_ROOT, "node_modules", "playwright-core", "lib", "remote", "playwrightServer.js")));
  } catch {
    await endSessionAndCloseTransport().catch(() => {});
    throw typed("runtime_unavailable");
  }
  const bridge = new PlaywrightServer({
    mode: "launchServerShared",
    path: `/${randomBytes(32).toString("hex")}`,
    maxConnections: Infinity,
    preLaunchedBrowser: bidiBrowser,
  });
  let pwEndpoint;
  let clientBrowser;
  try {
    pwEndpoint = await bridge.listen(0, "127.0.0.1");
    const runtime = await import(pathToFileURL(join(RUNTIME_ROOT, "node_modules", "playwright-core", "index.mjs")).href);
    if (!runtime.firefox) throw typed("runtime_unavailable");
    clientBrowser = await runtime.firefox.connect(pwEndpoint, { timeout: 15_000 });
    const context = clientBrowser.contexts()[0];
    if (!context) throw new Error("ruyipage BiDi connect produced no persistent context");
    return { bidiBrowser, bridge, pwEndpoint, browser: clientBrowser, context, transport, endSessionAndCloseTransport, artifactsDir };
  } catch (error) {
    await clientBrowser?.close().catch(() => {});
    await bridge.close().catch(() => {});
    await endSessionAndCloseTransport().catch(() => {});
    try { rmSync(artifactsDir, { recursive: true, force: true }); } catch {}
    if (error?.code && ERROR_MESSAGES[error.code]) throw error;
    throw typed("operation_failed");
  }
}

async function run() {
  const input = await readConfig();
  if (!process.argv.includes(`--aliasmode-firefox-bidi-owner=${input.owner.generation}`)) {
    throw typed("invalid_request");
  }
  const connected = await connectRuyipageOwner(input);
  const { bidiBrowser, bridge, pwEndpoint, browser: clientBrowser, context, endSessionAndCloseTransport, artifactsDir } = connected;
  const browserPid = input.ruyipage.browserPid || input.ruyipage.pid || 0;

  const pageIds = new WeakMap();
  let nextPageId = 1;
  const storageCache = new Map();
  const hasPages = trackPages(context);
  let official;
  let closed = false;
  let closing = false;
  let stopPromise = null;
  let queue = Promise.resolve();

  const pageTargets = () => context.pages().map((page) => {
    let id = pageIds.get(page);
    if (!id) {
      id = `page-${nextPageId++}`;
      pageIds.set(page, id);
    }
    let url = "";
    try { url = page.url(); } catch {}
    return { id, url };
  });

  const closeOfficial = async () => {
    const current = official;
    official = undefined;
    await current?.client?.close?.().catch(() => {});
    await current?.server?.close?.().catch(() => {});
  };

  let server;
  const closeServer = () => !server
    ? Promise.resolve()
    : new Promise((resolveClose, rejectClose) => {
      server.closeIdleConnections?.();
      server.close((error) => error ? rejectClose(error) : resolveClose());
    });

  const stopRuyipageSidecar = async () => {
    if (stopPromise) return stopPromise;
    closing = true;
    closed = true;
    stopPromise = (async () => {
      await closeOfficial().catch(() => {});
      await clientBrowser.close().catch(() => {});
      await bridge.close().catch(() => {});
      await endSessionAndCloseTransport().catch(() => {});
      try { rmSync(artifactsDir, { recursive: true, force: true }); } catch {}
    })();
    return stopPromise;
  };

  const shutdownAndExit = async () => {
    await stopRuyipageSidecar();
    await closeServer().catch(() => {});
    process.exit(0);
  };

  const initializeOfficial = async () => {
    if (official) return official;
    const { connectOfficial, nonClosingContext } = await import(
      pathToFileURL(join(RUNTIME_ROOT, "agent", "playwright-proxy.mjs")).href
    );
    official = await connectOfficial("aliasmode-firefox-owner", async () => nonClosingContext(context));
    return official;
  };

  const operation = async (name, payload) => {
    if (closed) throw typed("runtime_unavailable");
    if (payload.ownerGeneration !== input.owner.generation) throw typed("runtime_unavailable");
    if (name === "session-capture") {
      throw typed("operation_failed", { operation: "session-capture", outcome: "unsupported" });
    }
    if (name === "shutdown" || name === "close") return null;
    if (name === "status") {
      return buildRuyipageStatus(input, pageTargets(), hasPages());
    }
    if (name === "playwright-endpoint") {
      return { endpoint: pwEndpoint };
    }
    if (name === "list-tabs") {
      const targets = pageTargets();
      return Promise.all(context.pages().map(async (page, index) => ({
        ...targets[index],
        title: await page.title().catch(() => ""),
      })));
    }
    if (name === "bring-to-front") {
      const pageFor = (target) => target && context.pages().find((item) => pageIds.get(item) === target.id);
      const targets = pageTargets();
      const pages = targets.map(pageFor).filter(Boolean);
      let page = payload.targetId ? pageFor(targets.find((item) => item.id === payload.targetId)) : undefined;
      if (!payload.targetId) {
        for (const candidate of pages) {
          if (await candidate.evaluate(() => document.visibilityState === "visible").catch(() => false)) {
            page = candidate;
            break;
          }
        }
        page ??= pages[0];
      }
      if (!page) throw typed("operation_failed");
      await page.bringToFront();
      return null;
    }
    if (name === "mcp-list") {
      const mcp = await initializeOfficial();
      return mcp.tools.filter((tool) => !/pdf/i.test(tool.name));
    }
    if (name === "mcp-call") {
      if (typeof payload.name !== "string" || /pdf/i.test(payload.name)) throw typed("invalid_request");
      const mcp = await initializeOfficial();
      if (!mcp.tools.some((tool) => tool.name === payload.name && !/pdf/i.test(tool.name))) throw typed("invalid_request");
      return mcp.client.callTool({ name: payload.name, arguments: payload.arguments ?? {} });
    }
    if (name === "detach") {
      await closeOfficial();
      return null;
    }
    if (name === "session-restore") storageCache.clear();
    return operatePersistentContext(clientBrowser, context, name, payload, { nativeStorage: true, storageCache });
  };

  server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || request.url !== "/"
        || !sameToken(input.owner.token, request.headers.authorization?.replace(/^Bearer /, ""))) {
        send(response, 401, responseBody({ version: VERSION, ok: false, error: { code: "runtime_unavailable", message: ERROR_MESSAGES.runtime_unavailable } }));
        return;
      }
      try {
        const requestValue = await readRequest(request);
        const runOperation = requestValue.operation === "status"
          ? operation(requestValue.operation, requestValue.payload)
          : queue.then(() => operation(requestValue.operation, requestValue.payload));
        if (requestValue.operation !== "status") queue = runOperation.catch(() => {});
        const result = await runOperation;
        if (requestValue.operation === "shutdown" || requestValue.operation === "close") {
          await stopRuyipageSidecar();
          const finished = new Promise((resolveFinish) => response.once("finish", resolveFinish));
          send(response, 200, responseBody({ version: VERSION, ok: true, result }), { closeConnection: true });
          await Promise.race([finished, new Promise((r) => setTimeout(r, 300))]);
          await closeServer().catch(() => {});
          process.exit(0);
        }
        send(response, 200, responseBody({ version: VERSION, ok: true, result }));
      } catch (error) {
        const code = ERROR_MESSAGES[error?.code] ? error.code : "operation_failed";
        send(response, 400, responseBody({ version: VERSION, ok: false, error: { code, message: ERROR_MESSAGES[code], ...(error?.details ? { details: error.details } : {}) } }));
      }
    })();
  });

  const address = new URL(input.owner.endpoint);
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(Number(address.port), address.hostname, resolveListen);
    });
  } catch (error) {
    await stopRuyipageSidecar().catch(() => {});
    throw error;
  }

  const ready = {
    version: VERSION,
    ok: true,
    result: { endpoint: input.owner.endpoint, pid: process.pid, browserPid, generation: input.owner.generation },
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);

  // Never overwrite transport.onclose: BidiConnection owns it to emit Disconnected on bidiBrowser.
  bidiBrowser.once?.("disconnected", () => {
    if (!closing) void shutdownAndExit();
  });
  clientBrowser.once?.("disconnected", () => {
    if (!closing) void shutdownAndExit();
  });
  process.once("SIGTERM", () => {
    if (!closing) void shutdownAndExit();
  });
}

if (process.argv.some((argument) => argument.startsWith("--aliasmode-firefox-bidi-owner="))) {
  try {
    await run();
  } catch (error) {
    const code = ERROR_MESSAGES[error?.code] ? error.code : "operation_failed";
    process.stdout.write(`${JSON.stringify({ version: VERSION, ok: false, error: { code, message: ERROR_MESSAGES[code] } })}\n`);
    process.exitCode = 1;
  }
}
