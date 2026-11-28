# LearnLoop 架构取舍与演进路线图（v3.1）

> **文档分工**：本文只维护**现行架构取舍**与**尚未完成的后续规划**。
> - 已交付的历史进展（唯一进度真源）：见 [milestones.md](./milestones.md)（append-only）。
> - 仓内维护命令、gotchas、代码地图与「不做」否决清单：见 [AGENTS.md](../AGENTS.md)。
> - 2026-11-17 初版 v3.0 调研原稿（DeepSeek API 矩阵、`dsh` / `dsh-superagent` 与 `pi-durable` 源码对比等历史背景）：归档见 [archive/architecture-v3.0.md](./archive/architecture-v3.0.md)。

---

## 1. 现行架构核心取舍（v3.1）

遵循 `AGENTS.md` 的四级演进铁律：**判定可信 → 状态可信 → 行为可信 → 运行可信**，以最小可维护复杂度承载个人非线性学习闭环：

1. **单内核、零双状态机**：以 `@earendil-works/pi-durable@1.6`（`node:sqlite` WAL + `Document` + `Task` / `sleep` / `signal`）为唯一持久化与调度内核；借鉴 `dsh-superagent` 的 Router-Worker 注意力范式，但不引入 `dsh`/`Cordis` 双容器，也不搬入面向多人团队的 `Trigger/Ticket/Policy/Panel` 事件机器。
2. **5 包精简拓扑**：`core` / `durable` / `agent` / `daemon` / `cli`。不拆多余的 `packages/deepseek` 或 `packages/feishu`，语音与联网内聚在 `packages/agent/src/voice.ts`，飞书与常驻协调内聚在 `packages/daemon/`。
3. **单写者收口 + 只读快照隔离**：
   - 真库 `~/.learnloop/learnloop.sqlite` 同一时刻只允许一个写者：daemon 持 `<db>.daemon.lock` 独占写并暴露 `127.0.0.1` 随机端口 + 一次性 Bearer token 本地写代理（`packages/durable/src/bridge.ts`），CLI 写命令、Web 工作台显式 `record=true` 写校验与维护脚本经 `openWritableWorkspace(db)` 转发；代理失联且进程活着时拒绝双写。
   - 纯读命令（`status / next / review / plan / history / rhythm / settle / export`）、Web 工作台 GET 接口与导出脚本统一走 `openSnapshot`（`node:sqlite` 只读 `backup()` 快照），绝不触碰原库。
   - 禁止调用 `Harness.root()`：`Workspace.open` 约定最小的 ownerless conversation 为根会话承载 `MasteryDoc`，daemon 复用该根会话挂接 `MicroCheck` / `Scheduler`。
4. **学练分离与辩证反馈**：想学/想弄懂（`study`）走陪学运行时（`tutoring.ts`），想被考（`micro`）才出题；判分标准严格（跨天连续 2 次同类型通过 → `done`），反馈三段式辩证表达，故障落三态 `unavailable`（`UnjudgedDoc`）不污染连胜计数。

---

## 2. 待收官项与交付状态

### 当前观察窗口收官（M7 / M8 / M9 / M10 / M11 统一验收）
M7–M11 及可选视图层（Web 工作台、跨平台桌面封装、Obsidian 投影）的代码、类型检查与自动化测试均已落地验证（详情见 [milestones.md](./milestones.md)），当前仅剩真实飞书运行观察期（只修 bug、不加新入口）：
- **M7 收官**：确认飞书 `im:resource` 上传权限并完成真实语音回复端到端验证。
- **M8 / M9 / M10 / M11 收官**：在真实飞书单聊中连续运行 1–2 周，结合 `learnloop rhythm` 的三项运行指标（推送响应率、到期复习按时率、`learning → done` 平均天数）、影子决策日志、手写照片批改与文档异步摄取的真实体验，平稳切入 `--mode auto`。

### 已工程落地并验证的能力模块（待观察窗口一并打 ✅）
- **M10（话题并发、陪学持久化与 `InterestDoc` 盲区闭环）**：已完成 `threadKey` 分片并发、异步摄取回执、`TutorDoc.active` 重启懒恢复与 `InterestDoc` 盲区提取/加权/消解闭环（接入 daemon 与 CLI 视图）。
- **M11（深度多模态摄取与推导批改）**：已完成 DeepSeek `/v1/files` 文档解析、既有图谱 `deps` 挂接与环校验、`learnloop ingest` / `learnloop candidates` 候选策展 CLI、飞书文件/图片接入与 `learnloop check --image` / `--answer-file` 三态批改。
- **可选视图层（Obsidian 投影 + 本地莫兰迪 Web 工作台 + 跨平台桌面端）**：已完成 `learnloop export` 只读投影引擎、`learnloop web` 本地单页工作台（只读快照看板、历史时间轴 `replayMasteryAsOfDate`/`masteryAsOf` 回放、保存即验 `fs.watch` + SSE、CSRF/Host 防护）与 Windows/macOS `apps/desktop/` Electron 封装。

---

## 3. 风险边界与工程纪律

1. **绝不双库、绝不双源真相**：SQLite 真库只有一个（`~/.learnloop/learnloop.sqlite`），原子定义真源只有 `atoms/*.yaml`（四线由 `scripts/gen-atoms.ts` 生成）。Obsidian Vault、Web 面板与 `content/*.md` 全部是单向派生视图。
2. **先可信，再自主**：判定三态（`pass / fail / unavailable`）与单写者写路径收口是后台自动化的硬前提，所有外部写入都须过 `observe → auto` 门禁。
3. **注意力红线**：遵循「尽可能少占人类注意力，尽可能多给价值」——忙时、免打扰时段、当日配额满、在途有题或连续两次未理睬时 100% 保持静默。
4. **类型门与测试门**：每次变更必须满足 `npm run check`（`tsc --noEmit` 零报错）与 `npx vitest run` 全量通过；调试一律使用 `--db <临时路径>`，严禁污染真库。
