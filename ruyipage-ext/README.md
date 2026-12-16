# ruyipage-ext — AliasMode × RuyiPage Firefox 161 集成

本目录是 AliasMode 接入 RuyiPage Firefox 内核的唯一新增代码区；上游只允许在 `cli.ts`（`makeLauncher` 末尾包装）与 `web.ts`（`handleAutomationRequest` 顶层拦截）各加一个薄钩子，其余上游文件 0 行改动。

## 文件

| 文件 | 职责 |
| --- | --- |
| `meta-store.ts` | `fpfile.txt` 存在性判定、`ruyipage-meta.json` 侧车读写、原子替换、`disableStaleGeolocation()`（换代理时关闭 `geolocation.enabled` 并清理坐标） |
| `process-runner.ts` | `resolveRuyipageFirefoxBinary()`（`RUYIPAGE_FIREFOX_BINARY_PATH` → BES 旧 settings.json 兜底）、`generateRuyipageFpfileViaPython()`（新建环境调用 ruyipage 官方 `pick_fingerprint` + `write_fpfile`）、`mergeUserJs()` / `syncRuyipageUserJs()`、`buildRuyipageLaunchArgs()`、`spawnRuyipageFirefox()`、`waitForRuyipageBidiReady()`、`isRuyipageProcessAlive()`、`stopRuyipageProcess()` |
| `launcher-patch.ts` | `wrapLauncherWithRuyipage()` 原地包装 Launcher：`start/stop/active/certifiedActive/profileDeletionBlocked/certifySurvivors/reconcileOrphans`，含 `startsInFlight`/`stopsInFlight` 并发合并与互斥、BiDi 端口固定（`preferred`）、relay 全路径清理、启动失败端口回滚 `prev ?? 0` |
| `api-interceptor.ts` | AdsPower 兼容 HTTP 拦截：`user/create`（自定义 `user_id` + 同源 `deterministicSeed` + Trash/大小写查重 + `attachTimezones` 后显式回填 `timezone/locale` + `syncFirefoxTimezone`）、`user/list`（`user_proxy_config`/`firefox_runtime`/`fingerprint_config`）、`user/update`（`req.clone()` 先于 `next()`）、`browser/start`（叠加 `firefox_runtime`/`fingerprint_config`） |
| `index.ts` | 对外导出 |

## 环境变量

- `RUYIPAGE_FIREFOX_BINARY_PATH`：Firefox 161 可执行文件；未设置时只读兜底旧 BES `settings.json` 的 `firefox_browser_path`。
- `RUYIPAGE_PYTHON_PATH`：生成 fpfile 的 Python；未设置或无效时依次尝试 `ALIASMODE_BUNDLED_PYTHON_PATH`（安装包内置 CPython 3.12.8 + ruyipage 1.2.83，桌面壳启动 sidecar 时自动设置）→ `crawler/.venv/bin/python` → `python3`。
- `RUYIPAGE_BIDI_READY_TIMEOUT_MS`：BiDi 端口就绪等待上限，默认 `60000`。

## 红线

- 不读写 BES 数据库；不修改超时/身份门禁；不改 `server.ts` 启动与 `active` 逻辑。
- `ruyipage-meta.json` 由本扩展独占写入；上游不解析 `fpfile.txt`。

## 已知限制

1. 原生 Web UI 列表中 RuyiPage 环境展示的 UA/指纹摘要来自 `profiles.sqlite` 中的占位 Camoufox 配置，真实生效指纹以 `<profileDir>/fpfile.txt` 与 `ruyipage-meta.json` 为准。
2. `/api/v1/browser/cookies`、MCP 与内置 Playwright 脚本能力对 RuyiPage 环境不可用（RuyiPage 直启不挂 `firefoxOwner` sidecar）；Cookie 与页面自动化统一走 WebDriver BiDi（`ws.puppeteer` / `debug_port`）。

## 合并上游（`git merge/rebase`）必查契约点

每次合并上游更新后运行 `bun run typecheck && bun test`，并重点确认以下上游契约未发生破坏性变更：
- `Launcher`：`start`、`stop`、`active`、`certifiedActive`、`certifySurvivors`、`reconcileOrphans`、`profileDeletionBlocked`、`userDataDir`、`bidiPortRange`
- `ProfileStore`：`recordLaunch`、`clearLaunch`、`getBidiPort`、`setBidiPort`、`bidiPortsExcept`、`getLaunch`、`listLaunches`、`getProfile`、`isTrashed`、`hasCaseVariant`、`upsertProfile`
- 辅助模块：`buildNewProfile` / `generateId`（`create.ts`）、`startProxyRelay`（`proxy-relay.ts`）、`allocatePort`（`ports.ts`）、`server.ts` 中 `firefoxConnectFields` 在无 `firefoxOwner` 时仍走 `store.getBidiPort` 分支
