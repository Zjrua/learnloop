/** 浅色低饱和莫兰迪本地 Web 工作台（零 CDN、零外部脚本、单页自包含 HTML/CSS/JS）。
 *
 * 视觉纪律：
 * - 背景 #F5F5F3 · 卡片 #FFFFFF · 边框 #D8D5CE
 * - done 鼠尾草绿 #6B8E78 · learning 雾霾蓝 #5B7C99 · due/unavailable 琥珀灰 #C89D7C
 * 三栏布局：左栏（今日计划/四线进度/复习/节奏/盲区）· 中栏（交互式 SVG 依赖图 + 历史时间轴滑块）· 右栏（原子检视/保存即验）。
 */

export function renderWorkbenchHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LearnLoop 工作台</title>
  <style>
    :root {
      --bg: #F5F5F3;
      --surface: #FFFFFF;
      --surface-soft: #F9F8F5;
      --surface-hover: #EFECE6;
      --border: #D8D5CE;
      --border-soft: #E8E5DE;
      --text: #2F3330;
      --text-muted: #6E726E;
      --done: #6B8E78;
      --done-soft: #E9F1EC;
      --learning: #5B7C99;
      --learning-soft: #E8EFF5;
      --due: #C89D7C;
      --due-soft: #F7EFE8;
      --ready: #8C9A9E;
      --ready-soft: #EFF2F3;
      --locked: #B9B6AE;
      --locked-soft: #F1F0EC;
      --danger: #B86B6B;
      --danger-soft: #F7EAEA;
      --radius: 10px;
      --shadow: 0 1px 3px rgba(47, 51, 48, 0.06);
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }

    header.topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 16px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 15px;
      letter-spacing: 0.2px;
    }

    .brand-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--done);
      box-shadow: 0 0 0 3px var(--done-soft);
    }

    .brand-sub {
      font-size: 11px;
      font-weight: 400;
      color: var(--text-muted);
      padding: 2px 7px;
      border: 1px solid var(--border);
      border-radius: 999px;
      background: var(--surface-soft);
    }

    .top-pills {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      font-size: 12px;
      color: var(--text);
    }

    .pill .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .dot-done { background: var(--done); }
    .dot-learning { background: var(--learning); }
    .dot-ready { background: var(--ready); }
    .dot-locked { background: var(--locked); }
    .dot-due { background: var(--due); }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 12px;
      font-family: inherit;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }

    .btn:hover:not(:disabled) {
      background: var(--surface-hover);
      border-color: #C4C0B7;
    }

    .btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--done);
      border-color: var(--done);
      color: #FFFFFF;
    }

    .btn-primary:hover:not(:disabled) {
      background: #5E7F6B;
      border-color: #5E7F6B;
    }

    .btn-accent {
      background: var(--learning);
      border-color: var(--learning);
      color: #FFFFFF;
    }

    .btn-accent:hover:not(:disabled) {
      background: #4E6D88;
      border-color: #4E6D88;
    }

    .btn-active {
      background: var(--learning-soft);
      border-color: var(--learning);
      color: var(--learning);
      font-weight: 600;
    }

    main.workspace {
      display: grid;
      grid-template-columns: 295px 1fr 370px;
      gap: 12px;
      padding: 12px;
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }

    @media (max-width: 1120px) {
      main.workspace {
        grid-template-columns: 260px 1fr 320px;
      }
    }

    @media (max-width: 900px) {
      .app { height: auto; overflow: auto; }
      main.workspace {
        grid-template-columns: 1fr;
        overflow: visible;
      }
    }

    .panel {
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-height: 0;
      overflow-y: auto;
      padding-right: 2px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px;
      box-shadow: var(--shadow);
    }

    .card-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin: 0 0 8px 0;
      font-size: 12px;
      font-weight: 600;
      color: var(--text-muted);
      letter-spacing: 0.3px;
    }

    .chip-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: var(--text);
      font-size: 12px;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
      max-width: 100%;
    }

    .chip:hover {
      background: var(--surface-hover);
      border-color: #BEB9AF;
    }

    .chip-due {
      background: var(--due-soft);
      border-color: var(--due);
      color: #825D3F;
    }

    .chip-muted {
      cursor: default;
      color: var(--text-muted);
    }

    .line-row {
      margin-bottom: 8px;
    }

    .line-row:last-child { margin-bottom: 0; }

    .line-meta {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      font-size: 12px;
      margin-bottom: 4px;
    }

    .line-name {
      font-weight: 600;
      cursor: pointer;
    }

    .line-name:hover { color: var(--learning); }

    .bar-track {
      height: 7px;
      border-radius: 999px;
      background: var(--locked-soft);
      border: 1px solid var(--border-soft);
      overflow: hidden;
      display: flex;
    }

    .bar-done { background: var(--done); height: 100%; }
    .bar-learning { background: var(--learning); height: 100%; }

    .list-item {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 7px;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    .list-item:hover {
      background: var(--surface-hover);
      border-color: var(--border-soft);
    }

    .list-item + .list-item { margin-top: 4px; }

    .muted { color: var(--text-muted); font-size: 12px; }
    .mono { font-family: var(--font-mono); font-size: 11.5px; }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: var(--text-muted);
      white-space: nowrap;
    }

    .badge-done { background: var(--done-soft); border-color: var(--done); color: #446550; }
    .badge-learning { background: var(--learning-soft); border-color: var(--learning); color: #3D5B75; }
    .badge-ready { background: var(--ready-soft); border-color: var(--ready); color: #4E5E63; }
    .badge-locked { background: var(--locked-soft); border-color: var(--locked); color: #74726C; }
    .badge-due { background: var(--due-soft); border-color: var(--due); color: #8A6040; }
    .badge-danger { background: var(--danger-soft); border-color: var(--danger); color: #8B4343; }

    /* Center Column: Graph + Timeline */
    .center-col {
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-height: 0;
      overflow: hidden;
    }

    .graph-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding: 9px 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      flex-shrink: 0;
    }

    .filter-group {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .filter-btn {
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: var(--text-muted);
      font-size: 11.5px;
      cursor: pointer;
    }

    .filter-btn.active {
      background: var(--learning-soft);
      border-color: var(--learning);
      color: #36526A;
      font-weight: 600;
    }

    .search-input {
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      color: var(--text);
      font-size: 12px;
      width: 150px;
      outline: none;
    }

    .search-input:focus {
      border-color: var(--learning);
      background: var(--surface);
    }

    .graph-stage {
      position: relative;
      flex: 1;
      min-height: 320px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      overflow: hidden;
      user-select: none;
    }

    .graph-stage svg {
      width: 100%;
      height: 100%;
      display: block;
      cursor: grab;
    }

    .graph-stage svg.dragging { cursor: grabbing; }

    .graph-legend {
      position: absolute;
      top: 10px;
      right: 10px;
      display: flex;
      gap: 6px;
      background: rgba(255, 255, 255, 0.92);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 4px 8px;
      font-size: 11px;
      color: var(--text-muted);
    }

    .graph-zoom {
      position: absolute;
      bottom: 10px;
      right: 10px;
      display: flex;
      gap: 4px;
    }

    .timeline-bar {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 14px;
      box-shadow: var(--shadow);
      flex-shrink: 0;
    }

    .timeline-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }

    .timeline-controls {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    input[type="range"].scrubber {
      flex: 1;
      accent-color: var(--learning);
      cursor: pointer;
    }

    .timeline-banner {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 6px;
      background: var(--learning-soft);
      color: #36526A;
      font-size: 12px;
      font-weight: 500;
    }

    .timeline-banner.live {
      background: var(--done-soft);
      color: #446550;
    }

    /* Inspector */
    .inspector-empty {
      padding: 28px 16px;
      text-align: center;
      color: var(--text-muted);
    }

    .inspector-section {
      border-top: 1px solid var(--border-soft);
      padding-top: 10px;
      margin-top: 10px;
    }

    .prompt-box {
      background: var(--surface-soft);
      border: 1px solid var(--border-soft);
      border-radius: 8px;
      padding: 9px 10px;
      white-space: pre-wrap;
      font-size: 12.5px;
    }

    .verify-panel {
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .verify-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }

    .verify-output {
      background: #2D312E;
      color: #ECEBE6;
      border-radius: 7px;
      padding: 8px 10px;
      font-family: var(--font-mono);
      font-size: 11.5px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 170px;
      overflow-y: auto;
    }

    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 4px;
      border-top: 1px dashed var(--border);
    }

    .evidence-row {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 6px 8px;
      border-radius: 7px;
      border: 1px solid var(--border-soft);
      background: var(--surface-soft);
    }

    .evidence-row + .evidence-row { margin-top: 5px; }

    .md-preview {
      background: var(--surface-soft);
      border: 1px solid var(--border-soft);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12.5px;
      max-height: 300px;
      overflow-y: auto;
    }

    .md-preview h1, .md-preview h2, .md-preview h3 {
      margin: 8px 0 4px 0;
      font-size: 13.5px;
      color: var(--text);
    }

    .md-preview pre {
      background: #ECEAE4;
      padding: 8px;
      border-radius: 6px;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 11.5px;
    }

    .md-preview code {
      background: #ECEAE4;
      padding: 1px 4px;
      border-radius: 4px;
      font-family: var(--font-mono);
      font-size: 11.5px;
    }

    .md-preview blockquote {
      margin: 6px 0;
      padding: 4px 10px;
      border-left: 3px solid var(--done);
      color: var(--text-muted);
      background: var(--surface);
    }

    .kv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
      font-size: 12px;
    }

    .kv-box {
      background: var(--surface-soft);
      border: 1px solid var(--border-soft);
      border-radius: 7px;
      padding: 6px 8px;
    }

    .kv-label { font-size: 11px; color: var(--text-muted); }
    .kv-val { font-weight: 600; margin-top: 1px; }

    .sse-banner {
      padding: 6px 9px;
      border-radius: 7px;
      font-size: 12px;
      border: 1px solid var(--border);
    }

    .sse-pass { background: var(--done-soft); border-color: var(--done); color: #3D5E49; }
    .sse-fail { background: var(--danger-soft); border-color: var(--danger); color: #873E3E; }
    .sse-unavailable { background: var(--due-soft); border-color: var(--due); color: #825D3F; }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <span>LearnLoop 工作台</span>
        <span class="brand-sub" id="today-label">加载中…</span>
      </div>
      <div class="top-pills" id="top-counts"></div>
      <div class="top-pills">
        <span class="pill" id="watcher-pill" style="display:none;"></span>
        <button class="btn" id="refresh-btn" type="button">刷新数据</button>
      </div>
    </header>

    <main class="workspace">
      <aside class="panel" id="left-sidebar">
        <section class="card" id="plan-card">
          <div class="card-title"><span>今日两线计划</span><span class="muted" id="plan-lines-badge"></span></div>
          <div id="plan-body" class="muted">加载中…</div>
        </section>

        <section class="card">
          <div class="card-title"><span>四线进度</span><span class="muted">点击按线筛选</span></div>
          <div id="lines-progress" class="muted">加载中…</div>
        </section>

        <section class="card">
          <div class="card-title"><span>到期复习</span><span class="badge badge-due" id="due-count-badge">0</span></div>
          <div id="due-list" class="muted">暂无到期复习</div>
        </section>

        <section class="card">
          <div class="card-title"><span>主动节奏与指标</span><span class="badge" id="rhythm-mode-badge">observe</span></div>
          <div id="rhythm-body" class="muted">加载中…</div>
        </section>

        <section class="card">
          <div class="card-title"><span>盲区与兴趣信号</span><span class="badge" id="weakness-count-badge">0</span></div>
          <div id="interest-body" class="muted">暂无未消解盲区</div>
        </section>
      </aside>

      <section class="center-col">
        <div class="graph-toolbar">
          <div class="filter-group" id="line-filters"></div>
          <div class="filter-group" id="state-filters"></div>
          <div class="filter-group">
            <input class="search-input" id="search-input" type="search" placeholder="筛选 slug / 标题…" />
            <button class="btn" id="fit-graph-btn" type="button">居中</button>
          </div>
        </div>

        <div class="graph-stage" id="graph-stage">
          <svg id="graph-svg" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#C4C0B7"></path>
              </marker>
              <marker id="arrow-hi" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#5B7C99"></path>
              </marker>
            </defs>
            <g id="graph-viewport"></g>
          </svg>
          <div class="graph-legend">
            <span><span class="dot dot-done" style="display:inline-block;margin-right:3px;"></span>done</span>
            <span><span class="dot dot-learning" style="display:inline-block;margin-right:3px;"></span>learning</span>
            <span><span class="dot dot-ready" style="display:inline-block;margin-right:3px;"></span>ready</span>
            <span><span class="dot dot-locked" style="display:inline-block;margin-right:3px;"></span>locked</span>
            <span><span class="dot dot-due" style="display:inline-block;margin-right:3px;"></span>due</span>
          </div>
          <div class="graph-zoom">
            <button class="btn" id="zoom-out-btn" type="button" title="缩小">−</button>
            <button class="btn" id="zoom-in-btn" type="button" title="放大">+</button>
          </div>
        </div>

        <div class="timeline-bar">
          <div class="timeline-head">
            <div class="timeline-controls">
              <strong style="font-size:12px;">历史时间轴回放</strong>
              <span class="timeline-banner live" id="timeline-status">当前状态</span>
            </div>
            <div class="timeline-controls">
              <span class="muted" id="timeline-counts"></span>
              <select id="entry-select" class="btn" style="display:none;"></select>
              <button class="btn" id="timeline-reset-btn" type="button" style="display:none;">回到当前</button>
            </div>
          </div>
          <div class="timeline-controls">
            <span class="muted mono" id="timeline-start">—</span>
            <input type="range" class="scrubber" id="timeline-slider" min="0" max="0" value="0" disabled />
            <span class="muted mono" id="timeline-end">当前</span>
          </div>
        </div>
      </section>

      <aside class="panel" id="right-inspector">
        <section class="card" id="inspector-card">
          <div class="inspector-empty">点击左侧列表或中间依赖图中的任意原子查看详情、上下游依赖与本地代码验证。</div>
        </section>
      </aside>
    </main>
  </div>

  <script>
    (function () {
      const COLORS = {
        done: { fill: "#E9F1EC", stroke: "#6B8E78", text: "#385743", dot: "#6B8E78" },
        learning: { fill: "#E8EFF5", stroke: "#5B7C99", text: "#334F68", dot: "#5B7C99" },
        ready: { fill: "#FFFFFF", stroke: "#8C9A9E", text: "#2F3330", dot: "#8C9A9E" },
        locked: { fill: "#F3F2EE", stroke: "#D8D5CE", text: "#8A8882", dot: "#B9B6AE" }
      };

      const state = {
        overview: null,
        graph: null,
        timeline: null,
        timelineStates: null,
        timelineLabel: null,
        selectedSlug: null,
        selectedAtom: null,
        filterLine: "all",
        filterState: "all",
        search: "",
        watching: null,
        lastVerifyBySlug: {},
        view: { x: 24, y: 24, scale: 1 },
        dragging: false,
        dragStart: { x: 0, y: 0, vx: 0, vy: 0 }
      };

      function esc(str) {
        return String(str ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      async function apiGet(path) {
        const res = await fetch(path, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        return data;
      }

      async function apiPost(path, body) {
        const res = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body || {})
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        return data;
      }

      function renderMarkdown(md) {
        const safe = esc(md || "");
        const blocks = safe.split(/\\\`\\\`\\\`[\\w-]*\\n([\\s\\S]*?)\\\`\\\`\\\`/g);
        let html = "";
        for (let i = 0; i < blocks.length; i++) {
          if (i % 2 === 1) {
            html += "<pre><code>" + blocks[i] + "</code></pre>";
            continue;
          }
          const lines = blocks[i].split(/\\r?\\n/);
          let inList = false;
          for (const rawLine of lines) {
            const line = rawLine.trimEnd();
            if (/^#{1,3}\\s+/.test(line)) {
              if (inList) { html += "</ul>"; inList = false; }
              const level = line.match(/^(#{1,3})/)[1].length;
              html += "<h" + level + ">" + inlineMd(line.replace(/^#{1,3}\\s+/, "")) + "</h" + level + ">";
            } else if (/^&gt;\\s?/.test(line)) {
              if (inList) { html += "</ul>"; inList = false; }
              html += "<blockquote>" + inlineMd(line.replace(/^&gt;\\s?/, "")) + "</blockquote>";
            } else if (/^[-*]\\s+/.test(line)) {
              if (!inList) { html += "<ul style='margin:4px 0 6px 16px;padding:0;'>"; inList = true; }
              html += "<li>" + inlineMd(line.replace(/^[-*]\\s+/, "")) + "</li>";
            } else if (line.trim() === "") {
              if (inList) { html += "</ul>"; inList = false; }
            } else {
              if (inList) { html += "</ul>"; inList = false; }
              html += "<p style='margin:4px 0;'>" + inlineMd(line) + "</p>";
            }
          }
          if (inList) html += "</ul>";
        }
        return html;
      }

      function inlineMd(text) {
        return text
          .replace(/\\\`([^\\\`]+)\\\`/g, "<code>$1</code>")
          .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      }

      function effectiveState(node) {
        if (state.timelineStates && state.timelineStates[node.id]) {
          return state.timelineStates[node.id];
        }
        return node.state;
      }

      function renderTopbar() {
        const ov = state.overview;
        if (!ov) return;
        document.getElementById("today-label").textContent = ov.today;
        const c = ov.counts;
        document.getElementById("top-counts").innerHTML = [
          '<span class="pill"><span class="dot dot-done"></span>done ' + c.done + '</span>',
          '<span class="pill"><span class="dot dot-learning"></span>learning ' + c.learning + '</span>',
          '<span class="pill"><span class="dot dot-ready"></span>ready ' + c.ready + '</span>',
          '<span class="pill"><span class="dot dot-locked"></span>locked ' + c.locked + '</span>',
          c.unjudged > 0 ? '<span class="pill"><span class="dot dot-due"></span>unjudged ' + c.unjudged + '</span>' : ""
        ].join("");

        const wp = document.getElementById("watcher-pill");
        if (state.watching) {
          wp.style.display = "inline-flex";
          wp.innerHTML = '<span class="dot dot-done"></span>监听中: ' + esc(state.watching.slug);
        } else {
          wp.style.display = "none";
        }
      }

      function renderSidebar() {
        const ov = state.overview;
        if (!ov) return;

        // Today's 2-line plan
        const plan = ov.plan;
        document.getElementById("plan-lines-badge").textContent =
          plan.suggested.map((s) => s.line).join(" · ") || "暂无";
        const planParts = [];
        for (const lp of plan.suggested) {
          const chips = [];
          for (const d of lp.due) {
            chips.push('<button class="chip chip-due" data-select="' + esc(d.slug) + '">复习 ' + esc(d.slug) + '</button>');
          }
          for (const r of lp.ready) {
            chips.push('<button class="chip" data-select="' + esc(r.slug) + '">' + esc(r.slug) + ' · ' + esc(r.title) + '</button>');
          }
          planParts.push(
            '<div style="margin-bottom:8px;">' +
              '<div style="font-weight:600;margin-bottom:4px;">' + esc(lp.line) + ' 线</div>' +
              (chips.length ? '<div class="chip-list">' + chips.join("") + '</div>' : '<div class="muted">当前无待推进原子</div>') +
            '</div>'
          );
        }
        if (plan.reasons && plan.reasons.length) {
          planParts.push('<div class="muted" style="margin-top:4px;">' + esc(plan.reasons.join("；")) + '</div>');
        }
        document.getElementById("plan-body").innerHTML = planParts.join("") || '<div class="muted">今日无推荐任务</div>';

        // 4-line progress
        document.getElementById("lines-progress").innerHTML = ov.lines.map((l) => {
          const donePct = l.total > 0 ? (l.done / l.total) * 100 : 0;
          const learnPct = l.total > 0 ? (l.learning / l.total) * 100 : 0;
          return (
            '<div class="line-row">' +
              '<div class="line-meta">' +
                '<span class="line-name" data-line="' + esc(l.line) + '">' + esc(l.line) + '</span>' +
                '<span class="muted">' + l.done + '/' + l.total + ' (' + l.percent + '%)' +
                  (l.due > 0 ? ' · <span style="color:#9B6E4A;">' + l.due + ' 到期</span>' : '') +
                '</span>' +
              '</div>' +
              '<div class="bar-track">' +
                '<div class="bar-done" style="width:' + donePct.toFixed(1) + '%;"></div>' +
                '<div class="bar-learning" style="width:' + learnPct.toFixed(1) + '%;"></div>' +
              '</div>' +
            '</div>'
          );
        }).join("");

        // Due reviews
        document.getElementById("due-count-badge").textContent = String(ov.dueReviews.length);
        if (ov.dueReviews.length === 0) {
          document.getElementById("due-list").innerHTML = '<div class="muted">暂无到期复习</div>';
        } else {
          document.getElementById("due-list").innerHTML = ov.dueReviews.slice(0, 10).map((d) => (
            '<div class="list-item" data-select="' + esc(d.slug) + '">' +
              '<div><div style="font-weight:500;">' + esc(d.title) + '</div>' +
              '<div class="muted mono">' + esc(d.slug) + ' · ' + esc(d.line) + '</div></div>' +
              '<span class="badge badge-due">' + (d.overdueDays > 0 ? '逾期 ' + d.overdueDays + 'd' : '今日到期') + '</span>' +
            '</div>'
          )).join("");
        }

        // Rhythm status & metrics
        const r = ov.rhythm;
        const modeEl = document.getElementById("rhythm-mode-badge");
        modeEl.textContent = r.mode;
        modeEl.className = "badge " + (r.mode === "auto" ? "badge-done" : "badge-learning");
        const m = r.metrics;
        const fmtPct = (v) => v == null ? "暂无" : Math.round(v * 100) + "%";
        document.getElementById("rhythm-body").innerHTML =
          '<div class="kv-grid">' +
            '<div class="kv-box"><div class="kv-label">推送响应率</div><div class="kv-val">' + fmtPct(m.pushResponseRate) + '</div></div>' +
            '<div class="kv-box"><div class="kv-label">复习按时率</div><div class="kv-val">' + fmtPct(m.reviewOnTimeRate) + '</div></div>' +
            '<div class="kv-box"><div class="kv-label">learning → done</div><div class="kv-val">' + (m.avgDaysToDone == null ? "暂无" : m.avgDaysToDone + " 天") + '</div></div>' +
            '<div class="kv-box"><div class="kv-label">上限 / 免打扰</div><div class="kv-val">' + r.dailyCap + '次 · ' + r.quietHours.start + '-' + r.quietHours.end + 'h</div></div>' +
          '</div>';

        // InterestDoc open weakness signals & tag weights
        const sigs = ov.interest.openWeaknessSignals || [];
        const tags = ov.interest.topTagWeights || [];
        document.getElementById("weakness-count-badge").textContent = String(sigs.length);
        const parts = [];
        if (sigs.length > 0) {
          parts.push(sigs.slice(0, 6).map((s) => (
            '<div class="list-item" ' + (s.relatedSlug ? 'data-select="' + esc(s.relatedSlug) + '"' : '') + '>' +
              '<div><div>' + esc(s.summary) + '</div>' +
              '<div class="muted">' + esc(s.source) + (s.relatedSlug ? ' · ' + esc(s.relatedSlug) : '') + '</div></div>' +
            '</div>'
          )).join(""));
        } else {
          parts.push('<div class="muted">暂无未消解盲区信号</div>');
        }
        if (tags.length > 0) {
          parts.push(
            '<div class="chip-list" style="margin-top:8px;">' +
              tags.map((t) => '<span class="chip chip-muted">' + esc(t.tag) + ' ×' + esc(t.weight) + '</span>').join("") +
            '</div>'
          );
        }
        document.getElementById("interest-body").innerHTML = parts.join("");
      }

      function renderFilters() {
        if (!state.graph) return;
        const lines = ["all"].concat(state.graph.lines || []);
        document.getElementById("line-filters").innerHTML = lines.map((l) => (
          '<button class="filter-btn ' + (state.filterLine === l ? "active" : "") + '" data-filter-line="' + esc(l) + '">' +
            (l === "all" ? "全部线" : esc(l)) +
          '</button>'
        )).join("");

        const states = [
          ["all", "全部状态"],
          ["done", "done"],
          ["learning", "learning"],
          ["ready", "ready"],
          ["locked", "locked"],
          ["due", "到期"]
        ];
        document.getElementById("state-filters").innerHTML = states.map(([key, label]) => (
          '<button class="filter-btn ' + (state.filterState === key ? "active" : "") + '" data-filter-state="' + key + '">' +
            label +
          '</button>'
        )).join("");
      }

      function renderGraph() {
        if (!state.graph) return;
        const viewport = document.getElementById("graph-viewport");
        const query = state.search.trim().toLowerCase();

        const visibleNodes = state.graph.nodes.filter((n) => {
          if (state.filterLine !== "all" && n.line !== state.filterLine) return false;
          const st = effectiveState(n);
          if (state.filterState === "due") {
            if (!n.due) return false;
          } else if (state.filterState !== "all" && st !== state.filterState) {
            return false;
          }
          if (query !== "" && !n.slug.toLowerCase().includes(query) && !n.title.toLowerCase().includes(query)) {
            return false;
          }
          return true;
        });

        if (visibleNodes.length === 0) {
          viewport.innerHTML = '<text x="40" y="60" fill="#6E726E" font-size="13">当前筛选条件下没有匹配的原子</text>';
          return;
        }

        // Layered layout by topological depth
        const cols = new Map();
        for (const n of visibleNodes) {
          const list = cols.get(n.depth) || [];
          list.push(n);
          cols.set(n.depth, list);
        }
        const sortedDepths = Array.from(cols.keys()).sort((a, b) => a - b);
        const nodeW = 168;
        const nodeH = 52;
        const gapX = 54;
        const gapY = 18;
        const pos = new Map();

        sortedDepths.forEach((depth, colIdx) => {
          const group = cols.get(depth);
          group.sort((a, b) => a.line.localeCompare(b.line) || a.slug.localeCompare(b.slug));
          group.forEach((node, rowIdx) => {
            pos.set(node.id, {
              x: colIdx * (nodeW + gapX),
              y: rowIdx * (nodeH + gapY),
              node
            });
          });
        });

        const selectedId = state.selectedSlug ? ("ka/" + state.selectedSlug.replace(/^ka\\//, "")) : null;
        const relatedIds = new Set();
        if (selectedId && pos.has(selectedId)) {
          relatedIds.add(selectedId);
          const selNode = pos.get(selectedId).node;
          selNode.deps.forEach((d) => relatedIds.add(d));
          selNode.unlocks.forEach((u) => relatedIds.add(u));
        }

        const edgeSvg = [];
        for (const edge of state.graph.edges) {
          const from = pos.get(edge.from);
          const to = pos.get(edge.to);
          if (!from || !to) continue;
          const x1 = from.x + nodeW;
          const y1 = from.y + nodeH / 2;
          const x2 = to.x;
          const y2 = to.y + nodeH / 2;
          const cx = (x1 + x2) / 2;
          const hi = selectedId && (edge.from === selectedId || edge.to === selectedId);
          const stroke = hi ? "#5B7C99" : "#D4D0C8";
          const sw = hi ? "2" : "1.2";
          const opacity = selectedId && !hi ? "0.35" : "0.9";
          edgeSvg.push(
            '<path d="M ' + x1 + ' ' + y1 + ' C ' + cx + ' ' + y1 + ', ' + cx + ' ' + y2 + ', ' + x2 + ' ' + y2 + '"' +
              ' fill="none" stroke="' + stroke + '" stroke-width="' + sw + '" opacity="' + opacity + '"' +
              ' marker-end="url(#' + (hi ? "arrow-hi" : "arrow") + ')" />'
          );
        }

        const nodeSvg = [];
        for (const { x, y, node } of pos.values()) {
          const st = effectiveState(node);
          const palette = COLORS[st] || COLORS.locked;
          const isSelected = selectedId === node.id;
          const dimmed = selectedId && !relatedIds.has(node.id);
          const shortTitle = node.title.length > 13 ? node.title.slice(0, 12) + "…" : node.title;
          nodeSvg.push(
            '<g class="graph-node" data-slug="' + esc(node.slug) + '" transform="translate(' + x + ',' + y + ')" style="cursor:pointer;opacity:' + (dimmed ? "0.45" : "1") + ';">' +
              '<rect width="' + nodeW + '" height="' + nodeH + '" rx="8" fill="' + palette.fill + '"' +
                ' stroke="' + (isSelected ? "#2F3330" : palette.stroke) + '" stroke-width="' + (isSelected ? "2.2" : "1.2") + '" />' +
              '<rect x="0" y="0" width="5" height="' + nodeH + '" rx="2" fill="' + palette.dot + '" />' +
              '<text x="14" y="20" font-size="11" font-family="ui-monospace,Menlo,Consolas,monospace" fill="#6E726E">' + esc(node.slug) + '</text>' +
              '<text x="14" y="39" font-size="12.5" font-weight="600" fill="' + palette.text + '">' + esc(shortTitle) + '</text>' +
              (node.due && !state.timelineStates ? '<circle cx="' + (nodeW - 12) + '" cy="13" r="4.5" fill="#C89D7C"><title>到期复习</title></circle>' : '') +
            '</g>'
          );
        }

        viewport.innerHTML = edgeSvg.join("") + nodeSvg.join("");
        applyViewportTransform();
      }

      function applyViewportTransform() {
        const vp = document.getElementById("graph-viewport");
        vp.setAttribute("transform", "translate(" + state.view.x + "," + state.view.y + ") scale(" + state.view.scale + ")");
      }

      function renderTimelineBar() {
        const tl = state.timeline;
        if (!tl) return;
        const slider = document.getElementById("timeline-slider");
        const startEl = document.getElementById("timeline-start");
        const endEl = document.getElementById("timeline-end");
        const statusEl = document.getElementById("timeline-status");
        const countsEl = document.getElementById("timeline-counts");
        const resetBtn = document.getElementById("timeline-reset-btn");
        const entrySelect = document.getElementById("entry-select");

        const dates = tl.dates || [];
        if (dates.length === 0) {
          slider.disabled = true;
          slider.min = "0";
          slider.max = "0";
          slider.value = "0";
          startEl.textContent = "暂无证据";
          endEl.textContent = "当前";
        } else {
          slider.disabled = false;
          slider.min = "0";
          slider.max = String(dates.length);
          if (!state.timelineLabel) {
            slider.value = String(dates.length);
          }
          startEl.textContent = dates[0];
          endEl.textContent = "当前";
        }

        const entryIds = tl.rootEntryIds || [];
        if (entryIds.length > 0) {
          entrySelect.style.display = "inline-flex";
          entrySelect.innerHTML = '<option value="">按日期回放</option>' +
            entryIds.map((eid) => '<option value="' + esc(eid) + '">Entry #' + esc(eid) + '</option>').join("");
        } else {
          entrySelect.style.display = "none";
        }

        if (state.timelineLabel) {
          statusEl.textContent = "历史回放 · " + state.timelineLabel;
          statusEl.className = "timeline-banner";
          resetBtn.style.display = "inline-flex";
        } else {
          statusEl.textContent = "当前状态";
          statusEl.className = "timeline-banner live";
          resetBtn.style.display = "none";
        }

        const c = tl.counts;
        countsEl.textContent = "done " + c.done + " · learning " + c.learning + " · ready " + c.ready + " · locked " + c.locked;
      }

      function renderInspector() {
        const card = document.getElementById("inspector-card");
        const atom = state.selectedAtom;
        if (!atom) {
          card.innerHTML = '<div class="inspector-empty">点击左侧列表或中间依赖图中的任意原子查看详情、上下游依赖与本地代码验证。</div>';
          return;
        }

        const stateClass = "badge-" + atom.state;
        const lastVerify = state.lastVerifyBySlug[atom.slug];
        const isWatchingThis = state.watching && state.watching.atomId === atom.id;

        const parts = [];
        parts.push(
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">' +
            '<div>' +
              '<div style="font-size:15px;font-weight:600;">' + esc(atom.title) + '</div>' +
              '<div class="muted mono">' + esc(atom.id) + ' · ' + esc(atom.line) + ' · ' + esc(atom.kind) + ' · ~' + atom.estimateMin + 'm</div>' +
            '</div>' +
            '<span class="badge ' + stateClass + '">' + esc(atom.state) + '</span>' +
          '</div>'
        );

        if (atom.tags && atom.tags.length) {
          parts.push(
            '<div class="chip-list" style="margin-top:8px;">' +
              atom.tags.map((t) => '<span class="chip chip-muted">' + esc(t) + '</span>').join("") +
            '</div>'
          );
        }

        // Check prompt (answer only when done)
        parts.push(
          '<div class="inspector-section">' +
            '<div class="card-title"><span>检验标准（' + esc(atom.check.type) + '）</span></div>' +
            '<div class="prompt-box">' + esc(atom.check.prompt) + '</div>' +
            (atom.check.answer ? '<div class="prompt-box" style="margin-top:6px;border-color:#6B8E78;"><strong>参考答案（已掌握可见）：</strong>\\n' + esc(atom.check.answer) + '</div>' : '') +
          '</div>'
        );

        // Code-problem verification & Auto-Verify on Save
        if (atom.check.type === "code-problem") {
          const targetHtml = atom.verifyTarget
            ? '<div class="muted mono">目标文件: ' + esc(atom.verifyTarget.path) + ' ' +
                (atom.verifyTarget.exists ? '<span class="badge badge-done">存在</span>' : '<span class="badge badge-due">未找到</span>') +
              '</div>'
            : '<div class="muted mono">命令: ' + esc(atom.check.verify || "") + '</div>';

          let verifyResultHtml = "";
          if (lastVerify) {
            const cls = lastVerify.verdict === "pass" ? "sse-pass" : lastVerify.verdict === "fail" ? "sse-fail" : "sse-unavailable";
            verifyResultHtml =
              '<div class="sse-banner ' + cls + '">' +
                '<strong>' + esc(lastVerify.summary) + '</strong>' +
                (lastVerify.recorded ? ' · 已记录证据' : ' · 干跑未落库') +
                (lastVerify.at ? ' <span class="muted">(' + esc(lastVerify.at.slice(11, 19)) + ')</span>' : '') +
              '</div>' +
              '<div class="verify-output">' + esc(lastVerify.output || "") + '</div>';
          }

          parts.push(
            '<div class="inspector-section">' +
              '<div class="card-title"><span>本地代码验证</span></div>' +
              '<div class="verify-panel">' +
                targetHtml +
                '<div class="verify-actions">' +
                  '<button class="btn btn-accent" id="run-verify-btn" type="button">运行验证 (Run Verify)</button>' +
                  '<button class="btn btn-primary" id="record-verify-btn" type="button">验证并记录 (Record Pass)</button>' +
                '</div>' +
                '<div class="toggle-row">' +
                  '<span style="font-size:12px;">保存即验 (Auto-Verify on Save)</span>' +
                  '<button class="btn ' + (isWatchingThis ? "btn-active" : "") + '" id="toggle-watch-btn" type="button">' +
                    (isWatchingThis ? "监听中 · 点击停止" : "开启保存即验") +
                  '</button>' +
                '</div>' +
                verifyResultHtml +
              '</div>' +
            '</div>'
          );
        }

        // 1-hop upstream & downstream
        const renderNeighbors = (items, emptyText) => {
          if (!items || items.length === 0) return '<div class="muted">' + emptyText + '</div>';
          return '<div class="chip-list">' + items.map((n) => (
            '<button class="chip" data-select="' + esc(n.slug) + '">' +
              '<span class="dot dot-' + esc(n.state) + '"></span>' +
              esc(n.slug) + ' · ' + esc(n.title) +
            '</button>'
          )).join("") + '</div>';
        };
        parts.push(
          '<div class="inspector-section">' +
            '<div class="card-title"><span>上游前置（1 跳）</span><span class="muted">' + atom.upstream.length + '</span></div>' +
            renderNeighbors(atom.upstream, "无前置依赖（根原子）") +
          '</div>' +
          '<div class="inspector-section">' +
            '<div class="card-title"><span>下游解锁（1 跳）</span><span class="muted">' + atom.downstream.length + '</span></div>' +
            renderNeighbors(atom.downstream, "无下游依赖") +
          '</div>'
        );

        // Evidence history & review schedule
        const evHtml = atom.evidence.length === 0
          ? '<div class="muted">暂无检验记录</div>'
          : atom.evidence.slice().reverse().map((e) => (
              '<div class="evidence-row">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;">' +
                  '<span class="mono">' + esc(e.at) + ' · ' + esc(e.check) + '</span>' +
                  '<span class="badge ' + (e.passed ? "badge-done" : "badge-danger") + '">' + (e.passed ? "通过" : "未通过") + '</span>' +
                '</div>' +
                (e.note ? '<div class="muted" style="word-break:break-word;">' + esc(e.note) + '</div>' : '') +
              '</div>'
            )).join("");

        let schedHtml = "";
        if (atom.schedule) {
          const s = atom.schedule;
          const dueText = s.dueInDays <= 0 ? ("已逾期 " + Math.abs(s.dueInDays) + " 天") : (s.dueInDays + " 天后到期");
          schedHtml = '<div class="muted" style="margin-bottom:6px;">SM-2 复习：第 ' + (s.stage + 1) + ' 轮 · 间隔 ' + s.intervalDays + ' 天 · ease ' + s.ease + ' · ' + dueText + '</div>';
        }

        let unjudgedHtml = "";
        if (atom.unjudged && atom.unjudged.length > 0) {
          unjudgedHtml = '<div style="margin-top:6px;">' + atom.unjudged.map((u) => (
            '<div class="sse-banner sse-unavailable" style="margin-top:4px;">未判定 (' + esc(u.reason) + ') · ' + esc(u.at) + ' — ' + esc(u.detail) + '</div>'
          )).join("") + '</div>';
        }

        parts.push(
          '<div class="inspector-section">' +
            '<div class="card-title"><span>证据链历史</span><span class="muted">' + atom.evidence.length + ' 条</span></div>' +
            schedHtml + evHtml + unjudgedHtml +
          '</div>'
        );

        // Content markdown preview
        if (atom.content && atom.content.exists && atom.content.markdown) {
          parts.push(
            '<div class="inspector-section">' +
              '<div class="card-title"><span>沉淀讲义预览</span><span class="muted mono">content/' + esc(atom.slug) + '.md</span></div>' +
              '<div class="md-preview">' + renderMarkdown(atom.content.markdown) + '</div>' +
            '</div>'
          );
        }

        card.innerHTML = parts.join("");

        // Wire inspector buttons
        const runBtn = document.getElementById("run-verify-btn");
        if (runBtn) runBtn.onclick = () => triggerVerify(atom.slug, false);
        const recBtn = document.getElementById("record-verify-btn");
        if (recBtn) recBtn.onclick = () => triggerVerify(atom.slug, true);
        const watchBtn = document.getElementById("toggle-watch-btn");
        if (watchBtn) {
          watchBtn.onclick = async () => {
            try {
              const target = isWatchingThis ? null : atom.slug;
              const res = await apiPost("/api/watcher/watch", { slug: target });
              state.watching = res.watching;
              renderTopbar();
              renderInspector();
            } catch (err) {
              alert("切换保存即验失败: " + err.message);
            }
          };
        }
      }

      async function triggerVerify(slug, record) {
        const btn = document.getElementById(record ? "record-verify-btn" : "run-verify-btn");
        if (btn) btn.disabled = true;
        try {
          const res = await apiPost("/api/verify/" + encodeURIComponent(slug), { record });
          state.lastVerifyBySlug[slug] = {
            ...res,
            at: new Date().toISOString()
          };
          if (record) {
            await loadAll(false);
          } else {
            renderInspector();
          }
        } catch (err) {
          alert("验证失败: " + err.message);
        } finally {
          if (btn) btn.disabled = false;
        }
      }

      async function selectAtom(slug) {
        if (!slug) return;
        state.selectedSlug = slug;
        renderGraph();
        try {
          state.selectedAtom = await apiGet("/api/atoms/" + encodeURIComponent(slug));
          renderInspector();
        } catch (err) {
          document.getElementById("inspector-card").innerHTML =
            '<div class="inspector-empty">加载原子失败：' + esc(err.message) + '</div>';
        }
      }

      async function scrubToDate(dateStr) {
        const tl = await apiGet("/api/timeline?at=" + encodeURIComponent(dateStr));
        state.timeline = tl;
        state.timelineStates = tl.states;
        state.timelineLabel = tl.at || dateStr;
        renderTimelineBar();
        renderGraph();
      }

      async function scrubToEntry(entryId) {
        const tl = await apiGet("/api/timeline?entryId=" + encodeURIComponent(entryId));
        state.timeline = tl;
        state.timelineStates = tl.states;
        state.timelineLabel = "Entry #" + entryId;
        renderTimelineBar();
        renderGraph();
      }

      async function resetTimeline() {
        const tl = await apiGet("/api/timeline");
        state.timeline = tl;
        state.timelineStates = null;
        state.timelineLabel = null;
        const entrySelect = document.getElementById("entry-select");
        if (entrySelect) entrySelect.value = "";
        renderTimelineBar();
        renderGraph();
      }

      async function loadAll(autoSelect) {
        const [ov, gr, tl] = await Promise.all([
          apiGet("/api/overview"),
          apiGet("/api/graph"),
          apiGet("/api/timeline")
        ]);
        state.overview = ov;
        state.graph = gr;
        state.timeline = tl;
        state.timelineStates = null;
        state.timelineLabel = null;
        state.watching = ov.watcher || null;
        renderTopbar();
        renderSidebar();
        renderFilters();
        renderTimelineBar();
        renderGraph();

        if (state.selectedSlug) {
          await selectAtom(state.selectedSlug);
        } else if (autoSelect) {
          const firstDue = ov.dueReviews && ov.dueReviews[0] && ov.dueReviews[0].slug;
          const firstReady = ov.plan && ov.plan.suggested[0] && ov.plan.suggested[0].ready[0] && ov.plan.suggested[0].ready[0].slug;
          const firstNode = gr.nodes && gr.nodes[0] && gr.nodes[0].slug;
          const pick = firstDue || firstReady || firstNode;
          if (pick) await selectAtom(pick);
        }
      }

      function connectSSE() {
        const es = new EventSource("/api/watcher/events");
        es.onmessage = (evt) => {
          try {
            const msg = JSON.parse(evt.data);
            if (msg.type === "status") {
              state.watching = msg.watching || null;
              renderTopbar();
              renderInspector();
            } else if (msg.type === "verify") {
              state.lastVerifyBySlug[msg.slug] = { ...msg, recorded: false };
              if (state.selectedSlug === msg.slug) renderInspector();
            }
          } catch (_) {
            // ignore malformed event
          }
        };
      }

      // Global click delegation
      document.addEventListener("click", (e) => {
        const sel = e.target.closest("[data-select]");
        if (sel) {
          void selectAtom(sel.getAttribute("data-select"));
          return;
        }
        const nodeEl = e.target.closest(".graph-node");
        if (nodeEl) {
          void selectAtom(nodeEl.getAttribute("data-slug"));
          return;
        }
        const lineBtn = e.target.closest("[data-filter-line], [data-line]");
        if (lineBtn) {
          const line = lineBtn.getAttribute("data-filter-line") || lineBtn.getAttribute("data-line");
          state.filterLine = state.filterLine === line && line !== "all" ? "all" : line;
          renderFilters();
          renderGraph();
          return;
        }
        const stBtn = e.target.closest("[data-filter-state]");
        if (stBtn) {
          state.filterState = stBtn.getAttribute("data-filter-state");
          renderFilters();
          renderGraph();
        }
      });

      document.getElementById("search-input").addEventListener("input", (e) => {
        state.search = e.target.value;
        renderGraph();
      });

      document.getElementById("refresh-btn").addEventListener("click", () => {
        void loadAll(false);
      });

      document.getElementById("fit-graph-btn").addEventListener("click", () => {
        state.view = { x: 24, y: 24, scale: 1 };
        applyViewportTransform();
      });

      document.getElementById("zoom-in-btn").addEventListener("click", () => {
        state.view.scale = Math.min(2.2, state.view.scale * 1.15);
        applyViewportTransform();
      });

      document.getElementById("zoom-out-btn").addEventListener("click", () => {
        state.view.scale = Math.max(0.4, state.view.scale / 1.15);
        applyViewportTransform();
      });

      // Pan & wheel zoom on SVG
      const svg = document.getElementById("graph-svg");
      svg.addEventListener("mousedown", (e) => {
        if (e.target.closest(".graph-node")) return;
        state.dragging = true;
        svg.classList.add("dragging");
        state.dragStart = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y };
      });
      window.addEventListener("mousemove", (e) => {
        if (!state.dragging) return;
        state.view.x = state.dragStart.vx + (e.clientX - state.dragStart.x);
        state.view.y = state.dragStart.vy + (e.clientY - state.dragStart.y);
        applyViewportTransform();
      });
      window.addEventListener("mouseup", () => {
        if (!state.dragging) return;
        state.dragging = false;
        svg.classList.remove("dragging");
      });
      svg.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.08 : 0.92;
        state.view.scale = Math.max(0.35, Math.min(2.4, state.view.scale * factor));
        applyViewportTransform();
      }, { passive: false });

      // Timeline slider & entry selector
      document.getElementById("timeline-slider").addEventListener("input", (e) => {
        const dates = (state.timeline && state.timeline.dates) || [];
        const idx = Number(e.target.value);
        if (idx >= dates.length) {
          void resetTimeline();
        } else {
          void scrubToDate(dates[idx]);
        }
      });

      document.getElementById("entry-select").addEventListener("change", (e) => {
        const val = e.target.value;
        if (!val) void resetTimeline();
        else void scrubToEntry(val);
      });

      document.getElementById("timeline-reset-btn").addEventListener("click", () => {
        void resetTimeline();
      });

      connectSSE();
      void loadAll(true);
    })();
  </script>
</body>
</html>`;
}
