/**
 * Standalone single-page UI for RuyiPage fingerprint read-only inspection and
 * one-click regeneration, served at `GET /ruyipage-fp`. Zero external CDN
 * assets; all dynamic values are escaped via `escHtml` / `textContent`.
 */
export function renderRuyipageFpPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RuyiPage 指纹查看器 · AliasMode</title>
<style>
  :root {
    --bg: #f4f6f9;
    --panel: #ffffff;
    --panel-alt: #f8fafc;
    --border: #dfe5ec;
    --border-strong: #c6d0dc;
    --text: #182230;
    --muted: #5d6b7c;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --accent-soft: #eff6ff;
    --green: #16a34a;
    --green-soft: #ecfdf3;
    --amber: #b45309;
    --amber-soft: #fffbeb;
    --danger: #dc2626;
    --danger-soft: #fef2f2;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); font-size: 13px; }
  .app { display: grid; grid-template-columns: 310px 1fr; height: 100vh; overflow: hidden; }
  .sidebar { background: var(--panel); border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
  .side-head { padding: 14px 14px 10px; border-bottom: 1px solid var(--border); }
  .side-title { font-size: 15px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
  .side-title span.sub { font-size: 11px; font-weight: 600; color: var(--accent); background: var(--accent-soft); padding: 2px 7px; border-radius: 999px; }
  .side-controls { display: flex; gap: 6px; margin-bottom: 8px; }
  .side-controls input[type="text"] { flex: 1; min-width: 0; }
  .side-toggle { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); cursor: pointer; user-select: none; }
  .profile-list { flex: 1; overflow-y: auto; padding: 8px; }
  .profile-card { padding: 10px; border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; cursor: pointer; background: var(--panel); transition: border-color .12s, background .12s; }
  .profile-card:hover { border-color: var(--border-strong); background: var(--panel-alt); }
  .profile-card.active { border-color: var(--accent); background: var(--accent-soft); }
  .profile-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .profile-name { font-weight: 600; display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #cbd5e1; flex-shrink: 0; }
  .dot.running { background: var(--green); box-shadow: 0 0 0 3px rgba(22,163,74,.18); }
  .profile-id { font-family: var(--mono); font-size: 11px; color: var(--muted); }
  .meta-line { margin-top: 5px; font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .tag { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--panel-alt); border: 1px solid var(--border); color: var(--muted); font-family: var(--mono); }
  .tag.group { font-family: var(--sans); color: #334155; }
  .tag.non-ruyi { background: var(--amber-soft); border-color: #fde68a; color: var(--amber); font-family: var(--sans); }
  .tag.canvas-off { background: #f1f5f9; color: #475569; }
  .main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .topbar { background: var(--panel); border-bottom: 1px solid var(--border); padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .top-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
  .top-name { font-size: 16px; font-weight: 700; }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-alt); color: var(--muted); }
  .badge.running { background: var(--green-soft); border-color: #bbf7d0; color: var(--green); }
  .badge.ff { background: var(--accent-soft); border-color: #bfdbfe; color: var(--accent); font-family: var(--mono); }
  .badge.readonly { background: #f1f5f9; border-color: #cbd5e1; color: #475569; }
  .top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .tabs { background: var(--panel); border-bottom: 1px solid var(--border); padding: 0 18px; display: flex; gap: 2px; }
  .tab-btn { border: none; background: transparent; padding: 10px 14px; font-size: 13px; font-weight: 600; color: var(--muted); cursor: pointer; border-bottom: 2px solid transparent; }
  .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }
  .content { flex: 1; overflow-y: auto; padding: 16px 18px 28px; }
  .banner { padding: 10px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 12px; line-height: 1.5; border: 1px solid var(--border); display: none; }
  .banner.show { display: block; }
  .banner.ok { background: var(--green-soft); border-color: #bbf7d0; color: #166534; }
  .banner.warn { background: var(--amber-soft); border-color: #fde68a; color: #92400e; }
  .banner.err { background: var(--danger-soft); border-color: #fecaca; color: #991b1b; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
  .card h3 { margin: 0 0 12px; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; gap: 8px; color: #0f172a; }
  .card h3 .hint { font-size: 11px; font-weight: 400; color: var(--muted); }
  .summary-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .summary-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .summary-box { background: var(--panel-alt); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; min-width: 0; }
  .summary-box.full { grid-column: 1 / -1; }
  .summary-box .k { font-size: 11px; color: var(--muted); margin-bottom: 3px; }
  .summary-box .v { font-size: 12px; font-family: var(--mono); word-break: break-all; color: var(--text); }
  .summary-box .v.muted { color: var(--muted); }
  .field { display: flex; flex-direction: column; gap: 4px; min-width: 0; margin-top: 10px; }
  .field label { font-size: 12px; font-weight: 600; color: #334155; }
  .inline-row { display: flex; gap: 6px; align-items: center; }
  .inline-row > input { flex: 1; min-width: 0; }
  input[type="text"], input[type="number"], select, textarea {
    width: 100%; border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 9px; font-size: 12px; font-family: var(--sans); color: var(--text); background: #fff; outline: none;
  }
  input[type="text"]:focus, input[type="number"]:focus, select:focus, textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(37,99,235,.12); }
  .mono { font-family: var(--mono); }
  button {
    border: 1px solid var(--border-strong); background: #fff; color: var(--text); border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
  }
  button:hover:not(:disabled) { background: var(--panel-alt); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover:not(:disabled) { background: var(--accent-hover); }
  button.warn { background: var(--amber-soft); border-color: #f59e0b; color: #92400e; }
  button.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
  button.sm { padding: 4px 8px; font-size: 11px; }
  details { border: 1px solid var(--border); border-radius: 6px; background: var(--panel-alt); margin-top: 10px; }
  details summary { padding: 8px 10px; cursor: pointer; font-size: 12px; font-weight: 600; color: #334155; }
  .kv-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .kv-table th, .kv-table td { border-top: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
  .kv-table th { font-family: var(--mono); font-size: 11px; width: 38%; color: #334155; word-break: break-all; }
  .kv-table td { font-family: var(--mono); font-size: 11px; word-break: break-all; color: #0f172a; }
  .raw-area { min-height: 460px; font-family: var(--mono); font-size: 12px; line-height: 1.5; resize: vertical; background: #f8fafc; color: #1e293b; }
  .help { font-size: 11px; color: var(--muted); line-height: 1.45; }
  .empty { text-align: center; padding: 48px 20px; color: var(--muted); }
  .hidden { display: none !important; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.42); display: flex; align-items: center; justify-content: center; z-index: 50; }
  .modal { background: #fff; border-radius: 10px; width: 440px; max-width: 92vw; padding: 18px; box-shadow: 0 20px 45px rgba(15,23,42,.22); border: 1px solid var(--border); }
  .modal h4 { margin: 0 0 10px; font-size: 15px; }
  .modal p { margin: 0 0 12px; font-size: 12px; color: #334155; line-height: 1.55; }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
  .checkbox-line { display: flex; align-items: center; gap: 8px; font-size: 12px; margin: 8px 0; cursor: pointer; }
  .override-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 10px; }
  .override-grid .full { grid-column: 1 / -1; }
  @media (max-width: 900px) {
    .app { grid-template-columns: 1fr; height: auto; min-height: 100vh; }
    .sidebar { max-height: 42vh; border-right: none; border-bottom: 1px solid var(--border); }
    .summary-grid, .summary-grid.cols-2 { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="side-head">
      <div class="side-title">
        <span>RuyiPage 指纹查看</span>
        <span class="sub">只读</span>
      </div>
      <div class="side-controls">
        <input type="text" id="searchInput" placeholder="搜索名称 / ID / 分组" />
        <button id="refreshListBtn" class="sm" title="刷新列表">刷新</button>
      </div>
      <label class="side-toggle">
        <input type="checkbox" id="showAllToggle" />
        <span>显示非 RuyiPage 环境</span>
      </label>
    </div>
    <div class="profile-list" id="profileList"></div>
  </aside>

  <main class="main">
    <header class="topbar">
      <div class="top-left" id="topMeta">
        <span class="top-name">请选择左侧环境</span>
      </div>
      <div class="top-actions" id="topActions">
        <button id="restartBtn" class="warn hidden">重启浏览器生效</button>
        <button id="regenBtn" class="primary" disabled>一键重生成</button>
      </div>
    </header>

    <div class="tabs">
      <button class="tab-btn active" data-tab="overview" id="tabOverview">指纹概览（只读）</button>
      <button class="tab-btn" data-tab="raw" id="tabRaw">原始 fpfile.txt（只读）</button>
    </div>

    <div class="content">
      <div class="banner" id="banner"></div>

      <div id="emptyState" class="empty">
        在左侧选择一个 RuyiPage 环境以查看指纹快照（<code>fpfile.txt</code> 只读不可手改，如需更换请使用「一键重生成」）。
      </div>

      <div id="nonRuyiState" class="empty hidden">
        该环境不是 RuyiPage Firefox 环境（缺少 <code>fpfile.txt</code>），本工具仅支持查看列表，不会创建或转换非 RuyiPage 环境。
      </div>

      <div id="overviewPane" class="hidden">
        <section class="card">
          <h3>基础与仿真 <span class="hint">来自生成器快照与 ruyipage-meta.json（只读）</span></h3>
          <div class="summary-grid" id="basicSummary"></div>
        </section>

        <section class="card">
          <h3>Canvas / Audio / 网络与地理 <span class="hint">只读</span></h3>
          <div class="summary-grid" id="privacySummary"></div>
        </section>

        <section class="card">
          <h3>WebGL / 字体 / 语音 <span class="hint">成套生成以保持一致性，如需变更请点击“一键重生成”</span></h3>
          <div class="summary-grid" id="hwSummary"></div>
          <details>
            <summary id="hwDetailsSummary">展开全部细项（0 项）</summary>
            <table class="kv-table" id="hwTable"></table>
          </details>
        </section>

        <section class="card">
          <h3>其它内核键 <span class="hint" id="otherKeysHint">0 项</span></h3>
          <div id="otherKeysWrap"></div>
        </section>
      </div>

      <div id="rawPane" class="hidden">
        <section class="card">
          <h3>
            <span>原始 fpfile.txt <span class="hint" id="rawMetaHint">只读快照</span></span>
            <button type="button" class="sm" id="copyRawBtn">复制全文</button>
          </h3>
          <textarea id="rawTextarea" class="raw-area" readonly spellcheck="false"></textarea>
          <p class="help" style="margin:8px 0 0;">
            为保证跨字段指纹一致性，<code>fpfile.txt</code> 仅允许通过顶部「一键重生成」整套替换，不支持手工修改。
          </p>
        </section>
      </div>
    </div>
  </main>
</div>

<div class="modal-backdrop hidden" id="regenModal">
  <div class="modal">
    <h4>一键重生成智能指纹</h4>
    <p>将使用全新随机种子调用 RuyiPage 生成器成套重建当前环境的 <code>fpfile.txt</code>。此操作不可撤销。</p>
    <label class="checkbox-line">
      <input type="checkbox" id="regenKeepGeo" checked />
      <span>保留当前时区 / 语言 / 分辨率</span>
    </label>
    <div class="field">
      <label>canvas.mode</label>
      <select id="regenCanvasMode" class="mono">
        <option value="pixel">pixel（默认像素噪声）</option>
        <option value="off">off（关闭噪声）</option>
      </select>
    </div>
    <details>
      <summary>高级覆盖（可选，留空按上面选项处理）</summary>
      <div class="override-grid">
        <div class="field" style="margin-top:0;">
          <label>时区（IANA）</label>
          <input type="text" id="regenTimezone" class="mono" placeholder="如 Asia/Shanghai" />
        </div>
        <div class="field" style="margin-top:0;">
          <label>主语言（BCP-47）</label>
          <input type="text" id="regenLanguage" class="mono" placeholder="如 zh-CN" />
        </div>
        <div class="field full" style="margin-top:0;">
          <label>屏幕分辨率（宽 × 高）</label>
          <div class="inline-row">
            <input type="number" id="regenWidth" min="320" max="16384" placeholder="宽" />
            <span>×</span>
            <input type="number" id="regenHeight" min="200" max="16384" placeholder="高" />
          </div>
        </div>
      </div>
    </details>
    <div class="modal-actions">
      <button id="regenCancelBtn">取消</button>
      <button id="regenConfirmBtn" class="primary">确认重生成</button>
    </div>
  </div>
</div>

<div class="modal-backdrop hidden" id="restartModal">
  <div class="modal">
    <h4>重启浏览器使指纹生效</h4>
    <p><strong>警告：</strong>若 <code>crawler</code> 正在该环境执行任务，重启将立即中断任务。将依次调用 <code>/api/v1/browser/stop</code> 与 <code>/api/v1/browser/start</code>，若停止失败将中止重启。</p>
    <div class="modal-actions">
      <button id="restartCancelBtn">取消</button>
      <button id="restartConfirmBtn" class="danger">确认重启</button>
    </div>
  </div>
</div>

<script>
(() => {
  const BASIC_KEYS = new Set(["timezone", "language", "useragent", "hardwareConcurrency", "touch.maxTouchPoints"]);
  const PRIVACY_KEYS = new Set([
    "canvas.mode", "canvas.seed", "canvas.strength", "canvas.preserveAlpha", "canvas.preserveWhitePoint", "canvas.pngMetadata",
    "audio.seed", "webrtc.ice_proxy_only",
    "geolocation.enabled", "geolocation.latitude", "geolocation.longitude", "geolocation.accuracy",
    "geolocation.altitude", "geolocation.altitudeAccuracy", "geolocation.heading", "geolocation.speed"
  ]);
  const HW_PREFIXES = ["webgl.", "webgl2.", "fonts.", "font_system", "speech."];

  const state = {
    profiles: [],
    selectedId: "",
    detail: null,
    activeTab: "overview",
  };

  const $ = (id) => document.getElementById(id);

  function escHtml(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showBanner(kind, msg) {
    const el = $("banner");
    el.className = "banner show " + kind;
    el.textContent = msg;
  }

  function clearBanner() {
    const el = $("banner");
    el.className = "banner";
    el.textContent = "";
  }

  function isHwKey(k) {
    return HW_PREFIXES.some((p) => p.endsWith(".") ? k.startsWith(p) : k === p);
  }

  function summaryBox(label, value, full) {
    const text = value === undefined || value === null || value === "" ? "-" : String(value);
    const muted = text === "-" ? " muted" : "";
    return '<div class="summary-box' + (full ? " full" : "") + '"><div class="k">' + escHtml(label) + '</div><div class="v' + muted + '">' + escHtml(text) + '</div></div>';
  }

  async function apiGet(url) {
    const res = await fetch(url, { cache: "no-store" });
    return await res.json();
  }

  async function apiPost(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return await res.json();
  }

  function syncUrlUserId(id) {
    const url = new URL(location.href);
    if (id) url.searchParams.set("user_id", id);
    else url.searchParams.delete("user_id");
    history.replaceState(null, "", url.toString());
  }

  function renderProfileList() {
    const q = $("searchInput").value.trim().toLowerCase();
    const wrap = $("profileList");
    const filtered = state.profiles.filter((p) => {
      if (!q) return true;
      return (
        String(p.name || "").toLowerCase().includes(q) ||
        String(p.user_id || "").toLowerCase().includes(q) ||
        String(p.group || "").toLowerCase().includes(q)
      );
    });
    if (filtered.length === 0) {
      wrap.innerHTML = '<div class="empty" style="padding:24px 8px;">无匹配环境</div>';
      return;
    }
    wrap.innerHTML = filtered.map((p) => {
      const active = p.user_id === state.selectedId ? " active" : "";
      const dotCls = p.running ? "dot running" : "dot";
      const canvasCls = p.canvas_mode === "off" ? "tag canvas-off" : "tag";
      return (
        '<div class="profile-card' + active + '" data-id="' + escHtml(p.user_id) + '">' +
          '<div class="profile-row">' +
            '<div class="profile-name"><span class="' + dotCls + '"></span>' + escHtml(p.name || p.user_id) + '</div>' +
            '<span class="profile-id">' + escHtml(p.user_id) + '</span>' +
          '</div>' +
          '<div class="meta-line">' + escHtml(p.proxy_summary || "无代理") + '</div>' +
          '<div class="tags">' +
            (p.group ? '<span class="tag group">' + escHtml(p.group) + '</span>' : '') +
            '<span class="tag">' + escHtml(p.screen || "-") + '</span>' +
            (p.is_ruyipage
              ? (p.canvas_mode ? '<span class="' + canvasCls + '">canvas:' + escHtml(p.canvas_mode) + '</span>' : '')
              : '<span class="tag non-ruyi">非 RuyiPage</span>') +
          '</div>' +
        '</div>'
      );
    }).join("");

    wrap.querySelectorAll(".profile-card").forEach((el) => {
      el.addEventListener("click", () => {
        const id = el.getAttribute("data-id") || "";
        selectProfile(id);
      });
    });
  }

  async function loadProfiles(preferredId, skipSelect) {
    const all = $("showAllToggle").checked ? "?all=1" : "";
    try {
      const json = await apiGet("/api/v1/ruyipage/profiles" + all);
      if (json.code !== 0) {
        showBanner("err", "加载列表失败：" + (json.msg || "unknown"));
        return;
      }
      state.profiles = Array.isArray(json.data?.list) ? json.data.list : [];
      renderProfileList();
      if (skipSelect) return;
      const targetId = preferredId || state.selectedId || "";
      if (targetId && state.profiles.some((p) => p.user_id === targetId)) {
        await selectProfile(targetId, true);
      } else if (!state.selectedId && state.profiles.length > 0) {
        const firstRuyi = state.profiles.find((p) => p.is_ruyipage);
        if (firstRuyi) await selectProfile(firstRuyi.user_id, true);
      }
    } catch (err) {
      showBanner("err", "加载列表异常：" + String(err));
    }
  }

  function updateTopBar(item, detail, restartRequired) {
    const topMeta = $("topMeta");
    if (!item && !detail) {
      topMeta.innerHTML = '<span class="top-name">请选择左侧环境</span>';
      $("regenBtn").disabled = true;
      $("restartBtn").classList.add("hidden");
      return;
    }
    const name = (detail && detail.name) || (item && item.name) || "";
    const id = (detail && detail.user_id) || (item && item.user_id) || "";
    const running = detail ? !!detail.running : !!(item && item.running);
    const ffMajor = detail && detail.firefox_major ? "FF " + detail.firefox_major : "";
    const proxyText = (detail && detail.proxy_summary) || (item && item.proxy_summary) || "无代理";
    topMeta.innerHTML =
      '<span class="top-name">' + escHtml(name) + '</span>' +
      '<span class="badge mono">' + escHtml(id) + '</span>' +
      '<span class="badge ' + (running ? "running" : "") + '">' + (running ? "运行中" : "未启动") + '</span>' +
      (ffMajor ? '<span class="badge ff">' + escHtml(ffMajor) + '</span>' : '') +
      '<span class="badge mono">' + escHtml(proxyText) + '</span>' +
      '<span class="badge readonly">fpfile 只读</span>';

    const editable = !!detail;
    $("regenBtn").disabled = !editable;
    if (editable && (running || restartRequired)) {
      $("restartBtn").classList.remove("hidden");
    } else {
      $("restartBtn").classList.add("hidden");
    }
  }

  function renderDetail(detail, restartRequired) {
    state.detail = detail;
    const emu = detail.emulation || {};
    const fp = detail.fp_map || {};

    $("emptyState").classList.add("hidden");
    $("nonRuyiState").classList.add("hidden");
    updateTopBar(state.profiles.find((p) => p.user_id === detail.user_id), detail, !!restartRequired);

    const screenText = (emu.screen_width && emu.screen_height) ? emu.screen_width + " × " + emu.screen_height : "-";
    $("basicSummary").innerHTML =
      summaryBox("屏幕尺寸（BiDi）", screenText) +
      summaryBox("时区（timezone）", emu.timezone || fp.timezone) +
      summaryBox("主语言（locale）", emu.language) +
      summaryBox("fpfile 语言列表", fp.language) +
      summaryBox("CPU 核心数", fp.hardwareConcurrency) +
      summaryBox("触控点数", fp["touch.maxTouchPoints"]) +
      summaryBox("Accept-Language（BiDi）", emu.accept_language, true) +
      summaryBox("User-Agent", fp.useragent, true);

    const geoOn = emu["geolocation.enabled"] === true || fp["geolocation.enabled"] === "true";
    const geoText = geoOn
      ? "开启 (" + (emu["geolocation.latitude"] ?? fp["geolocation.latitude"] ?? "?") + ", " + (emu["geolocation.longitude"] ?? fp["geolocation.longitude"] ?? "?") + ")"
      : "关闭";
    $("privacySummary").innerHTML =
      summaryBox("canvas.mode", fp["canvas.mode"]) +
      summaryBox("canvas.seed", fp["canvas.seed"]) +
      summaryBox("canvas.strength", fp["canvas.strength"]) +
      summaryBox("canvas.preserveAlpha / WhitePoint / pngMetadata", [
        fp["canvas.preserveAlpha"] || "-",
        fp["canvas.preserveWhitePoint"] || "-",
        fp["canvas.pngMetadata"] || "-"
      ].join(" / ")) +
      summaryBox("audio.seed", fp["audio.seed"]) +
      summaryBox("webrtc.ice_proxy_only", fp["webrtc.ice_proxy_only"]) +
      summaryBox("地理位置（geolocation）", geoText);

    const renderer = fp["webgl.unmasked_renderer"] || fp["webgl.renderer"] || "-";
    const vendor = fp["webgl.unmasked_vendor"] || fp["webgl.vendor"] || "-";
    const fontSys = fp["font_system"] || "-";
    const fontCount = fp["fonts.whitelist"] ? fp["fonts.whitelist"].split("|").filter(Boolean).length : 0;
    const voice = fp["speech.voices.default.name"] || "-";
    $("hwSummary").innerHTML =
      summaryBox("WebGL Vendor / Renderer", vendor + " / " + renderer) +
      summaryBox("字体体系", fontSys + " (" + fontCount + " 项)") +
      summaryBox("默认语音", voice);

    const hwEntries = Object.entries(fp).filter(([k]) => isHwKey(k)).sort((a, b) => a[0].localeCompare(b[0]));
    $("hwDetailsSummary").textContent = "展开全部细项（" + hwEntries.length + " 项）";
    $("hwTable").innerHTML = hwEntries.map(([k, v]) =>
      '<tr><th>' + escHtml(k) + '</th><td>' + escHtml(v) + '</td></tr>'
    ).join("");

    const otherEntries = Object.entries(fp)
      .filter(([k]) => !BASIC_KEYS.has(k) && !PRIVACY_KEYS.has(k) && !isHwKey(k))
      .sort((a, b) => a[0].localeCompare(b[0]));
    $("otherKeysHint").textContent = otherEntries.length + " 项";
    $("otherKeysWrap").innerHTML = otherEntries.length === 0
      ? '<div class="help">暂无其它内核键。</div>'
      : '<table class="kv-table">' + otherEntries.map(([k, v]) =>
          '<tr><th>' + escHtml(k) + '</th><td>' + escHtml(v) + '</td></tr>'
        ).join("") + '</table>';

    $("rawTextarea").value = detail.raw_fpfile || "";
    $("rawMetaHint").textContent = "只读快照 · 共 " + (detail.key_count ?? Object.keys(fp).length) + " 个键";
    applyActiveTab();
  }

  function applyActiveTab() {
    const hasDetail = !!state.detail;
    $("tabOverview").classList.toggle("active", state.activeTab === "overview");
    $("tabRaw").classList.toggle("active", state.activeTab === "raw");
    $("overviewPane").classList.toggle("hidden", !hasDetail || state.activeTab !== "overview");
    $("rawPane").classList.toggle("hidden", !hasDetail || state.activeTab !== "raw");
  }

  async function selectProfile(id, skipClearBanner) {
    if (!skipClearBanner) clearBanner();
    state.selectedId = id;
    syncUrlUserId(id);
    renderProfileList();
    const item = state.profiles.find((p) => p.user_id === id);
    if (!item || !item.is_ruyipage) {
      state.detail = null;
      $("emptyState").classList.add("hidden");
      $("nonRuyiState").classList.toggle("hidden", !item);
      $("overviewPane").classList.add("hidden");
      $("rawPane").classList.add("hidden");
      updateTopBar(item, null, false);
      return;
    }
    try {
      const json = await apiGet("/api/v1/ruyipage/fingerprint?user_id=" + encodeURIComponent(id));
      if (json.code !== 0) {
        state.detail = null;
        $("overviewPane").classList.add("hidden");
        $("rawPane").classList.add("hidden");
        $("nonRuyiState").classList.remove("hidden");
        updateTopBar(item, null, false);
        showBanner("err", "读取指纹失败：" + (json.msg || "unknown"));
        return;
      }
      renderDetail(json.data, false);
    } catch (err) {
      showBanner("err", "读取指纹异常：" + String(err));
    }
  }

  async function handleCopyRaw() {
    const text = $("rawTextarea").value;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showBanner("ok", "已复制 fpfile.txt 全文到剪贴板。");
    } catch {
      $("rawTextarea").select();
      document.execCommand("copy");
      showBanner("ok", "已选中并尝试复制 fpfile.txt 全文。");
    }
  }

  async function handleRegenerate() {
    if (!state.detail) return;
    const id = state.detail.user_id;
    const payload = {
      user_id: id,
      keep_geo_locale: $("regenKeepGeo").checked,
      canvas_mode: $("regenCanvasMode").value,
    };
    const tz = $("regenTimezone").value.trim();
    const lang = $("regenLanguage").value.trim();
    const rw = $("regenWidth").value.trim();
    const rh = $("regenHeight").value.trim();
    if (tz) payload.timezone = tz;
    if (lang) payload.language = lang;
    if (rw) payload.screen_width = Number(rw);
    if (rh) payload.screen_height = Number(rh);

    $("regenModal").classList.add("hidden");
    $("regenBtn").disabled = true;
    clearBanner();
    try {
      const json = await apiPost("/api/v1/ruyipage/fingerprint/regenerate", payload);
      if (json.code !== 0) {
        showBanner("err", "重生成失败：" + (json.msg || "unknown"));
        return;
      }
      const merged = Object.assign({}, state.detail, {
        running: json.data.running,
        emulation: json.data.emulation,
        fp_map: json.data.fp_map,
        raw_fpfile: json.data.raw_fpfile,
        key_count: Object.keys(json.data.fp_map || {}).length,
      });
      renderDetail(merged, json.data.restart_required);
      await loadProfiles(id, true);
      const warns = Array.isArray(json.data.warnings) && json.data.warnings.length
        ? "（提示：" + json.data.warnings.join("；") + "）"
        : "";
      if (json.data.restart_required) {
        showBanner("warn", "已重生成（种子：" + json.data.seed_used + "）。运行中的浏览器需重启后生效。" + warns);
      } else {
        showBanner("ok", "已重生成新指纹（种子：" + json.data.seed_used + "）。" + warns);
      }
    } catch (err) {
      showBanner("err", "重生成异常：" + String(err));
    } finally {
      $("regenBtn").disabled = !state.detail;
    }
  }

  async function handleRestart() {
    if (!state.detail) return;
    const id = state.detail.user_id;
    $("restartModal").classList.add("hidden");
    $("restartBtn").disabled = true;
    clearBanner();
    try {
      const stopJson = await apiGet("/api/v1/browser/stop?user_id=" + encodeURIComponent(id));
      if (stopJson.code !== 0) {
        showBanner("err", "停止浏览器失败，已中止重启：" + (stopJson.msg || "unknown"));
        return;
      }
      const startJson = await apiGet("/api/v1/browser/start?user_id=" + encodeURIComponent(id));
      if (startJson.code !== 0) {
        showBanner("err", "浏览器已停止，但重新启动失败：" + (startJson.msg || "unknown"));
        await selectProfile(id, true);
        return;
      }
      await loadProfiles(id);
      showBanner("ok", "浏览器已重启，新指纹已生效。");
    } catch (err) {
      showBanner("err", "重启流程异常：" + String(err));
    } finally {
      $("restartBtn").disabled = false;
    }
  }

  // Event bindings
  $("searchInput").addEventListener("input", renderProfileList);
  $("refreshListBtn").addEventListener("click", () => loadProfiles(state.selectedId));
  $("showAllToggle").addEventListener("change", () => loadProfiles(state.selectedId));
  $("tabOverview").addEventListener("click", () => { state.activeTab = "overview"; applyActiveTab(); });
  $("tabRaw").addEventListener("click", () => { state.activeTab = "raw"; applyActiveTab(); });
  $("copyRawBtn").addEventListener("click", handleCopyRaw);

  $("regenBtn").addEventListener("click", () => {
    if (!state.detail) return;
    const curMode = state.detail.fp_map && state.detail.fp_map["canvas.mode"] === "off" ? "off" : "pixel";
    $("regenCanvasMode").value = curMode;
    $("regenTimezone").value = "";
    $("regenLanguage").value = "";
    $("regenWidth").value = "";
    $("regenHeight").value = "";
    $("regenModal").classList.remove("hidden");
  });
  $("regenCancelBtn").addEventListener("click", () => $("regenModal").classList.add("hidden"));
  $("regenConfirmBtn").addEventListener("click", handleRegenerate);

  $("restartBtn").addEventListener("click", () => {
    if (!state.detail) return;
    $("restartModal").classList.remove("hidden");
  });
  $("restartCancelBtn").addEventListener("click", () => $("restartModal").classList.add("hidden"));
  $("restartConfirmBtn").addEventListener("click", handleRestart);

  const initUserId = new URLSearchParams(location.search).get("user_id") || "";
  loadProfiles(initUserId);
})();
</script>
</body>
</html>
`;
}
