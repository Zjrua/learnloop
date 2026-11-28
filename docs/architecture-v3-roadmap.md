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
   - 真库 `~/.learnloop/learnloop.sqlite` 同一时刻只允许一个写者：daemon 持 `<db>.daemon.lock` 独占写并暴露 `127.0.0.1` 随机端口 + 一次性 Bearer token 本地写代理（`packages/durable/src/bridge.ts`），CLI 写命令与维护脚本经 `openWritableWorkspace(db)` 转发；代理失联且进程活着时拒绝双写。
   - 纯读命令（`status / next / review / plan / history / rhythm / settle`）与导出脚本统一走 `openSnapshot`（`node:sqlite` 只读 `backup()` 快照），绝不触碰原库。
   - 禁止调用 `Harness.root()`：`Workspace.open` 约定最小的 ownerless conversation 为根会话承载 `MasteryDoc`，daemon 复用该根会话挂接 `MicroCheck` / `Scheduler`。
4. **学练分离与辩证反馈**：想学/想弄懂（`study`）走陪学运行时（`tutoring.ts`），想被考（`micro`）才出题；判分标准严格（跨天连续 2 次同类型通过 → `done`），反馈三段式辩证表达，故障落三态 `unavailable`（`UnjudgedDoc`）不污染连胜计数。

---

## 2. 待收官项与后续路线图

### 当前观察窗口收官（M7 / M8 / M9 统一验收）
代码与单测均已落地（详情见 [milestones.md](./milestones.md)），当前处于真实飞书运行观察期（只修 bug、不加新入口）：
- **M7 收官**：确认飞书 `im:resource` 上传权限并完成真实语音回复端到端验证。
- **M8 / M9 收官**：在真实飞书单聊中连续运行 1–2 周，结合 `learnloop rhythm` 的三项运行指标（推送响应率、到期复习按时率、`learning → done` 平均天数）与影子决策日志，平稳切入 `--mode auto`。

### M10：话题并发、陪学续接与按需盲区闭环
- **目标**：消除慢任务全局阻塞，让重启后的多轮陪学不断线，并按真实使用证据决定是否接入盲区回流。
- **实施内容**：
  1. **按 `threadKey` 分片并发与长任务异步化**：消除 `daemon.ts` 全局单一 `chain` 阻塞，将网页/文档摄取改为异步回执任务。
  2. **陪学多轮上下文持久化**：将进行中的多轮陪学 `history` 与渐进摘要持久化进 `TutorDoc`（除非明确推翻 `AGENTS.md`「不做」清单里「study/check 不迁 pi agent runtime」的决定，否则不另建独立 Worker Conversation）。
  3. **按需落地 `InterestDoc`（带触发条件）**：仅当真实日志中观察到「连续多次在问答中追问同一四线概念」时再启动——从问答与错题追问提取 `weaknessSignals` 与标签权重，接入 `planFragment` 与主动推荐排序。
- **验收标准**：慢摄取任务执行期间其他话题与卡片按钮无阻塞；daemon 重启后多轮陪学上下文无缝续接。

### M11：深度多模态摄取与推导批改
- **目标**：扩展碎片学习的输入边界，覆盖论文/讲义与手写推导类原子。
- **实施内容**：
  1. **文档切图摄取**：接入 DeepSeek `/files`（`rich_layout_recognition`），支持 PDF/PPT 自动拆解候选原子，并支持将候选 `deps` 挂接至既有原子图。
  2. **候选策展闭环**：提供 CLI 辅助命令预览、校验并合并 `atoms/.candidates/` 至正式原子库或 `scripts/gen-atoms.ts`。
  3. **手写推导批改**：接入飞书图片消息与 DeepSeek `/v1/tools/ocr`（或视觉模型），支持移动端拍照完成 `derivation` 类型检验。
- **验收标准**：丢入一篇论文 PDF 生成关联既有图谱的合格候选原子；飞书发送手写推导照片可完成三态判分与反馈。

### 按需可选视图层（不占主线排期）
- **Obsidian 投影收编（`learnloop export`）**：触发条件 = 连续两周在 Vault 中真实复习/查阅图谱后收编（原型见 [obsidian.md](./obsidian.md)）。
- **Web 工作台与跨平台桌面端**：仅当飞书 `auto` 模式稳定运行后，出现高频的「依赖图可视化、历史 `snapshotAsOf` 时间轴回放、或本地 `code-problem` 保存自动 `verify`」刚需时再启动，且桌面端需兼顾 Windows 与 macOS。

---

## 3. 风险边界与工程纪律

1. **绝不双库、绝不双源真相**：SQLite 真库只有一个（`~/.learnloop/learnloop.sqlite`），原子定义真源只有 `atoms/*.yaml`（四线由 `scripts/gen-atoms.ts` 生成）。Obsidian Vault、Web 面板与 `content/*.md` 全部是单向派生视图。
2. **先可信，再自主**：判定三态（`pass / fail / unavailable`）与单写者写路径收口是后台自动化的硬前提，所有外部写入都须过 `observe → auto` 门禁。
3. **注意力红线**：遵循「尽可能少占人类注意力，尽可能多给价值」——忙时、免打扰时段、当日配额满、在途有题或连续两次未理睬时 100% 保持静默。
4. **类型门与测试门**：每次变更必须满足 `npm run check`（`tsc --noEmit` 零报错）与 `npx vitest run` 全量通过；调试一律使用 `--db <临时路径>`，严禁污染真库。
