import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import {
  firefoxEndpoint,
  firefoxOwnerForEndpoint,
  reserveFirefoxOwner,
} from "../firefox-runtime.ts";
import { PLAYWRIGHT_PROTOCOL_VERSION } from "../playwright-runtime.ts";
import {
  probeRuyipageBidiStatus,
  startBidiFirefoxOwner,
  stopFirefoxOwner,
} from "./bidi-owner-runtime.ts";
import {
  BidiSocketTransport,
  buildRuyipageStatus,
  validateRuyipageConfig,
} from "./bidi-owner-worker.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aliasmode-bidi-owner-test-"));
  tempDirs.push(dir);
  return dir;
}

test("BidiSocketTransport serializes send, parses onmessage, rejects invalid state, and fires onclose once", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as { port: number };

  const receivedByServer: string[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      receivedByServer.push(text);
      ws.send(JSON.stringify({ id: 1, type: "success", result: { pong: true } }));
    });
  });

  const transport = new BidiSocketTransport(`ws://127.0.0.1:${addr.port}/session`);
  await expect(transport.send({ id: 0 })).rejects.toThrow("BiDi socket is not open");

  let closeCount = 0;
  transport.onclose = () => { closeCount++; };
  const receivedByClient: unknown[] = [];
  transport.onmessage = (msg: unknown) => { receivedByClient.push(msg); };

  await transport.ready();
  await transport.send({ id: 1, method: "session.status", params: {} });
  await new Promise((r) => setTimeout(r, 40));

  expect(receivedByServer).toEqual(['{"id":1,"method":"session.status","params":{}}']);
  expect(receivedByClient).toEqual([{ id: 1, type: "success", result: { pong: true } }]);

  transport.close();
  transport.close();
  await new Promise((r) => setTimeout(r, 40));
  expect(closeCount).toBe(1);
  await expect(transport.send({ id: 2 })).rejects.toThrow("BiDi socket is closed");
});

test("validateRuyipageConfig and buildRuyipageStatus enforce contract", () => {
  const valid = {
    version: PLAYWRIGHT_PROTOCOL_VERSION,
    profileId: "p1",
    executablePath: "/usr/bin/firefox",
    userDataDir: "/tmp/p1",
    owner: { endpoint: "http://127.0.0.1:50001/", token: "tok", generation: "gen-1" },
    ruyipage: { endpoint: "ws://127.0.0.1:9222/session", pid: 1234, browserPid: 1234 },
    headless: true,
  };
  expect(validateRuyipageConfig(valid)).toEqual(valid);
  expect(() => validateRuyipageConfig({ ...valid, version: 999 })).toThrow();
  expect(() => validateRuyipageConfig({ ...valid, ruyipage: { endpoint: "http://127.0.0.1:9222" } })).toThrow();
  expect(() => validateRuyipageConfig({ ...valid, owner: { ...valid.owner, endpoint: "http://example.com/" } })).toThrow();
  expect(() => validateRuyipageConfig({ ...valid, ruyipage: { endpoint: "ws://example.com:9222/session" } })).toThrow();
  expect(validateRuyipageConfig({ ...valid, owner: { ...valid.owner, endpoint: "http://[::1]:50001/" }, ruyipage: { endpoint: "ws://[::1]:9222/session" } })).toBeTruthy();

  const status = buildRuyipageStatus(valid, [{ id: "page-1", url: "about:blank" }], true);
  expect(status).toEqual({
    generation: "gen-1",
    directory: "/tmp/p1",
    executablePath: "/usr/bin/firefox",
    pid: process.pid,
    browserPid: 1234,
    profileId: "p1",
    pageTargets: [{ id: "page-1", url: "about:blank" }],
    hasPages: true,
  });
});

test("probeRuyipageBidiStatus sends only session.status and returns ready flag", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as { port: number };

  const methods: string[] = [];
  let nextReady = true;
  let nextMessage = "";
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8"));
      methods.push(msg.method);
      ws.send(JSON.stringify({ id: msg.id, type: "success", result: { ready: nextReady, message: nextMessage } }));
    });
  });

  const url = `ws://127.0.0.1:${addr.port}/session`;
  expect(await probeRuyipageBidiStatus(url)).toEqual({ ready: true, message: "" });
  nextReady = false;
  nextMessage = "Session already started";
  expect(await probeRuyipageBidiStatus(url)).toEqual({ ready: false, message: "Session already started" });
  expect(methods).toEqual(["session.status", "session.status"]);
});

test("startBidiFirefoxOwner handles ready, binaryPath, early exit, timeout, and stopFirefoxOwner", async () => {
  const dir = makeTempDir();
  const fakeWorker = join(dir, "fake-bidi-worker.mjs");
  writeFileSync(
    fakeWorker,
    `
    import { createServer } from "node:http";
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk.toString();
    const input = JSON.parse(raw);
    if (input.profileId === "early-exit") process.exit(2);
    if (input.profileId === "hang") { setInterval(() => {}, 10_000); await new Promise(() => {}); }
    const srv = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: ${PLAYWRIGHT_PROTOCOL_VERSION}, ok: true, result: null }));
      srv.close(() => process.exit(0));
    });
    const addr = new URL(input.owner.endpoint);
    srv.listen(Number(addr.port), addr.hostname, () => {
      process.stdout.write(JSON.stringify({
        version: ${PLAYWRIGHT_PROTOCOL_VERSION},
        ok: true,
        result: { endpoint: input.owner.endpoint, pid: process.pid, browserPid: 7777, generation: input.owner.generation }
      }) + "\\n");
    });
    `,
    "utf8",
  );

  const owner = await startBidiFirefoxOwner(
    {
      profileId: "ok-profile",
      executablePath: "/fake/firefox",
      userDataDir: dir,
      ruyipage: { endpoint: "ws://127.0.0.1:9999/session", pid: 7777 },
      timeoutMs: 5000,
    },
    { workerPath: fakeWorker },
  );
  expect(owner.binaryPath).toBeTruthy();
  expect(owner.browserPid).toBe(7777);
  const ep = firefoxEndpoint(owner);
  expect(firefoxOwnerForEndpoint(ep)).toEqual(owner);

  await stopFirefoxOwner(owner, { timeoutMs: 2000 });
  expect(firefoxOwnerForEndpoint(ep)).toBeUndefined();

  await expect(
    startBidiFirefoxOwner(
      {
        profileId: "early-exit",
        executablePath: "/fake/firefox",
        userDataDir: dir,
        ruyipage: { endpoint: "ws://127.0.0.1:9999/session" },
        timeoutMs: 2000,
      },
      { workerPath: fakeWorker },
    ),
  ).rejects.toThrow("stopped before ready");

  await expect(
    startBidiFirefoxOwner(
      {
        profileId: "hang",
        executablePath: "/fake/firefox",
        userDataDir: dir,
        ruyipage: { endpoint: "ws://127.0.0.1:9999/session" },
        timeoutMs: 150,
      },
      { workerPath: fakeWorker },
    ),
  ).rejects.toThrow("timed out");

  // stopFirefoxOwner tolerates unreachable endpoint and still forgets owner
  const reservation = await reserveFirefoxOwner();
  const deadOwner = { ...reservation, pid: 999999, browserPid: 0 };
  const deadEp = firefoxEndpoint(deadOwner);
  await stopFirefoxOwner(deadOwner, { timeoutMs: 200 });
  expect(firefoxOwnerForEndpoint(deadEp)).toBeUndefined();
});

test("stopFirefoxOwner sends shutdown operation and gets HTTP 200", async () => {
  const receivedOps: string[] = [];
  const reservation = await reserveFirefoxOwner();
  const addr = new URL(reservation.endpoint);
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receivedOps.push(body.operation);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: PLAYWRIGHT_PROTOCOL_VERSION, ok: true, result: null }));
  });
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  await new Promise<void>((resolve) => srv.listen(Number(addr.port), addr.hostname, resolve));

  const owner = { ...reservation, pid: 999999, browserPid: 1111 };
  firefoxEndpoint(owner);
  await stopFirefoxOwner(owner, { timeoutMs: 2000 });
  expect(receivedOps).toEqual(["shutdown"]);
});
