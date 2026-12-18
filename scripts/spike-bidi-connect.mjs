#!/usr/bin/env node
/**
 * T1 spike — BiDi-only Firefox → PlaywrightServer → firefox.connect
 *
 * Parent mode (spawns Firefox, owns the BiDi transport + PlaywrightServer, runs the client):
 *   node scripts/spike-bidi-connect.mjs --profile <userDataDir> [--binary <firefox>] [--port <bidiPort>]
 *                                       [--timeout 15000] [--close-context] [--headless]
 * Attach mode (Firefox already started with --remote-debugging-port):
 *   node scripts/spike-bidi-connect.mjs --bidi ws://127.0.0.1:<port>/session [--timeout 15000]
 * Client mode (spawned by parent, or run by hand against a PlaywrightServer endpoint):
 *   node scripts/spike-bidi-connect.mjs --client <wsEndpoint> [--timeout 15000] [--close-context]
 *
 * Probe (throw-away, not product code): establishes one BiDi WebSocket to a Firefox
 * started by ruyipage's launch contract (--remote-debugging-port), wraps it as a
 * Playwright server-side Browser via connectToTransport(), exposes that Browser
 * through PlaywrightServer (launchServerShared), and checks that a standard
 * playwright-core client can firefox.connect() to it and drive the default context.
 *
 * BiDi transport contract (playwright-core 1.58.2 server/transport.js WebSocketTransport):
 *   - transport.send(message) receives an OBJECT and must JSON.stringify it;
 *   - transport.onmessage(message) receives an already-parsed OBJECT;
 *   - transport.onclose(reason) is called on socket close.
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, createWriteStream } from "node:fs";
import { createServer, connect as netConnect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const msgOf = (error) => `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;

function playwrightCoreRoot() {
  const entry = require.resolve("playwright-core");
  return dirname(entry);
}

function parseArgs(argv) {
  const out = { timeout: 15000, closeContext: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--client") out.client = argv[++i];
    else if (token === "--bidi") out.bidi = argv[++i];
    else if (token === "--profile") out.profile = argv[++i];
    else if (token === "--binary") out.binary = argv[++i];
    else if (token === "--port") out.port = Number(argv[++i]);
    else if (token === "--timeout") out.timeout = Number(argv[++i]);
    else if (token === "--close-context") out.closeContext = true;
    else if (token === "--headless") out.headless = true;
    else if (token === "--runtime") out.runtime = Number(argv[++i]);
    else if (token === "--help" || token === "-h") out.help = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return out;
}

function usage() {
  console.log(
    [
      "Usage:",
      "  node scripts/spike-bidi-connect.mjs --profile <userDataDir> [--binary <firefox>] [--port <n>] [--timeout <ms>] [--runtime <ms>] [--close-context] [--headless]",
      "  node scripts/spike-bidi-connect.mjs --bidi ws://127.0.0.1:<port>/session [--timeout <ms>] [--close-context]",
      "  node scripts/spike-bidi-connect.mjs --client <wsEndpoint> [--timeout <ms>] [--close-context]",
    ].join("\n"),
  );
}

/** Mirrors playwright-core 1.58.2 lib/server/transport.js WebSocketTransport contract. */
class BidiSocketTransport {
  constructor(url, timeoutMs) {
    this._url = url;
    this._ws = undefined;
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
        else resolveOpen();
      };
      const notifyClose = (reason) => {
        if (this._notified) return;
        this._notified = true;
        this._closed = true;
        settleOpen(new Error(`BiDi socket closed before open: ${this._url}`));
        try {
          this.onclose?.(reason);
        } catch (error) {
          console.error("[spike] transport onclose handler threw:", msgOf(error));
        }
      };
      this._notifyClose = notifyClose;
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (error) {
        settleOpen(error);
        return;
      }
      this._ws = ws;
      const timer = setTimeout(() => {
        settleOpen(new Error(`Timed out after ${timeoutMs}ms opening ${url}`));
        try {
          ws.close();
        } catch {}
      }, timeoutMs);
      ws.addEventListener("open", () => settleOpen());
      ws.addEventListener("close", (event) => notifyClose(event?.reason || "socket closed"));
      ws.addEventListener("error", (event) => {
        if (!settled) settleOpen(new Error(`WebSocket connect failed: ${url} (${event?.message || "error"})`));
      });
      ws.addEventListener("message", (event) => {
        let parsed;
        try {
          const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
          parsed = JSON.parse(raw);
        } catch {
          console.error("[spike] ignoring non-JSON BiDi frame");
          return;
        }
        try {
          this.onmessage?.(parsed);
        } catch (error) {
          console.error("[spike] transport onmessage handler threw:", msgOf(error));
        }
      });
    });
  }

  async ready() {
    await this._open;
    return this;
  }

  async send(message) {
    await this._open;
    if (this._closed) throw new Error("BiDi socket is closed");
    // Contract: playwright server calls send() with an already-built object.
    this._ws.send(JSON.stringify(message));
  }

  close() {
    this._closed = true;
    try {
      this._ws?.close();
    } catch {}
    this._notifyClose?.("transport closed");
  }
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`${label} timed out after ${ms}ms`);
          error.name = "TimeoutError";
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runStep(label, fn, ms) {
  const started = Date.now();
  try {
    const value = await withTimeout(typeof fn === "function" ? fn() : fn, ms, label);
    return { step: label, ok: true, ms: Date.now() - started, value };
  } catch (error) {
    return { step: label, ok: false, ms: Date.now() - started, error: msgOf(error) };
  }
}

function summarizeValue(value) {
  if (Array.isArray(value)) return { count: value.length, sample: value.slice(0, 3) };
  if (value && typeof value === "object") return value;
  return value;
}

async function runStepSummarized(label, fn, ms) {
  const step = await runStep(label, fn, ms);
  if (step.ok) step.value = summarizeValue(step.value);
  return step;
}

async function bidiRpcCalls(url, calls, timeoutMs) {
  return await withTimeout(
    new Promise((resolveCalls, rejectCalls) => {
      const ws = new WebSocket(url);
      const results = [];
      let idx = 0;
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        if (err) rejectCalls(err);
        else resolveCalls(val);
      };
      const sendNext = () => {
        if (idx >= calls.length) {
          done(null, results);
          return;
        }
        const { method, params } = calls[idx];
        ws.send(JSON.stringify({ id: idx + 1, method, params: params ?? {} }));
      };
      ws.addEventListener("open", () => sendNext());
      ws.addEventListener("error", (event) => done(new Error(`BiDi RPC ws error: ${event?.message || "error"}`)));
      ws.addEventListener("close", (event) => {
        if (!settled) done(new Error(`BiDi RPC ws closed prematurely: ${event?.reason || "closed"}`));
      });
      ws.addEventListener("message", (event) => {
        let msg;
        try {
          const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        const expectedId = idx + 1;
        if (msg.id !== expectedId) return;
        if (msg.type === "error" || msg.error) {
          done(new Error(`BiDi ${calls[idx].method} failed: ${msg.error || msg.message || JSON.stringify(msg)}`));
          return;
        }
        results.push(msg.result ?? msg);
        idx++;
        sendNext();
      });
    }),
    timeoutMs,
    `bidiRpcCalls(${calls.map((c) => c.method).join(",")})`,
  );
}

/* ------------------------------------------------------------------ client */

async function runClient(wsEndpoint, args) {
  const timeoutMs = args.timeout;
  const result = { mode: "client", wsEndpoint, ok: false, steps: [] };

  const connectStep = await runStep("firefox.connect", async () => {
    const { firefox } = require("playwright-core");
    return await firefox.connect(wsEndpoint, { timeout: timeoutMs });
  }, timeoutMs + 2000);
  if (!connectStep.ok) {
    result.steps.push({ step: connectStep.step, ok: false, ms: connectStep.ms, error: connectStep.error });
    console.log(`[client-result] ${JSON.stringify(result)}`);
    throw new Error(`firefox.connect failed: ${connectStep.error}`);
  }
  const browser = connectStep.value;
  result.connectMs = connectStep.ms;

  const contexts = browser.contexts();
  result.contextsLength = contexts.length;
  const context = contexts[0];
  if (!context) {
    result.steps.push({ step: "browser.contexts()[0]", ok: false, error: "no context exposed to client" });
    console.log(`[client-result] ${JSON.stringify(result)}`);
    await browser.close().catch(() => {});
    return;
  }

  const pages = context.pages();
  result.pagesLength = pages.length;
  const pageStep = await runStep("context.pages()[0] ?? context.newPage()", async () => pages[0] ?? (await context.newPage()), timeoutMs);
  result.steps.push({ step: "get page", ok: pageStep.ok, ms: pageStep.ms, ...(pageStep.ok ? {} : { error: pageStep.error }) });
  const page = pageStep.value;

  if (page) {
    result.evaluate = await runStepSummarized("page.evaluate", () => page.evaluate(() => ({
      href: location.href,
      title: document.title,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      language: navigator.language,
      cookieEnabled: navigator.cookieEnabled,
      webdriver: navigator.webdriver,
    })), timeoutMs);
    result.steps.push(stripValue(result.evaluate));
    result.pageUrl = await runStep("page.url()", () => page.url(), timeoutMs);
    result.steps.push(stripValue(result.pageUrl));
  }

  result.cookies = await runStepSummarized("context.cookies()", () => context.cookies(), timeoutMs);
  result.steps.push(stripValue(result.cookies));

  if (args.closeContext) {
    const closeContext = await runStep("context.close()", () => context.close(), 5000);
    result.steps.push(closeContext);
    result.contextClose = closeContext.ok ? "ok" : closeContext.error;
  }

  const browserClose = await runStep("browser.close() (client)", () => browser.close(), 5000);
  result.steps.push(browserClose);
  result.browserClose = browserClose.ok ? "ok" : browserClose.error;

  result.ok = Boolean(result.evaluate?.ok) && browserClose.ok;
  console.log(`[client-result] ${JSON.stringify(result)}`);
}

function stripValue(step) {
  const { value, ...rest } = step;
  return rest;
}

/* ------------------------------------------------------------------- spike */

async function findFreePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

function resolveFirefoxBinary(explicit) {
  if (explicit) return explicit;
  const envPath = process.env.RUYIPAGE_FIREFOX_BINARY_PATH?.trim();
  if (envPath) return envPath;

  const settingsCandidates = [];
  if (process.platform === "darwin") {
    settingsCandidates.push(join(homedir(), "Library/Application Support/BrowserEnvService/settings.json"));
  } else if (process.platform === "win32") {
    if (process.env.APPDATA) settingsCandidates.push(join(process.env.APPDATA, "BrowserEnvService/settings.json"));
  } else if (process.env.XDG_CONFIG_HOME) {
    settingsCandidates.push(join(process.env.XDG_CONFIG_HOME, "BrowserEnvService/settings.json"));
  } else {
    settingsCandidates.push(join(homedir(), ".config/BrowserEnvService/settings.json"));
  }
  for (const candidate of settingsCandidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      for (const key of ["firefox_browser_path", "firefoxBrowserPath", "firefox_path"]) {
        const value = parsed?.[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    } catch {}
  }

  const common =
    process.platform === "darwin"
      ? ["/Applications/Firefox.app/Contents/MacOS/firefox"]
      : process.platform === "win32"
        ? [join(process.env.ProgramFiles || "C:\\Program Files", "Mozilla Firefox", "firefox.exe")]
        : ["/usr/bin/firefox", "/usr/lib/firefox/firefox"];
  for (const candidate of common) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Firefox binary not found; pass --binary or set RUYIPAGE_FIREFOX_BINARY_PATH");
}

function spawnFirefox({ binary, profileDir, port, stderrLogPath, headless }) {
  const args = ["-profile", profileDir];
  const fpfile = join(profileDir, "fpfile.txt");
  if (existsSync(fpfile)) args.push(`--fpfile=${fpfile}`);
  args.push("-no-remote", "--new-instance", "-remote-allow-system-access", "--remote-debugging-port", String(port));
  if (headless) args.push("-headless");
  args.push("-url", "about:blank");
  const child = spawn(binary, args, {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  });
  const stderrCap = 4 * 1024 * 1024;
  let stderrWritten = 0;
  const log = createWriteStream(stderrLogPath, { flags: "a" });
  log.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stderr.on("data", (chunk) => {
    if (stderrWritten >= stderrCap) return;
    const room = stderrCap - stderrWritten;
    const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
    stderrWritten += slice.length;
    log.write(slice);
    if (stderrWritten >= stderrCap) {
      log.end(`\n[spike] stderr capped at ${stderrCap} bytes (Firefox kept writing past the cap)\n`);
    }
  });
  child.unref();
  return { child, args };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function tcpReachable(port, timeoutMs = 400) {
  return new Promise((resolveReach) => {
    const socket = netConnect({ port, host: "127.0.0.1" });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolveReach(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function waitForTcp(port, timeoutMs, pid) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tcpReachable(port)) return;
    if (pid && !processAlive(pid)) throw new Error(`Firefox (pid ${pid}) exited before BiDi port ${port} became reachable`);
    await delay(150);
  }
  throw new Error(`BiDi port ${port} did not become reachable within ${timeoutMs}ms`);
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") return true;
  }
  return processAlive(pid);
}

function signalFirefox(pid, signal) {
  // Firefox is spawned detached (own process group): signal the group so crash helpers / content
  // processes / plugin-container die with it instead of being reparented to launchd.
  try {
    process.kill(-pid, signal);
    return true;
  } catch {}
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function stopFirefox(pid) {
  if (!processGroupAlive(pid)) return "already-exited";
  signalFirefox(pid, "SIGTERM");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!processGroupAlive(pid)) return "terminated";
    await delay(100);
  }
  signalFirefox(pid, "SIGKILL");
  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (!processGroupAlive(pid)) return "killed";
    await delay(100);
  }
  return "kill-sent-still-alive";
}

async function runSpike(args) {
  const timeoutMs = args.timeout;
  const summary = {
    mode: "spike",
    node: process.version,
    platform: process.platform,
    startedAt: new Date().toISOString(),
    steps: [],
  };

  let bidiUrl = args.bidi;
  let port = Number.isFinite(args.port) && args.port > 0 ? args.port : undefined;
  let firefoxPid;
  let stderrLog;
  let serverBrowser;
  let bridge;
  let transport;
  let client;
  const runtimeMs = args.runtime > 0 ? args.runtime : Math.max(60000, timeoutMs * 4);
  summary.runtimeMs = runtimeMs;
  const watchdog = setTimeout(() => {
    console.error(`[spike] RUNTIME WATCHDOG fired after ${runtimeMs}ms — killing client/Firefox and exiting`);
    try {
      client?.kill("SIGKILL");
    } catch {}
    summary.error = summary.error || `runtime watchdog fired after ${runtimeMs}ms`;
    summary.ok = false;
    try {
      signalFirefox(firefoxPid, "SIGKILL");
    } catch {}
    console.error(`[spike-result] ${JSON.stringify(summary)}`);
    process.exit(1);
  }, runtimeMs);

  const cleanup = async () => {
    if (bridge) {
      const activeBridge = bridge;
      bridge = undefined;
      summary.bridgeClose = await runStep("PlaywrightServer.close()", () => activeBridge.close(), 3000);
    }
    try {
      transport?.close();
    } catch {}
    if (firefoxPid) summary.firefoxStop = await stopFirefox(firefoxPid);
  };

  try {
    if (!bidiUrl) {
      if (!args.profile) {
        usage();
        throw new Error("Either --profile <userDataDir> or --bidi <wsUrl> is required");
      }
      const profileDir = resolve(args.profile);
      if (!existsSync(profileDir)) throw new Error(`Profile directory does not exist: ${profileDir}`);
      port = port ?? (await findFreePort());
      bidiUrl = `ws://127.0.0.1:${port}/session`;
      const binary = resolveFirefoxBinary(args.binary);
      stderrLog = join(tmpdir(), `aliasmode-spike-firefox-${port}.log`);
      const spawned = spawnFirefox({ binary, profileDir, port, stderrLogPath: stderrLog, headless: Boolean(args.headless) });
      firefoxPid = spawned.child.pid;
      summary.firefox = { pid: firefoxPid, binary, profileDir, port, headless: Boolean(args.headless), args: spawned.args, stderrLog };
      console.log(`[spike] spawned Firefox pid=${firefoxPid} port=${port}`);
      console.log(`[spike] binary=${binary}`);
      console.log(`[spike] args=${JSON.stringify(spawned.args)}`);
      const started = Date.now();
      await waitForTcp(port, timeoutMs, firefoxPid);
      summary.bidiReadyMs = Date.now() - started;
      console.log(`[spike] BiDi TCP port ${port} reachable after ${summary.bidiReadyMs}ms`);
    } else {
      console.log(`[spike] attaching to existing BiDi endpoint ${bidiUrl}`);
    }
    summary.bidiUrl = bidiUrl;

    transport = new BidiSocketTransport(bidiUrl, timeoutMs);
    const openStarted = Date.now();
    await transport.ready();
    summary.transportOpenMs = Date.now() - openStarted;
    console.log(`[spike] BiDi WebSocket open (${summary.transportOpenMs}ms)`);

    const sentMethods = [];
    const rawSend = transport.send.bind(transport);
    transport.send = async (message) => {
      sentMethods.push(message?.method ?? "(no method)");
      return rawSend(message);
    };

    const { createPlaywright } = require("playwright-core/lib/server");
    const { RecentLogsCollector } = require(join(playwrightCoreRoot(), "lib/server/utils/debugLogger.js"));
    const pw = createPlaywright({ sdkLanguage: "javascript" });

    let endedSession = false;
    const endSessionAndCloseTransport = async () => {
      if (!endedSession) {
        endedSession = true;
        const session = serverBrowser?._browserSession;
        if (session && !serverBrowser?._connection?.isClosed?.()) {
          await Promise.race([
            session.send("session.end", {}).catch(() => {}),
            delay(1500),
          ]);
        }
      }
      transport.close();
    };

    const artifactsDir = join(tmpdir(), "aliasmode-spike-artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    const browserOptions = {
      name: "firefox",
      isChromium: false,
      persistent: { noDefaultViewport: true, acceptDownloads: "accept" },
      originalLaunchOptions: {},
      headful: !args.headless,
      artifactsDir,
      tracesDir: join(artifactsDir, "traces"),
      downloadsPath: join(tmpdir(), "aliasmode-spike-downloads"),
      proxy: undefined,
      protocolLogger: (direction, message) => {
        if (process.env.SPIKE_DEBUG_PROTOCOL) console.log(`[proto ${direction}] ${JSON.stringify(message).slice(0, 400)}`);
      },
      browserLogsCollector: new RecentLogsCollector(),
      // Send session.end before closing the BiDi socket so Firefox releases its single BiDi session cleanly.
      browserProcess: {
        close: endSessionAndCloseTransport,
        kill: () => { void endSessionAndCloseTransport(); },
      },
    };

    const connectStarted = Date.now();
    try {
      serverBrowser = await withTimeout(
        pw.firefox._bidiFirefox.connectToTransport(transport, browserOptions),
        timeoutMs,
        "connectToTransport",
      );
    } catch (error) {
      summary.connectError = msgOf(error);
      summary.sentMethods = sentMethods;
      console.log(`[spike] connectToTransport FAILED: ${summary.connectError}`);
      throw error;
    }
    summary.connectMs = Date.now() - connectStarted;
    summary.sentMethods = [...sentMethods];
    console.log(`[spike] connectToTransport ok (${summary.connectMs}ms)`);
    console.log(`[spike] sent BiDi methods: ${JSON.stringify(summary.sentMethods)}`);

    const serverContexts = serverBrowser.contexts();
    const defaultContext = serverBrowser._defaultContext;
    summary.server = {
      optionsName: serverBrowser.options?.name,
      contextsLength: serverContexts.length,
      defaultContextPresent: Boolean(defaultContext),
      defaultContextPages: defaultContext?.pages?.().length ?? null,
      hasConnection: Boolean(serverBrowser._connection),
      hasToImpl: typeof serverBrowser._connection?.toImpl,
    };
    console.log(`[spike] server Browser: ${JSON.stringify(summary.server)}`);

    const { PlaywrightServer } = require(join(playwrightCoreRoot(), "lib/remote/playwrightServer.js"));
    bridge = new PlaywrightServer({
      mode: "launchServerShared",
      path: `/${randomBytes(32).toString("hex")}`,
      maxConnections: Infinity,
      preLaunchedBrowser: serverBrowser,
    });
    const wsEndpoint = await withTimeout(bridge.listen(0, "127.0.0.1"), timeoutMs, "PlaywrightServer.listen");
    summary.wsEndpoint = wsEndpoint;
    console.log(`[spike] PlaywrightServer listening: ${wsEndpoint}`);

    const clientArgs = [__filename, "--client", wsEndpoint, "--timeout", String(timeoutMs)];
    if (args.closeContext) clientArgs.push("--close-context");
    client = spawn(process.execPath, clientArgs, { stdio: "inherit" });
    const clientTimeoutMs = timeoutMs * 3 + 15000;
    summary.clientTimeoutMs = clientTimeoutMs;
    const exit = await new Promise((resolveExit) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveExit(value);
      };
      const timer = setTimeout(() => {
        try {
          client.kill("SIGKILL");
        } catch {}
        finish({ code: null, signal: "SIGKILL", timedOut: true });
      }, clientTimeoutMs);
      client.once("exit", (code, signal) => finish({ code, signal }));
      client.once("error", (error) => finish({ code: null, signal: null, error: msgOf(error) }));
    });
    summary.clientExit = exit;
    console.log(`[spike] client exited code=${exit.code} signal=${exit.signal} timedOut=${Boolean(exit.timedOut)}`);

    // Server-side Browser.close({ reason }): Browser.close requires an options object;
    // browserProcess.close sends session.end then closes the BiDi socket so Firefox stays alive and ready.
    summary.serverBrowserClose = await runStep(
      "server BidiBrowser.close({ reason })",
      () => serverBrowser.close({ reason: "spike cleanup" }),
      5000,
    );
    console.log(`[spike] server BidiBrowser.close({ reason }): ${JSON.stringify(summary.serverBrowserClose)}`);

    if (bridge) {
      const activeBridge = bridge;
      bridge = undefined;
      summary.bridgeClose = await runStep("PlaywrightServer.close()", () => activeBridge.close(), 3000);
    }

    if (firefoxPid) {
      summary.firefoxAliveAfterClose = processAlive(firefoxPid);
      console.log(`[spike] Firefox alive after close: ${summary.firefoxAliveAfterClose}`);
    }

    summary.postEndStatus = await runStep(
      "session.status after session.end",
      async () => {
        const [status] = await bidiRpcCalls(bidiUrl, [{ method: "session.status", params: {} }], timeoutMs);
        if (status?.ready !== true) {
          throw new Error(`Expected session.status.ready === true, got ${JSON.stringify(status)}`);
        }
        return status;
      },
      timeoutMs,
    );
    console.log(`[spike] post-end session.status: ${JSON.stringify(summary.postEndStatus)}`);

    summary.secondSession = await runStep(
      "second session.new + session.end",
      async () => {
        const [newRes] = await bidiRpcCalls(
          bidiUrl,
          [
            { method: "session.new", params: { capabilities: {} } },
            { method: "session.end", params: {} },
          ],
          timeoutMs,
        );
        if (!newRes?.sessionId) {
          throw new Error(`Second session.new did not return sessionId: ${JSON.stringify(newRes)}`);
        }
        return { sessionId: newRes.sessionId, browserVersion: newRes.capabilities?.browserVersion };
      },
      timeoutMs,
    );
    console.log(`[spike] second session.new takeover: ${JSON.stringify(summary.secondSession)}`);

    summary.ok =
      Boolean(exit.code === 0) &&
      summary.serverBrowserClose.ok &&
      (!firefoxPid || summary.firefoxAliveAfterClose === true) &&
      summary.postEndStatus.ok &&
      summary.secondSession.ok;
  } catch (error) {
    summary.error = msgOf(error);
    summary.ok = false;
    console.error(`[spike] FAILED: ${error?.stack || summary.error}`);
  } finally {
    clearTimeout(watchdog);
    try {
      client?.kill("SIGKILL");
    } catch {}
    await cleanup();
    summary.finishedAt = new Date().toISOString();
    console.log(`[spike-result] ${JSON.stringify(summary)}`);
  }

  // Explicit exit: a half-open undici WebSocket or a pending connectToTransport page wait can keep
  // the event loop alive after the spike already concluded.
  process.exit(summary.ok ? 0 : 1);
}

/* -------------------------------------------------------------------- main */

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  usage();
  process.exit(0);
}
if (args.client) {
  runClient(args.client, args).then(
    () => process.exit(0),
    (error) => {
      console.error(`[client] FAILED: ${error?.stack || error}`);
      process.exit(1);
    },
  );
} else {
  runSpike(args).catch((error) => {
    console.error(`[spike] FAILED outside summary: ${error?.stack || error}`);
    process.exit(1);
  });
}
