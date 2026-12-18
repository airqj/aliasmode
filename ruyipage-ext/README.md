# ruyipage-ext — AliasMode × RuyiPage Firefox 161 集成

本目录是 AliasMode 接入 RuyiPage Firefox 内核的唯一新增代码区；上游只允许在 `cli.ts`（`makeLauncher` 末尾包装与 `--host`/`--public-host` 透传）与 `web.ts`（`handleAutomationRequest` 顶层拦截）各加一个薄钩子，其余上游文件 0 行改动。

## 文件

| 文件 | 职责 |
| --- | --- |
| `meta-store.ts` | `fpfile.txt` 存在性判定、`ruyipage-meta.json` 侧车读写、原子替换、`disableStaleGeolocation()`（换代理时关闭 `geolocation.enabled` 并清理坐标） |
| `process-runner.ts` | `resolveRuyipageFirefoxBinary()`（`RUYIPAGE_FIREFOX_BINARY_PATH` → BES 旧 settings.json 兜底）、`generateRuyipageFpfileViaPython()`（新建环境调用 ruyipage 官方 `pick_fingerprint` + `write_fpfile`）、`mergeUserJs()` / `syncRuyipageUserJs()`（托管代理、`dom.file.createInChild`、`permissions.default.geo`、`extensions.autoDisableScopes = 0`）、`buildRuyipageLaunchArgs()`、`spawnRuyipageFirefox()`、`waitForRuyipageBidiReady()`、`isRuyipageProcessAlive()`、`stopRuyipageProcess()` |
| `firefox-addons.ts` | `syncRuyipageFirefoxAddons()`：将已分配且满足 `isFirefoxAddonId` 的已签名 `.xpi` 同步至 `<profile>/extensions/<id>.xpi`，通过 `aliasmode-addons.json` 追踪实现内容未变不重写与取消分配/卸载精准清理（保持 `launcher.ts` 0 改动） |
| `launcher-patch.ts` | `wrapLauncherWithRuyipage()` 原地包装 Launcher：`start/stop/active/certifiedActive/profileDeletionBlocked/certifySurvivors/reconcileOrphans`，含 `startsInFlight`/`stopsInFlight` 并发合并与互斥、启动前同步扩展（`syncFirefoxAddons`）与 `user.js`、BiDi 端口固定（`preferred`）、relay 与端口转发器（forwards）全路径清理及删除保护、启动失败端口回滚 `prev ?? 0` |
| `api-interceptor.ts` | AdsPower 兼容 HTTP 拦截：`user/create`（自定义 `user_id` + 同源 `deterministicSeed` + Trash/大小写查重 + `attachTimezones` 后显式回填 `timezone/locale` + `syncFirefoxTimezone`）、`user/list`（`user_proxy_config`/`firefox_runtime`/`fingerprint_config`）、`user/update`（`req.clone()` 先于 `next()`）、`browser/start` 与 `browser/active`（叠加 `firefox_runtime`/`fingerprint_config` 并对非回环请求按需改写 LAN BiDi 转发地址；转发失败返回 `code: -1`） |
| `port-forwarder.ts` | 零依赖 `node:net` BiDi TCP/HTTP 端口转发器：`PortForwarder`（仅对首个 HTTP 请求头做 `Buffer/latin1` 级 `Host` 改写为 `127.0.0.1:<debug_port>`，后续原始字节与 WebSocket 二进制帧无损透传）、`RuyipagePortForwards`（按 `profileId` + `listenHost:targetPort` 管理多网卡共存、并发 `ensure` 去重、代际号防 `ensure`/`close` 竞态、`15000–19999` 范围端口回退）、`detectLanIpv4()`（UDP 路由优先 + 虚拟网卡过滤） |
| `index.ts` | 对外导出 |

## 环境变量

- `RUYIPAGE_FIREFOX_BINARY_PATH`：Firefox 161 可执行文件；未设置时只读兜底旧 BES `settings.json` 的 `firefox_browser_path`。
- `RUYIPAGE_PYTHON_PATH`：生成 fpfile 的 Python；未设置或无效时依次尝试 `ALIASMODE_BUNDLED_PYTHON_PATH`（安装包内置 CPython 3.12.8 + ruyipage 1.2.83，桌面壳启动 sidecar 时自动设置）→ `crawler/.venv/bin/python` → `python3`。
- `RUYIPAGE_BIDI_READY_TIMEOUT_MS`：BiDi 端口就绪等待上限，默认 `60000`。
- `ALIASMODE_HOST`：CLI 非桌面 local `start` 与非 cloud `serve` 监听地址（亦可传 `--host <addr>`），默认 `127.0.0.1`；桌面 sidecar 与 remote/cloud 模式强制保持 `127.0.0.1`。
- `ALIASMODE_PUBLIC_HOST`：LAN 转发对外返回的主机名或 IP（亦可传 `--public-host <addr>`）；回环请求始终直连 `127.0.0.1` 不起转发器。

> **局域网安全提示**：使用 `--host 0.0.0.0` 时，`/api/v1/*` 与部分 `/ui/api/*` 路由对局域网开放且无鉴权（高危本机控制路由仍有回环守卫），务必在防火墙中限制 `50400` 与 `15000–19999` 仅允许可信来源 IP 访问，严禁暴露到公网。

## 红线

- 不读写 BES 数据库；不修改超时/身份门禁；不改 `server.ts` 启动与 `active` 逻辑。
- `ruyipage-meta.json` 由本扩展独占写入；上游不解析 `fpfile.txt`。

## 已知限制

1. 原生 Web UI 列表中 RuyiPage 环境展示的 UA/指纹摘要来自 `profiles.sqlite` 中的占位 Camoufox 配置，真实生效指纹以 `<profileDir>/fpfile.txt` 与 `ruyipage-meta.json` 为准。
2. `/api/v1/browser/cookies`、MCP 与内置 Playwright 脚本能力对 RuyiPage 环境暂不可用（Phase 1 仅完成管理扩展同步与自动启用，RuyiPage 直启不挂 `firefoxOwner` sidecar）；Cookie 与页面自动化统一走 WebDriver BiDi（`ws.puppeteer` / `debug_port`）。

## 合并上游（`git merge/rebase`）必查契约点

每次合并上游更新后运行 `bun run typecheck && bun test`，并重点确认以下上游契约未发生破坏性变更：
- `Launcher`：`start`、`stop`、`active`、`certifiedActive`、`certifySurvivors`、`reconcileOrphans`、`profileDeletionBlocked`、`userDataDir`、`bidiPortRange`、`log`
- `ProfileStore`：`recordLaunch`、`clearLaunch`、`getBidiPort`、`setBidiPort`、`bidiPortsExcept`、`getLaunch`、`listLaunches`、`getProfile`、`isTrashed`、`hasCaseVariant`、`upsertProfile`、`getExtension`
- 辅助模块：`buildNewProfile` / `generateId`（`create.ts`）、`isFirefoxAddonId`（`extensions.ts`）、`startProxyRelay`（`proxy-relay.ts`）、`allocatePort`（`ports.ts`）、`server.ts` 中 `firefoxConnectFields` 在无 `firefoxOwner` 时仍走 `store.getBidiPort` 分支
