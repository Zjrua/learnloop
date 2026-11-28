# LearnLoop 架构取舍与演进路线图（v3.1）

> **文档分工**：本文维护**现行架构取舍**与**尚未收官的观察期验收项**。
> - 已交付的历史进展（唯一进度真源）：见 [milestones.md](./milestones.md)（append-only）。
> - 仓内维护命令、gotchas、代码地图与「不做」否决清单：见 [AGENTS.md](../AGENTS.md)。
> - 使用与专题手册：日常节奏见 [usage.md](./usage.md)，全量命令与环境变量见 [cli-reference.md](./cli-reference.md)，常驻守护进程与飞书机器人见 [daemon-and-feishu.md](./daemon-and-feishu.md)，Web 工作台与桌面端见 [views.md](./views.md)，Obsidian 投影指南见 [obsidian.md](./obsidian.md)。
> - 2026-11-17 初版 v3.0 调研原稿（DeepSeek API 矩阵、`dsh` / `dsh-superagent` 与 `pi-durable` 源码对比等历史背景）：归档见 [archive/architecture-v3.0.md](./archive/architecture-v3.0.md)。

---

## 1. 现行架构核心取舍（v3.1）

按 [AGENTS.md](../AGENTS.md) 确立的四级演进顺序——**判定可信 → 状态可信 → 行为可信 → 运行可信**——以最小可维护复杂度承载个人非线性学习闭环：

1. **单内核、零双状态机**：以 `@earendil-works/pi-durable@1.6`（`node:sqlite` WAL + `Document` + `Task` / `sleep` / `signal`）为唯一持久化与调度内核；借鉴 `dsh-superagent` 的 Router-Worker 注意力分工，不引入 `dsh` / `Cordis` 双容器，也不搬入面向多人协作的 `Trigger/Ticket/Policy/Panel` 事件机器。
2. **5 包拓扑**：`core` / `durable` / `agent` / `daemon` / `cli`（外加薄壳桌面端 `apps/desktop`）。不单独拆分 `packages/deepseek` 或 `packages/feishu`——语音、文档解析、OCR 与联网问答内聚在 `packages/agent/src/voice.ts`，飞书长连接与常驻协调内聚在 `packages/daemon/`。
3. **单写者收口 + 只读快照隔离**：
   - 真库 `~/.learnloop/learnloop.sqlite` 同一时刻只允许一个写者：daemon 持有 `<db>.daemon.lock` 独占写锁，并暴露 `127.0.0.1` 随机空闲端口 + 一次性 Bearer token 本地写代理（`packages/durable/src/bridge.ts`）。CLI 写命令、Web 工作台显式 `record=true` 写校验与维护脚本统一经 `openWritableWorkspace(db)` 转发；代理失联但 daemon 进程仍存活时直接拒绝双写。
   - 纯读命令（`status / next / review / plan / history / rhythm / settle / export`）、Web 工作台 GET 接口与导出脚本一律走 `openSnapshot`（`node:sqlite` 只读 `backup()` 临时快照），不触碰原库。
   - 禁止调用 `Harness.root()`：`Workspace.open` 约定最小的 ownerless conversation 为根会话承载 `MasteryDoc`，daemon 复用该根会话挂接 `MicroCheck` / `Scheduler`。
4. **学练分离与辩证反馈**：想学、想弄懂（`study`）走陪学运行时（`tutoring.ts`），想做题、被考（`micro`）才出题；判分标准从严（跨天连续 2 次同类型通过 → `done`），反馈采用三段式辩证表达，判分或 OCR 故障落三态 `unavailable`（`UnjudgedDoc`），不污染连胜计数。

---

## 2. 待收官项与交付状态

### 当前观察窗口收官（M7 / M8 / M9 / M10 / M11 统一验收）

M7–M11 及可选视图层（本地 Web 工作台、跨平台桌面端、Obsidian 只读投影）的代码实现、类型检查与自动化测试均已落地验证（阶段记录见 [milestones.md](./milestones.md)），当前处于真实飞书运行观察期（期间只修缺陷、不加新入口）：

- **M7 收官**：在飞书开发者后台确认开通 `im:resource`（或 `im:resource:upload`）权限并装好本机 `ffmpeg`，完成语音回复真实端到端验证（配置步骤见 [daemon-and-feishu.md](./daemon-and-feishu.md)）。
- **M8 / M9 / M10 / M11 收官**：在真实飞书单聊中连续运行 1–2 周，结合 `learnloop rhythm` 输出的三项运行指标（推送响应率、到期复习按时率、`learning → done` 平均天数，参数见 [cli-reference.md](./cli-reference.md)）、影子决策日志、手写推导拍照批改与文档异步摄取的实际使用反馈，从 `observe` 平稳切入 `--mode auto`。

### 已工程落地的模块概览（待观察窗口结束后统一标 `✅`）

- **M10（话题并发、陪学持久化与 `InterestDoc` 盲区闭环）**：按 `threadKey` 分片并发处理消息、异步摄取先行回执、`TutorDoc.active` 多轮陪学重启懒恢复，以及 `InterestDoc` 薄弱盲区提取、调度加权与通过后自动消解（同步接入 daemon 与 CLI 视图）。
- **M11（深度多模态摄取、候选策展与手写推导批改）**：DeepSeek `/v1/files` 文档解析、既有原子图谱 `deps` 挂接与环检测、`learnloop ingest` / `learnloop candidates` 候选策展命令、飞书文件与图片下载接入，以及 `learnloop check --image` / `--answer-file` 三态批改（详见 [cli-reference.md](./cli-reference.md)）。
- **可选视图层（Obsidian 投影 + 本地莫兰迪 Web 工作台 + 跨平台桌面端）**：`learnloop export` 只读投影引擎（详见 [obsidian.md](./obsidian.md)），以及 `learnloop web` 本地单页工作台（只读快照看板、历史时间轴 `replayMasteryAsOfDate` / `masteryAsOf` 回放、保存即验 `fs.watch` + SSE、CSRF / Host 防护）与 Windows / macOS `apps/desktop/` Electron 封装（详见 [views.md](./views.md)）。

---

## 3. 风险边界与工程纪律

1. **单库单真源**：SQLite 真库只有一个（`~/.learnloop/learnloop.sqlite`），原子定义真源只有 `atoms/*.yaml`（四线由 `scripts/gen-atoms.ts` 生成）。Obsidian Vault、Web 工作台与 `content/*.md` 均为单向派生视图。
2. **先可信，再自主**：判定三态（`pass / fail / unavailable`）与单写者写路径收口是后台自动化的硬前提；主动触达与外部写脚本默认走 `observe` 门禁，验证无误后再显式切 `auto`。
3. **节制占用注意力**：忙时、免打扰时段、当日触达配额已满、话题上有在途题目或连续两次未理会时，主动触达门禁（`canPush`）一律保持静默。
4. **类型门与测试门**：每次变更须通过 `npm run check`（`tsc --noEmit` 零报错）与 `npx vitest run`；开发调试一律传 `--db <临时路径>`，保持真库原样。
