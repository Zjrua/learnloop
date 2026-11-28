# 本地 Web 工作台与跨平台桌面端指南

除终端 CLI 与飞书通道外，LearnLoop 内置零外部前端依赖的本地浅色莫兰迪 Web 工作台（`learnloop web`）以及基于 Electron `RunAsNode` 的跨平台桌面封装（`apps/desktop`），用于全局依赖图浏览、历史时间轴回放与代码题本地「保存即验」。命令行参数速查见 [cli-reference.md](./cli-reference.md)，Obsidian 笔记投影见 [obsidian.md](./obsidian.md)。

---

## 1. 本地 Web 工作台（`learnloop web`）

启动方式：

```bash
learnloop web --open          # 默认监听 http://127.0.0.1:3180 并自动打开浏览器
learnloop web --port 4000     # 指定端口
```

工作台采用纯 Node 内置 `node:http` 提供单页自包含 HTML/CSS/SVG 应用（零 CDN、零前端构建打包，离线秒开），主界面分为顶栏与左、中、右三栏。

### 左栏：今日计划、四线进度、到期复习与盲区信号

- **今日两线计划**：同步 `learnloop plan` 的确定性选线结果（每天最多 2 条线），列出建议线内的到期复习与拓扑序前 2 个 `ready` 原子芯片，点击任一芯片即可在中间图谱与右侧检视器中定位该原子。
- **四线进度条**：按 `ml`、`agent`、`eval`、`arch` 及扩展线（`lc`、`quant` 等）统计 `done / total` 百分比、`learning` 占比与当前到期数；点击线名可一键切换中间依赖图的按线过滤。
- **到期复习清单**：按逾期天数从高到低排列当前需要复检的原子。
- **主动节奏与指标**：展示 `RhythmDoc` 当前模式（`observe` / `auto`）、推送响应率、复习按时率、`learning → done` 平均天数，以及每日上限与免打扰时段。
- **盲区与兴趣信号**：列出 `InterestDoc` 中尚未消解的薄弱点摘要（来源如检验未通过 `check-fail` 或问答提及 `chat`）及正向高权重标签，点击关联原子可直接跳转检视。

### 中栏：交互式 SVG 依赖图与历史时间轴回放

- **多维筛选与画布交互**：顶部工具栏支持按学习线（全部线 / 单线）、按状态（`done` / `learning` / `ready` / `locked` / `到期`）以及按 `slug` 或标题关键词实时过滤；画布按拓扑深度从左向右分列排布有向贝塞尔边，支持鼠标拖拽平移、滚轮缩放、`+/-` 缩放与「居中」复位。选中节点时会高亮其 1 跳前置与下游边并柔化其余无关节点，右上角琥珀色圆点提示该原子已到期需复习。
- **历史时间轴回放滑块**：画布底部内建基于 `MasteryDoc`（`rewindable` 历史）的回放控制栏：
  - 拖动日期滑块可按证据发生的本地日期（`/api/timeline?at=YYYY-MM-DD`）回放历史上任意一天的全图掌握状态与四态计数；
  - 右侧下拉框还支持按根会话的底层提交序号（`Entry #<id>`，`/api/timeline?entryId=...`）精确回读单次状态演进；
  - 点击「回到当前」或把滑块拉回最右端即可恢复实时状态。

### 右栏：原子详情检视、防剧透保护与代码题「保存即验」

点击任意原子后，右侧检视面板展开以下区域：

- **基础元数据与 1 跳邻居**：展示 `id`、所属线、`kind`、预计耗时、标签、检验标准（`check.prompt`），以及可点击跳转的「上游前置（1 跳）」与「下游解锁（1 跳）」芯片列表。
- **未 `done` 防剧透门禁**：为保护检索练习效果，服务端接口（`GET /api/atoms/:slug`）在原子状态未达到 `done` 前，**绝不下发 `check.answer` 参考答案与 `content/` 沉淀讲义全文**；仅当原子已 `done` 时，检视面板才会展示参考答案框与沉淀讲义 Markdown 预览。
- **证据链与未判定记录**：倒序展示历史每次检验的日期、类型、通过状态与评语摘要、当前 SM-2 复习轮次/间隔/`ease`，以及尚未消除的 `unavailable` 未判定告警横幅。
- **`code-problem` 本地代码验证与保存即验（SSE）**：当选中的原子检验类型为 `code-problem` 时，面板额外显示「本地代码验证」操作区，解析目标源码文件是否存在并提供三种交互：
  1. **运行验证（Run Verify）**：调用 `POST /api/verify/:slug`（`{ "record": false }`），在 `atoms` 父目录下执行 `check.verify`（默认 30 秒超时），实时回显终端测试输出与三态结论，**干跑不写数据库**。
  2. **开启保存即验（Auto-Verify on Save）**：调用 `POST /api/watcher/watch` 启动基于 `fs.watch`（默认 250ms 防抖）的源码文件监听，并通过 `GET /api/watcher/events`（Server-Sent Events）长连接订阅结果。在本地编辑器每次保存解题文件后，工作台顶栏显示「监听中」状态胶囊并在右栏自动刷新最新测试结果，同样**只验不写库**，方便反复调试。
  3. **验证并记录（Record Pass）**：调试通过后点击此按钮，显式发送 `{ "record": true }` 执行一次验证并将真实证据写入数据库（若验证超时或环境故障落 `unavailable` 则记入 `UnjudgedDoc`），完成后自动刷新全图解锁状态。

---

## 2. 安全与存储边界

本地 Web 服务严格遵守本机隔离与单写者约束：

- **仅绑定本机回环地址**：HTTP 服务默认只监听 `127.0.0.1`（不暴露局域网网卡）。
- **防 DNS Rebinding 与防跨站 CSRF**：
  - 所有请求强制校验 `Host` 请求头必须匹配本机回环地址与当前监听端口（`127.0.0.1:<port>`、`localhost:<port>` 或 `[::1]:<port>`），非法 `Host` 直接返回 `403 Forbidden host`；
  - 所有 `POST` 请求额外校验 `Origin` 头（若存在则必须与当前 `http://<Host>` 同源，否则返回 `403 Forbidden origin`）并强制要求 `Content-Type: application/json`（否则返回 `415`），拦截浏览器跨站表单或脚本伪造写请求，且拦截发生在触碰数据库之前。
- **读写通道严格分离**：
  - 全部 `GET` 接口（`/api/overview`、`/api/graph`、`/api/timeline`、`/api/atoms/:slug`）均通过 `openSnapshot` 读取只读备份快照，绝不触发原库 WAL 写入或 schema 迁移；
  - 唯一会改动数据库的接口是显式带 `{ "record": true }` 的 `POST /api/verify/:slug`，统一走 `openWritableWorkspace`——当后台开着 `learnloop daemon` 时自动通过本机写代理转发进 `daemon` 会话，与 CLI 和飞书通道安全共存。

---

## 3. 跨平台桌面端（`apps/desktop`）

[apps/desktop/README.md](../apps/desktop/README.md) 提供了同时支持 **Windows** 与 **macOS** 的轻量 Electron 桌面封装，适合把工作台常驻在系统托盘或菜单栏随时呼出。

### RunAsNode 零重复后端架构

`apps/desktop` 独立于主仓根 `workspaces`（不影响主仓极速 `npm install --ignore-scripts` 与 `npm run check`），内部不维护第二套后端代码：

1. Electron 主进程（`apps/desktop/main.mjs`）以 `ELECTRON_RUN_AS_NODE=1` 复用自身内置的 Node 运行时（Electron `^35.0.0`，内置 Node 支持原生 Type Stripping），直接拉起主仓 `packages/cli/src/index.ts web --port 0 --json-ready`；
2. 子进程绑定 `127.0.0.1` 随机空闲端口并输出单行 JSON 就绪地址后，主进程创建开启 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false` 的安全 `BrowserWindow` 加载该地址，外部链接统一交系统默认浏览器打开；
3. 与终端 CLI、`learnloop daemon` 共用同一个 `~/.learnloop/learnloop.sqlite`，同样遵守只读快照与单写者代理协议。

### 安装与启动

前置要求：主仓已完成 `npm install --ignore-scripts`。首次使用只需在 `apps/desktop` 目录安装一次 Electron：

```bash
cd apps/desktop
npm install
npm start
```

如需指定其他原子目录或临时测试数据库，可通过命令行参数透传或设置环境变量：

```bash
# 命令行透传 --atoms / --db
npx electron . --atoms ../../atoms --db /tmp/test.sqlite

# 环境变量覆盖（未传对应命令行参数时生效）
LEARNLOOP_ATOMS_DIR=../../atoms LEARNLOOP_DB=/tmp/test.sqlite npm start
```

### 托盘、菜单栏与全局快捷键

- **全局呼出 / 隐藏快捷键**：在任意应用下按 `Ctrl+Shift+L`（Windows）或 `Cmd+Shift+L`（macOS），即可一键呼出并聚焦工作台窗口，再次按下则隐藏回后台。
- **系统托盘 / macOS 顶部菜单栏**：启动后自动注册莫兰迪绿圆点托盘图标（macOS 顶部菜单栏显示 `LL`）。左键点击切换窗口显示/隐藏；右键菜单支持「显示 / 隐藏工作台」「在浏览器中打开」「刷新页面」与「退出 LearnLoop」。
- **关闭窗口与干净退出**：桌面端运行时点击窗口右上角/左上角关闭按钮默认将窗口隐藏至托盘常驻；通过托盘菜单选择「退出 LearnLoop」或按 `Cmd+Q`（macOS）彻底退出时，`before-quit` / `will-quit` 钩子会自动注销全局快捷键并向子服务发送 `SIGTERM`（超时兜底 `SIGKILL`），不留后台孤儿进程。
