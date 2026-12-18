# ruyipage-ext — AliasMode × RuyiPage Firefox 161 集成

本目录是 AliasMode 接入 RuyiPage Firefox 内核的唯一新增代码区；上游只允许以下 5 处最小薄钩子，其余核心上游文件（`launcher.ts`、`firefox-worker.mjs`、`firefox-runtime.ts`、`server.ts`、`store.ts`、`playwright-worker.mjs`）保持 **0 行改动**：
- `cli.ts`：`makeLauncher` 末尾 `wrapLauncherWithRuyipage` 与 `--host`/`--public-host` 透传
- `web.ts`：`handleAutomationRequest` 顶层拦截，以及本地模式下向 `AgentControlDeps` / `ScriptSupervisor` 注入可选 `acquireFirefoxOwner`
- `scripts.ts`：存在 `acquireFirefoxOwner` 时优先按需获取独立租约（非 RuyiPage 返回 `null` 自动回退 `launch.firefoxOwner`），并在 `finally` 释放
- `agent-control.ts`：`AgentControlDeps` 可选 `acquireFirefoxOwner`、`firefoxCall` 优先按需获取并每次调用 `touch()` 刷新空闲定时器（`bidi_session_occupied` 透传）、`closeProfile`/`disconnect` 释放
- `scripts/prepare-windows-bundle.ts`：`stageAgentRuntime()` 增加 `cpSync` 复制 `ruyipage-ext/bidi-owner-worker.mjs` → `ruyipage-bidi-worker.mjs`

## 文件

| 文件 | 职责 |
| --- | --- |
| `meta-store.ts` | `fpfile.txt` 存在性判定、`ruyipage-meta.json` 侧车读写、原子替换、`disableStaleGeolocation()`（换代理时关闭 `geolocation.enabled` 并清理坐标） |
| `process-runner.ts` | `resolveRuyipageFirefoxBinary()`（`RUYIPAGE_FIREFOX_BINARY_PATH` → BES 旧 settings.json 兜底）、`generateRuyipageFpfileViaPython()`（新建环境调用 ruyipage 官方 `pick_fingerprint` + `write_fpfile`）、`mergeUserJs()` / `syncRuyipageUserJs()`（托管代理、`dom.file.createInChild`、`permissions.default.geo`、`extensions.autoDisableScopes = 0`、`extensions.enabledScopes = 15`、`extensions.startupScanScopes = 15`）、`buildRuyipageLaunchArgs()`、`spawnRuyipageFirefox()`、`waitForRuyipageBidiReady()`、`isRuyipageProcessAlive()`、`stopRuyipageProcess()` |
| `firefox-addons.ts` | `syncRuyipageFirefoxAddons()`：将已分配且满足 `isFirefoxAddonId` 的已签名 `.xpi` 同步至 `<profile>/extensions/<id>.xpi`，通过 `aliasmode-addons.json` 追踪实现内容未变不重写与取消分配/卸载精准清理（保持 `launcher.ts` 0 改动） |
| `launcher-patch.ts` | `wrapLauncherWithRuyipage()` 原地包装 Launcher：`start/stop/active/certifiedActive/profileDeletionBlocked/certifySurvivors/reconcileOrphans`，含 `startsInFlight`/`stopsInFlight` 并发合并与互斥、启动前同步扩展（`syncFirefoxAddons`）与 `user.js`、BiDi 端口固定（`preferred`）、relay 与端口转发器（forwards）全路径清理及删除保护、启动失败端口回滚 `prev ?? 0` |
| `api-interceptor.ts` | AdsPower 兼容 HTTP 拦截：`user/create`（自定义 `user_id` + 同源 `deterministicSeed` + Trash/大小写查重 + `attachTimezones` 后显式回填 `timezone/locale` + `syncFirefoxTimezone`）、`user/list`（`user_proxy_config`/`firefox_runtime`/`fingerprint_config`）、`user/update`（`req.clone()` 先于 `next()`）、`browser/start` 与 `browser/active`（叠加 `firefox_runtime`/`fingerprint_config` 并对非回环请求按需改写 LAN BiDi 转发地址且不误写 `ws.playwright`；转发失败返回 `code: -1`）、`browser/cookies`（按需租约 + `cookie-harvest`）与 `browser/stop`（放行前先 `forceReleaseAll` 跳过 `captureFirefoxSession`） |
| `bidi-owner-worker.mjs` | 独立按需 BiDi 侧车子进程：通过 `RUNTIME_ROOT` 绝对路径复用 `playwright-worker.mjs` 与 `agent/playwright-proxy.mjs`，导出 `BidiSocketTransport` / `validateRuyipageConfig` / `buildRuyipageStatus`，两段式建立 `BidiBrowser` → `PlaywrightServer(launchServerShared)` → 内部 client，暴露与官方 `firefox-worker` 同协议的 HTTP owner 服务；`shutdown` 时先 `await session.end` + 关闭内部连接/清理临时目录，再回 HTTP 200（`connection: close`）并退出（绝不杀 Firefox） |
| `bidi-owner-runtime.ts` | 侧车进程管理器：提供 `probeRuyipageBidiStatus`（`session.status` 探测）、`startBidiFirefoxOwner`（复用 `firefox-runtime.ts` 的 `reserveFirefoxOwner`/`firefoxOwnerReady`/`firefoxEndpoint`/`forgetFirefoxOwner`）与 `stopFirefoxOwner` |
| `owner-lease.ts` | 按需租约与并发互斥管理器 `RuyipageOwnerLeaseManager`：附着前强制探测 `session.status`（`ready !== true` 即 fail-fast 抛 `bidi_session_occupied`）、引用计数复用、空闲自动释放（默认 120s）、`forceReleaseAll` 全路径清理 |
| `port-forwarder.ts` | 零依赖 `node:net` BiDi TCP/HTTP 端口转发器：`PortForwarder`（仅对首个 HTTP 请求头做 `Buffer/latin1` 级 `Host` 改写为 `127.0.0.1:<debug_port>`，后续原始字节与 WebSocket 二进制帧无损透传）、`RuyipagePortForwards`（按 `profileId` + `listenHost:targetPort` 管理多网卡共存、并发 `ensure` 去重、代际号防 `ensure`/`close` 竞态、`15000–19999` 范围端口回退）、`detectLanIpv4()`（UDP 路由优先 + 虚拟网卡过滤） |
| `index.ts` | 对外导出 |

## 环境变量

- `RUYIPAGE_FIREFOX_BINARY_PATH`：Firefox 161 可执行文件；未设置时只读兜底旧 BES `settings.json` 的 `firefox_browser_path`。
- `RUYIPAGE_PYTHON_PATH`：生成 fpfile 的 Python；未设置或无效时依次尝试 `ALIASMODE_BUNDLED_PYTHON_PATH`（安装包内置 CPython 3.12.8 + ruyipage 1.2.83，桌面壳启动 sidecar 时自动设置）→ `crawler/.venv/bin/python` → `python3`。
- `RUYIPAGE_BIDI_READY_TIMEOUT_MS`：BiDi 端口就绪等待上限，默认 `60000`。
- `ALIASMODE_HOST`：CLI 非桌面 local `start` 与非 cloud `serve` 监听地址（亦可传 `--host <addr>`），默认 `127.0.0.1`；桌面 sidecar 与 remote/cloud 模式强制保持 `127.0.0.1`。
- `ALIASMODE_PUBLIC_HOST`：LAN 转发对外返回的主机名或 IP（亦可传 `--public-host <addr>`）；回环请求始终直连 `127.0.0.1` 不起转发器。
- `ALIASMODE_RUYIPAGE_DISABLE_OWNER`：设为 `1` 时全局禁用按需 BiDi 侧车（紧急回滚开关）。
- `ALIASMODE_RUYIPAGE_EAGER_OWNER`：设为 `1` 时（且未设 `ALIASMODE_RUYIPAGE_DISABLE_OWNER=1`）在 `startRuyipage` 启动后立即常驻附着侧车（`idleTimeoutMs: 0`，仅用于纯桌面无外部 `crawler` 调试场景；默认关闭）。

> **局域网安全提示**：使用 `--host 0.0.0.0` 时，`/api/v1/*` 与部分 `/ui/api/*` 路由对局域网开放且无鉴权（高危本机控制路由仍有回环守卫），务必在防火墙中限制 `50400` 与 `15000–19999` 仅允许可信来源 IP 访问，严禁暴露到公网。

## 红线

- 不读写 BES 数据库；不修改超时/身份门禁；不改 `server.ts` 启动与 `active` 逻辑。
- `ruyipage-meta.json` 由本扩展独占写入；上游不解析 `fpfile.txt`。

## 已支持能力（RuyiPage Firefox 161）

- 管理扩展同步、自动启用与精准清理（`firefox-addons.ts` + `mergeUserJs` 托管 `autoDisableScopes=0` / `enabledScopes=15` / `startupScanScopes=15`，新建与存量迁移 profile 均首次启动即启用）。
- JS / Python Playwright 内置脚本（含 `headless` 透传）、MCP（`firefox.tools.*`，不含 pdf 工具）与 `/api/v1/browser/cookies`（均经按需 BiDi 侧车兼容支持，释放后自动 `session.end` 归还会话）。

## 已知限制

1. 原生 Web UI 列表中 RuyiPage 环境展示的 UA/指纹摘要来自 `profiles.sqlite` 中的占位 Camoufox 配置，真实生效指纹以 `<profileDir>/fpfile.txt` 与 `ruyipage-meta.json` 为准。
2. **BiDi 单会话互斥**：受限于 Firefox 161 Remote Agent 单会话模型，同一 profile 上 AliasMode 内置脚本 / MCP / `/api/v1/browser/cookies` 与外部 BiDi 客户端（如 `crawler`）同一时刻互斥；已被占用时按需侧车会 fail-fast 返回 `bidi_session_occupied`，不抢占、不打断已连接的浏览器。

## 合并上游（`git merge/rebase`）必查契约点

每次合并上游更新后运行 `bun run typecheck && bun test`，并重点确认以下上游契约与 5 处薄钩子未发生破坏性变更：
- `Launcher`：`start`、`stop`、`active`、`certifiedActive`、`certifySurvivors`、`reconcileOrphans`、`profileDeletionBlocked`、`userDataDir`、`bidiPortRange`、`log`
- `ProfileStore`：`recordLaunch`、`clearLaunch`、`getBidiPort`、`setBidiPort`、`bidiPortsExcept`、`getLaunch`、`listLaunches`、`getProfile`、`isTrashed`、`hasCaseVariant`、`upsertProfile`、`getExtension`
- `firefox-runtime.ts`（被 `bidi-owner-runtime.ts` / `owner-lease.ts` 复用）：`reserveFirefoxOwner`、`firefoxOwnerReady`、`firefoxEndpoint`、`forgetFirefoxOwner`、`callFirefoxOwner`
- `playwright-runtime.ts` / `playwright-worker.mjs` / `agent/playwright-proxy.mjs`（被 `bidi-owner-worker.mjs` / `bidi-owner-runtime.ts` 复用）：`MAX_BYTES`、`VERSION`、`operatePersistentContext`、`connectOfficial`、`nonClosingContext`
- 辅助模块：`buildNewProfile` / `generateId`（`create.ts`）、`isFirefoxAddonId`（`extensions.ts`）、`startProxyRelay`（`proxy-relay.ts`）、`allocatePort`（`ports.ts`）、`server.ts` 中 `firefoxConnectFields` 在无 `firefoxOwner` 时仍走 `store.getBidiPort` 分支
- 5 处薄钩子：`cli.ts`（`wrapLauncherWithRuyipage` & `--host`/`--public-host`）、`web.ts`（`handleAutomationRequest` & `acquireFirefoxOwner` 注入）、`scripts.ts`（`acquireFirefoxOwner`）、`agent-control.ts`（`AgentControlDeps.acquireFirefoxOwner` & `bidi_session_occupied`）、`scripts/prepare-windows-bundle.ts`（`cpSync` 复制 `ruyipage-bidi-worker.mjs`）
