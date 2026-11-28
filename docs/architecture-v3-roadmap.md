# LearnLoop v3 架构演进与改造规划：面向全能 CLI、桌面端与主动碎片化学习的 Super-Harness

> **文档状态**：Architecture & Roadmap Blueprint **v3.1**（2026-11-28 修订，原稿 2026-11-17）
> **当前基线**：M1–M6 已全量交付；M7（碎片计划、DeepSeek ASR/TTS/联网问答、URL 候选摄取）与 M8（常驻 `packages/daemon`、飞书卡片 2.0 + Toast + Typing 表情 + 双向/分段语音、学练分离、`observe → auto` 调度与共享库防护）已进入真实飞书运行阶段。
>
> **v3.1 对齐说明（与原稿 M5 设想的关键偏差与纠偏）**：
> 1. **包拓扑精简为 5 包**：未拆独立的 `packages/deepseek` 与 `packages/feishu`，语音/联网内聚在 `packages/agent/src/voice.ts`，飞书与常驻协调内聚在 `packages/daemon/`，零多余跨包胶水。
> 2. **只读隔离改用 `openSnapshot`**：实测 `pi-durable@1.6` 不支持 `createSession(..., { readOnly: true })`，纯读命令与导出脚本统一走 `node:sqlite` 只读连接 `backup()` 临时快照（`packages/durable/src/snapshot.ts`）。
> 3. **禁止调用 `Harness.root()`**：`Workspace.open` 约定最小的 ownerless conversation 为根会话承载 `MasteryDoc`，daemon 复用该根会话挂接 `MicroCheck` / `Scheduler` durable tasks，不另调 `harness.root()`。
> 4. **向真 Superagent（Router → 独立持久化 Worker Session）演进的下一阶段重点**：
>    - 保留确定性状态机处理高可靠短流程（`MicroCheck` 三态判分、`Scheduler` 遗忘曲线）；
>    - 将多轮陪学（`TutorDoc`）、长耗时摄取（`ingest`）与定时触发收敛到**按话题分片并发 + 统一 Router 分发 + 独立持久化会话**，并补齐 **`InterestDoc` 盲区回流闭环**；
>    - **M9（Web 工作台）/ M10（Desktop 桌面端）改为严格按需触发**：等飞书 `auto` 模式稳定跑满两周、出现明确可视化或本地保存自动 `verify` 痛点后再启动。

---

## 目录

1. [项目现状与设计基石（M1–M5 已落地基线与 M6/M7 纪律）](#1-项目现状与设计基石m1m5-已落地基线与-m6m7-纪律)
2. [外部技术与架构现状拆解](#2-外部技术与架构现状拆解)
   - 2.1 [DeepSeek 应用级 API 矩阵（2026-11-13 全量开放）](#21-deepseek-应用级-api-矩阵2026-11-13-全量开放)
   - 2.2 [DeepSeek Harness (`dsh`)：Cordis 插件微内核与 CLI/Web/Desktop 同构架构](#22-deepseek-harness-dshcordis-插件微内核与-cliwebdesktop-同构架构)
   - 2.3 [DeepSeek Super-agent (`dsh-superagent`)：Router-Worker 与主动事件流架构](#23-deepseek-super-agent-dsh-superagentrouter-worker-与主动事件流架构)
3. [核心架构辨析：`pi-durable@1.5` 与 `dsh` / `dsh-superagent` 是否冲突？](#3-核心架构辨析pi-durable15-与-dsh--dsh-superagent-是否冲突)
   - 3.1 [逐层对比：哪里重叠（冲突）、哪里互补（正交）](#31-逐层对比哪里重叠冲突哪里互补正交)
   - 3.2 [核心结论：用 `pi-durable@1.5` 原生原语实现 Super-agent 范式，零双内核冲突](#32-核心结论用-pi-durable15-原生原语实现-super-agent-范式零双内核冲突)
   - 3.3 [决定改造与扩建的六大模块](#33-决定改造与扩建的六大模块)
4. [目标系统架构详设（LearnLoop v3 Super-Harness）](#4-目标系统架构详设learnloop-v3-super-harness)
   - 4.1 [整体分层与 Monorepo 拓扑](#41-整体分层与-monorepo-拓扑)
   - 4.2 [数据平面与存储 Schema（单 `pi-durable` SQLite + Durable Docs）](#42-数据平面与存储-schema单-pi-durable-sqlite--durable-docs)
   - 4.3 [控制平面：常驻 Router、两阶段准入（Gate + Assessor）与注意力纪律](#43-控制平面常驻-router两阶段准入gate--assessor与注意力纪律)
   - 4.4 [执行平面：四类隔离 Worker 与全双工后台任务](#44-执行平面四类隔离-worker-与全双工后台任务)
   - 4.5 [个性化学习节奏与兴趣建模（`RhythmDoc` & `InterestDoc`）](#45-个性化学习节奏与兴趣建模rhythmdoc--interestdoc)
   - 4.6 [完备的 CLI、Web GUI 与 Electron Desktop 架构](#46-完备的-cliweb-gui-与-electron-desktop-架构)
5. [分阶段实施路线图（M6–M10）与验收标准](#5-分阶段实施路线图m6m10与验收标准)
6. [风险边界与工程纪律](#6-风险边界与工程纪律)

---

## 1. 项目现状与设计基石（M1–M5 已落地基线与 M6/M7 纪律）

> [!NOTE]
> **§1–§4 为 2026-11-17 初版 v3.0 调研与设计稿**，保留作架构演进背景参考。其中关于 `packages/deepseek` / `packages/feishu` / `packages/server` / `packages/web`、`createSession(..., { readOnly: true })`、`Harness.root()` 及 `RhythmDoc.pendingUnavailable` 的早期设想**已在落地中被纠偏**——当前实际拓扑、约束与里程碑排期一律以文首 **v3.1 对齐说明**、下文 **§5** 及 [AGENTS.md](../AGENTS.md) 为准。

LearnLoop 重构自早期 `adaptive-learning-agent`，目前 **M1–M5 已全部交付，基座已升级至 `@earendil-works/pi-durable@1.5.0` 与 `@earendil-works/chord@1.5.0`**。

### 1.1 现有包结构与已实现能力

| 模块 | 路径 | 当前职责与落地状态 |
| :--- | :--- | :--- |
| **核心领域层** | `packages/core` | - **知识原子（Knowledge Atom, KA）Schema**：支持 `concept`、`algorithm`、`derivation`、`project-skill` 四类原子，校验器 `parseAtom` 强制要求可执行的 `check`。<br>- **依赖图（Graph）**：Kahn 拓扑排序、环检测、反向依赖（`unlocks` 影响面）计算，由直接证据推导 `locked / ready / learning / done` 四态。 |
| **持久化层** | `packages/durable` | - 基于 `@earendil-works/pi-durable@1.5.0`（底层为 `@earendil-works/chord` 服务组合 + `node:sqlite` WAL 存储）。<br>- 定义 `MasteryDoc`（`scope: "conversation"`, `history: "rewindable"`, `fork: "asOf"`, `checkpointWhen: () => false`），支持追加式证据链（`recordEvidence`，支持 `at` 历史日期导入）与任意时点回读（`masteryAsOf`）。<br>- **掌握度硬规则**：同一类型 `check` 连续 2 次通过 → `done`；中途失败打断连胜计数。 |
| **Agent 闭环层** | `packages/agent` | - `llm.ts`：直连 OpenAI 兼容 `/chat/completions`，支持 `.env.omlx`（本地 Qwen3.8-27B）优先、`.env`（远端 `deepseek-flash`）回退。<br>- `tutor.ts`：苏格拉底式陪学导师（`guideTurn`）+ 鲁棒 JSON 解析器 `parseJudgeJson`。<br>- `check.ts`：支持 `code-problem`（子进程强制 UTF-8 跑真实测试脚本 `exit 0`）、`feynman`、`derivation`、`quiz`。<br>- `review.ts`：无状态 SM-2 简化遗忘曲线调度（全部从证据链推导 `streak`、动态 `ease ∈ [1.3, 2.8]` 与间隔 `1 → 3 → ×ease` 天）。<br>- `plan.ts`：四线并行节奏感知调度（`ml / agent / eval / arch` 每日 ≤2 线延续活跃或按优先级补齐 + `progress.md` 记录行生成）。<br>- `settle.ts`：`done` 原子自动沉淀为 `content/{concepts,algorithms}/<slug>.md` 教材小节。 |
| **CLI 与脚本层** | `packages/cli` & `scripts/` | - Node ≥ 23.6 原生 type stripping 直跑，`learnloop` 全局命令已支持 `status / next / study / check / review / plan / settle / import-done`。<br>- `scripts/gen-atoms.ts`：策展生成 59 个四线原子（总计 77 个真实原子，挂接 `../Interview_prep` 真实题解与 notebook）。<br>- `scripts/export-obsidian.ts`：单向幂等导出 Obsidian Vault 原型（保留用户批注块）。<br>- `scripts/record-check.mts` & `remove-evidence.mts`：外部 Agent/Cron 判分写入与误写修正工具。 |
| **评测体系** | `eval/` | - Wilson 置信区间、Cohen's $\kappa$、McNemar 精确检验；20 样本验证集实测本地 Qwen 与远端 `deepseek-flash` 一致达到 **Accuracy 0.90、F1 0.92、$\kappa = 0.78$**。 |

### 1.2 演进的主线纪律与待突破边界

仓内 `AGENTS.md` 已确立了极核心的工程演进铁律：**判定可信（M6）→ 状态可信（M6）→ 行为可信（M7）→ 运行可信（M7）**。
在此基础上，要让 LearnLoop 真正成为像 DeepSeek Harness 一样完备的个人全能 CLI、桌面端与主动碎片化学习系统，还需要突破四个边界：

1. **多模态与全能力 API 接入**：目前 `llm.ts` 仅支持纯文本 `chat/completions`。尚未接入 DeepSeek 刚开放的 **服务端联网深搜（Deep Thinking Search）**、**URL 阅读**、**文档切图解析（Files API）** 以及 **ASR 语音转写 / TTS 语音合成 / OCR**，导致通勤/散步时无法通过飞书语音进行费曼自测，也无法随手丢入一篇论文 PDF 或网页自动拆解生成候选原子（Ingest）。
2. **从单机 CLI 到「聊天 + 工作 + Coding + 学习」合一的主动式系统**：需要在 `pi-durable@1.5` 的 `Harness`、durable sleeps（`runtime.sleep`）与 `Task` 状态机之上，构建像 `dsh-superagent` 一样的 **Router（注意力守门人）+ 隔离 Worker** 协调层，让日常 Coding/问答中暴露的知识盲区自动回流到 LearnLoop，并在合适的碎片时间窗口通过飞书或桌面端主动触达。
3. **个性化节奏与兴趣的动态量化**：现有 `plan.ts` 解决了「四线每日 ≤2 线」的宏观学科排期，但尚未对微观碎片时间（如「现在在飞书上是 3 分钟微碎片还是在电脑前有 30 分钟整块时间」）、推送响应率退避（防打扰）以及近期提问/Coding 的动态兴趣热点建模。
4. **完备的 CLI、Web GUI 与 Electron 桌面应用形态**：需要像 `dsh` 一样提供可插拔的本地 Host 服务、浅色低饱和莫兰迪 Web 工作台，以及带 macOS 顶部菜单栏托盘（Menu Bar Tray）和全局呼出快捷键的原生桌面应用。

---

## 2. 外部技术与架构现状拆解

### 2.1 DeepSeek 应用级 API 矩阵（2026-11-13 全量开放）

DeepSeek 于 2026 年 11 月 13 日开放了支撑官方 App 的全套多模态与服务端工具 API，为 LearnLoop 提供了极低成本的原语支撑：

| 能力分类 | 接口 / 工具名称 | 核心技术规格与计费 | 在 LearnLoop v3 中的直接用途 |
| :--- | :--- | :--- | :--- |
| **主力模型与协议** | `deepseek-flash` (V4.1-Flash)<br>`deepseek-v4-pro` (V4-Pro) | - 1M 上下文 / 384K 最大输出；`flash` 原生支持多模态输入，闲时仅 `$0.15 / $0.60` 每百万 token。<br>- 同时兼容 **OpenAI Chat Completions**、**OpenAI Responses API**（原生适配 Codex 与 `apply_patch`）、**Anthropic Messages API**（`/anthropic/v1/messages`）。<br>- `reasoning_effort` 支持 `low / high / max` 三档调节。 | - **Router / 导师对话 / Judge / 快速问答**：默认用 `deepseek-flash`（按需开关 thinking 与 effort）。<br>- **复杂 Coding Worker / 深度数学推导**：挂载 `deepseek-v4-pro`。 |
| **服务端内置联网与深度搜索** | `deepseek_web_search`<br>`deepseek_read_url` | - 在请求 `tools` 中声明即可，**由 DeepSeek 服务端负责执行搜索、翻页与上下文组装**，客户端只需原样回传 `server_tool_calls`（含加密 `signature`）。<br>- 开启 thinking 时自动升级为 **Deep Thinking Search**：模型在多步思考中自主执行 `search` → `open_page` → `find_in_page`（最多约 20 步）核查事实。<br>- 按成功调用计费：`$0.75 / 1,000` 次搜索或网页抓取。 | - **聊天与调研 Worker**：零爬虫代码获得与 DeepSeek 网页版一致的带引用（`citations`）深度搜索。<br>- **链接原子化（URL Ingest）**：用户在飞书或桌面端丢入技术博客/PR 链接，直接提取核心概念生成候选 KA。 |
| **文档解析与多模态切图** | `POST /files`<br>(`text_recognition` / `rich_layout_recognition` / `user_data`) | - 支持上传 PDF、Word、PPT、图片（单文件 $\le 100\text{ MiB}$，$\le 1000$ 页），按页计费 `$0.225 / 1,000` 页。<br>- `rich_layout_recognition` **自动检测并裁剪文档中的图表/架构图**，按原文位置以内联图像块送入 `deepseek-flash`。<br>- `user_data` 免费将代码、CSV、XLSX、EPUB/MOBI 转为 Markdown（$\le 32\text{ MiB}$）。 | - **课件/论文原子化（Document Ingest）**：上传论文 PDF 或课程 PPT，保留公式与架构图上下文，自动拆解出 `derivation` / `concept` 原子群及依赖边。 |
| **独立语音与视觉原语** | `POST /v1/tools/asr`<br>`POST /v1/tools/tts`<br>`POST /v1/tools/ocr`<br>`POST /v1/tools/search` & `fetch` | - **ASR**：支持 16-bit WAV 与 **Ogg Opus**（与飞书原生语音格式一致），$\le 120\text{s}$，自动识别中英等 20+ 语言，限时价仅 **`$0.058 / 小时`**。<br>- **TTS**：支持 HTTP 整段或 `wss://` 流式输出 WAV/PCM/Opus，内置 `stella` / `tide` 音色，自动剥离 Markdown，限时价 **`$0.225 / 万字`**。<br>- **OCR**：返回逐页文本及归一化坐标 `<｜ref｜>...<｜box｜>[[x1,y1,x2,y2]]`。 | - **随身语音费曼自测（Voice Feynman Check）**：飞书发语音口述思路 → ASR 转写 → Judge 评分 → TTS 语音追问。<br>- **手写推导批改**：拍照上传手写数学推导 → OCR / 多模态识别 → `derivation` 逐步骤核验。 |

### 2.2 DeepSeek Harness (`dsh`)：Cordis 插件微内核与 CLI/Web/Desktop 同构架构

`deepseek-ai/deepseek-harness` (`dsh`) 展示了现代 Agent 应用如何同时做到**「高度可扩展」**与**「CLI / Web / Desktop 三端完美同构」**：

1. **Everything is a Plugin（Cordis IoC 容器）**：
   - 底层基于 `Cordis`，所有核心子系统均通过共享 `ctx` 注册为服务：`ctx.sessions`（会话存储）、`ctx.systemPrompt`（提示词与工具 Schema 组装）、`ctx.tools`（受控工具管线）、`ctx.agentLoop`（Turn/Step 驱动器）、`ctx.llm`（模型适配层）。
   - 插件注册具有**可逆副作用（Reversible Effects）**：卸载插件时自动清理其挂载的路由、事件监听、工具与 Prompt 片段。
2. **Append-only Session Event Log（事件溯源）**：
   - 会话不是简单的 `messages[]` 数组，而是不可变的事件流。模型历史由 `deriveMessages()` 动态投影；失败/取消的调用记录为 `assistant/attempt` 而不污染模型上下文，天然支持 fork、replay 与 Trajectory 视图。
3. **CLI / Web Host / Electron Desktop 共享单运行时（Single-Host Wrapper 模式）**：
   - **统一入口**：`dsh` CLI 是唯一的启动器，通过 `--profile <web|headless|sdk|acp>` 决定挂载哪些插件束（Bundles）。
   - **Web 架构分离**：后端为 `host/`（HTTP 路由、RPC 网关、SSE 流式推送），前端为 `client/`（基于 Slot 插槽体系的模块化 UI：左侧工作区/会话导航、中间对话与工具树/轨迹视图、右侧文档预览/沙箱浏览器/后台任务面板）。
   - **Desktop 极简封装（`apps/desktop`）**：Electron 桌面端**不维护第二套后端**。主进程通过 `RunAsNode` 子进程直接拉起共享的 CLI Profile Runner（监听 OS 随机空闲端口），通过 Node IPC 传递启动注入与生命周期，渲染进程通过自定义协议转发请求到该本地 Web Host，同时提供原生菜单、系统托盘、全局快捷键与本地目录选择器。

### 2.3 DeepSeek Super-agent (`dsh-superagent`)：Router-Worker 与主动事件流架构

`deepseek-ai/dsh-superagent-prototype` 是构建在 Harness 之上的主动式多任务协调层，其核心设计哲学（`docs/000-philosophy.md`：**"take as little human attention as possible, and give as much value as possible"**）解决了「如何让 Agent 主动服务但绝不骚扰人类」的难题：

1. **Router（主会话）与 Worker（执行会话）职责劈裂**：
   - **Router（1 个常驻轻量会话）**：剥夺文件写入、Shell 执行与子 Agent 权限，Prompt 极短（仅负责路由：`accept / attach / stop / ignore`）。只做全局记忆、注意力守门人与消息转发器，支持对并发到达的输入进行 **Prefill Batching**。
   - **Worker（每个任务 1 个独立会话 + 独立工作目录）**：拥有完整工具链。**Worker 绝不直接对人发消息**，仅通过受控原语向主控汇报状态（`progress / waiting / ready / blocked / failed` / `unavailable`）。
2. **Thread Subscription（话题订阅与旁路直投）**：
   - 某个话题（如飞书群聊/单聊话题 `root_id`）的首个事件经 Router 决定接单并分配给某个 Worker 后，该 Worker **Subscribe（订阅）** 该话题。**该话题下的后续追问由代码直接旁路投递给该 Worker**，完全绕过 Router，实现低延迟、零信息损耗的多轮连续交互。
3. **两阶段准入（Two-stage Admission）与 `observe → auto` 演进**：
   - **第一阶段（Deterministic Gate）**：纯代码规则毫秒级过滤（是否属于已订阅话题跟进、是否为显式指令、是否处于免打扰或超过配额）。
   - **第二阶段（Assessor Judgement）**：仅对隐式候选事件（`inferred`）交由模型按准则评估，且默认以 **`observe`（影子模式：仅记录“本应采取什么动作”供人审阅，不实际打扰）** 启动，验证稳定后再切 `auto`。
4. **5 秒自动转后台的全双工执行（Full-duplex Backgrounding）**：
   - Worker 中运行超过 5 秒的前台耗时命令自动转为后台任务，立即释放会话槽位以响应用户的新消息。

---

## 3. 核心架构辨析：`pi-durable@1.5` 与 `dsh` / `dsh-superagent` 是否冲突？

这是决定 LearnLoop v3 成败的最核心架构问题：**我们现有的 `@earendil-works/pi-durable@1.5.0`（+ `chord@1.5.0`）底座，与 DeepSeek 的 `dsh` 及 `dsh-superagent` 架构冲突吗？**

### 3.1 逐层对比：哪里重叠（冲突）、哪里互补（正交）

把三者放在显微镜下拆解，可以清晰看到它们在 4 个架构层次上的关系：

| 架构层次 | LearnLoop 现有底座 (`pi-durable@1.5` + `chord@1.5`) | DeepSeek Harness (`dsh` + `Cordis`) | DeepSeek Super-agent (`dsh-superagent`) | 冲突判定与取舍结论 |
| :--- | :--- | :--- | :--- | :--- |
| **L1：微内核与插件容器** | `@earendil-works/chord`（Context、ReplicatedState、RPC、服务组合）+ `pi-durable` 的 `Registry` / `defineExtension` / `defineTool` / `section` / `hook` / `wrapTool` | `@deepseek-ai/cordis`（Context、插件服务、可逆副作用） | 作为 Cordis Bundle 挂载在 `dsh` 上 | **直接重叠（二选一）**。<br>`pi-durable` 已经自带完整的 `Registry` + `Extension` 机制，若再引入 `dsh`/`Cordis` 会导致双容器冲突。**结论：保留 `pi-durable` + `chord`，不引入 `dsh` npm 包。** |
| **L2：会话、事件溯源与持久化存储** | `node:sqlite` (WAL) 单库；`Session` 单写者事务线（`commit` / `readOnly`）；不可变 `Entry`（分离 `model` 与 `data` 载荷，支持 `forkConversation`）；`Document`（`MasteryDoc` 等，支持 `rewindable` 与 `snapshotAsOf`）；`Submission`（内置 `InboxDoc` 排队、`requestId` 幂等去重、`steer/followUp/reject`） | `node:sqlite` / JSONL；`core/session` Append-only `SessionEvent` 日志；`deriveMessages()` 投影 | 自己在旁路又建了一个独立的 SQLite 库（存 `triggers / threads / tickets / mandates / effects` 5 张表 + 2s `Passes` 轮询泵） | **高度重叠（若照搬 Super-agent 的 SQLite 表会导致双库/双状态机冲突！）**。<br>`pi-durable@1.5` 的 `Task`（自带 `pending/running/waiting/completing/terminal` 状态机、`memo`、`sleep`、crash-loop 防护）、`Conversation`（自带 `owner: {conversationId, taskId}` 父子归属与 `abort` 级联取消）和 `Submission`（自带 `requestId` 幂等去重与 `InboxDoc`），**已经原生实现了 `dsh-superagent` 手写 SQLite Engine 90% 的底层机制！** |
| **L3：主动注意力机制与多会话协调模式** | 仅提供机制原语（Root Conversation + 子 Conversation + Task 树 + `runtime.sleep`），**未规定上层业务如何路由与防打扰** | 仅提供单会话内的 Agent Loop 与 subagent 委派，无跨通道主动调度 | **核心精华所在**：<br>1. `Router（只读主会话）+ Worker（隔离执行会话）` 职责劈裂<br>2. `Thread Subscription` 话题旁路直投<br>3. `Gate（代码门禁）+ Assessor（模型评估）` 两阶段准入<br>4. `observe → auto` 渐进信任与受控 `Outbox` | **完全互补（0 冲突）！**<br>这是纯正的上层架构模式（Design Pattern）。我们可以直接用 `pi-durable@1.5` 的 `root()` 会话做 Router、子 `Conversation` 做 Worker、`SessionDoc` 做 Thread 路由表、`Task` + `sleep` 做调度，完全无需搬入 Super-agent 那套面向多人团队的 `Ticket/Mandate/Policy` 重型表结构。 |
| **L4：CLI / Web / Desktop 同构交付壳层** | 仅有 `packages/cli` 命令行，无 Web Host 与桌面端 | **核心工程范本**：<br>1. CLI 统一 Profile 启动器<br>2. 模块化 `host/` + `client/` (Slot UI)<br>3. Electron `RunAsNode` 零重复后端桌面端包装 | 注入了一个 Ticket 状态 Web 面板 | **完全互补（0 冲突）！**<br>利用 `pi-durable@1.5` 原生的 `watch()`、`watchDoc()`、`watchTaskGraph()` 与 `viewState()`（基于 `chord` 的实时流式状态同步），可以直接驱动 Web GUI 与 Electron 桌面端。 |

### 3.2 核心结论：用 `pi-durable@1.5` 原生原语实现 Super-agent 范式，零双内核冲突

通过上述源码级对比，回答非常明确：

1. **如果生搬硬套 `dsh` 和 `dsh-superagent` 的代码（再开一个 SQLite 库、再搞一套 `Ticket/Trigger/Effect` 轮询表和 `Cordis` 容器），一定会与现有的 `pi-durable` 产生严重的「双状态机、双数据库、双事件循环」冲突**——这也是仓内 `AGENTS.md` 明确否决「直接搬入 Trigger/Ticket/Policy/Panel 多人团队事件机器」的根本原因。
2. **但如果采用「以 `pi-durable@1.5` 为唯一内核，用它的原生原语去承载 `dsh` 的三端同构壳层与 `dsh-superagent` 的 Router-Worker 注意力范式」，则不仅 0 冲突，反而比 DeepSeek 官方原型更干净、更紧凑！**

具体映射关系（`Super-agent 概念` $\longrightarrow$ `pi-durable@1.5 原生原语`）如下：

- **单写者 Engine + 事务提交** $\longrightarrow$ 直接就是 `pi-durable` 的 `Session.commit(tx => ...)`；纯读命令与面板查询走 `createSession(storage, { readOnly: true })`。
- **Router 主会话 vs Worker 隔离会话** $\longrightarrow$ `Harness.root()`（`ROOT_CONVERSATION_ID`）即常驻 **Router 会话**（挂载只读路由 Extension）；每个学习/Coding/工作任务通过 `createConversation({ ownership: { kind: "task", taskId } })` 创建隔离的 **Worker 会话**，天然具备父子归属、独立 `cwd` 与 `Conversation.abort()` 级联中止能力（无需额外发明 `Mandate` 表，因为单人系统的授权者就是你自己，`Conversation.abort()` 就是一键撤回授权）。
- **Trigger 幂等接收与排队** $\longrightarrow$ 直接使用 `Conversation.submit({ type: "input", requestId: "<feishu_msg_id>", content, whenBusy: "followUp" })`，`pi-durable` 内置 `submissionByRequest` 自动按 `requestId` 幂等去重，并通过 `InboxDoc` 排队。
- **2 秒 `Passes` 轮询泵与 Cron** $\longrightarrow$ 直接使用 `pi-durable@1.5` 的 `defineTask` + `runtime.sleep(until, ctx)`（durable sleeps + `onWake`），到期精准唤醒，无需每 2 秒空转扫库，且自带 crash-loop 保护。
- **Web / Desktop 实时状态同步** $\longrightarrow$ 直接使用 `pi-durable@1.5` 的 `conversation.watch(ctx)`、`session.watchDoc(MasteryDoc, ...)` 与 `harness.watchTaskGraph(ctx)`，一行代码把精确帧推送给 Web 前端与桌面托盘。

### 3.3 决定改造与扩建的六大模块

基于「单 `pi-durable@1.5` 内核 + DeepSeek 全能力 API + Super-agent 注意力范式 + 同构 CLI/Web/Desktop」的清晰定位，决定改造与新增以下六个模块：

| 编号 | 模块名称 | 改造/新增内容 |
| :--- | :--- | :--- |
| **1** | **DeepSeek 全能力客户端 (`@learnloop/deepseek`)** | 升级现有 `llm.ts` 体系：完整支持 DeepSeek V4.1 的 **SSE 流式输出**、**Thinking 档位控制（`low/high/max`）**、服务端 **`deepseek_web_search`（含 Deep Thinking Search）**、**`deepseek_read_url`**、**`/files`（`rich_layout_recognition` 文档切图解析）**，以及独立 **`/v1/tools/asr`（原生 Ogg Opus 语音转写）**、**`/v1/tools/tts`（流式语音合成）**、**`/v1/tools/ocr`** 与 **`/v1/tools/search` & `fetch`**。严格对齐 M6 的 `pass / fail / unavailable` 三态错误词表。 |
| **2** | **多模态知识摄取与原子策展 (`ingest` 管道)** | 支持丢入网页链接、arXiv PDF、课程 PPT、手写笔记图片或日常聊天/Coding 片段，调用 DeepSeek File Parsing + Deep Thinking Search 自动拆解生成候选原子（写入 `atoms/.candidates/` 或生成 `scripts/gen-atoms.ts` 的 `ROWS` 补丁），校验 `parseAtom` 与 DAG 无环后由人确认入库。 |
| **3** | **基于 `pi-durable` 的 Router-Worker 协调层** | 不造第二套 SQLite 表，直接在 `@learnloop/durable` 与 `@learnloop/agent` 上使用 `pi-durable` 的 `Harness` / `Extension` / `Task` 构建 **1 个 Root Router + 4 类专职 Worker Extension（`Learn / Chat / Coding / Work`）**。通过 `SessionDoc` 维护轻量 `ThreadRouteDoc`（飞书话题 ID $\leftrightarrow$ `ConversationId` 映射），实现与 `dsh-superagent` 完全一致的「首条消息 Router 派单、后续消息旁路直投 Worker」机制。 |
| **4** | **个性化学习节奏与盲区画像 (`RhythmDoc` & `InterestDoc`)** | 在 `MasteryDoc` 旁新增两个 `SessionDoc`：<br>- **`RhythmDoc`**：追踪各时段响应延迟、互动时长、免打扰窗口、每日主动推送配额，以及 **`observe → auto` 审计日志**（先在 `observe` 模式记录「本应推送什么」，人工验证无误再切 `auto`）。<br>- **`InterestDoc`**：记录日常 Chat/Coding 暴露的 `weaknessSignals`（隐式知识盲区）与主题权重，结合 `plan.ts` 的四线纪律与碎片时长预估（3 分钟语音微碎片 vs 25 分钟整块时间）做精准推荐。 |
| **5** | **飞书 IM 随身通道 (`@learnloop/feishu`)** | 对接飞书单聊/群聊事件与消息发送：支持在通勤路上用飞书**直接发语音完成 Feynman/Quiz 检验**（Opus 语音 → DeepSeek ASR → Judge 三态评分 → `recordEvidence` → 可选 TTS 语音回复），支持随手转发链接/PDF 触发 `ingest`，并在 `auto` 模式下按 `pi-durable` durable sleep 准时推送到期微复习。 |
| **6** | **完备的 CLI + 莫兰迪 Web 工作台 + Electron 桌面端** | - **CLI (`packages/cli`)**：补齐 M6/M7 规划的 `history <atom>`、三问排序 `status/plan`、`ingest`、`chat`、`daemon`、`web`、`desktop`。<br>- **Host & Web (`packages/server`, `packages/web`)**：基于 `pi-durable` 的 `watch` / `readOnly Session` 提供本地 HTTP/SSE 服务与浅色低饱和莫兰迪三栏 Web 界面（结合已有的 Obsidian 投影提供双视图体验）。<br>- **Desktop (`apps/desktop`)**：采用 `dsh` 同款 Electron `RunAsNode` 零重复后端包装，集成 macOS 顶部菜单栏微学习托盘（Menu Bar Tray）与全局快捷键 `Cmd+Shift+L`。 |

---

## 4. 目标系统架构详设（LearnLoop v3 Super-Harness）

### 4.1 整体分层与 Monorepo 拓扑

项目在现有 `packages/{core,durable,agent,cli}` + `scripts/` + `eval/` 基础上平滑演进，严格保持 **Node ≥ 23.6 原生 Type Stripping 源码直跑** 的工程传统：

```text
learnloop/
├── package.json
├── tsconfig.json
├── AGENTS.md                       # 仓内维护纪律、gotchas 与四级演进台阶
├── imports.yaml                    # 历史进度可考据导入清单
├── atoms/                          # 77+ 知识原子库 (*.yaml) + 候选队列 (atoms/.candidates/)
├── content/                        # settle 自动沉淀的教材与讲义
├── scripts/
│   ├── gen-atoms.ts                # 四线原子策展生成表 (ROWS)
│   ├── export-obsidian.ts          # Obsidian Vault 单向幂等投影
│   ├── record-check.mts            # 外部判分写入工具 (将升级支持 observe/auto)
│   └── remove-evidence.mts         # 误写证据修正工具
├── packages/
│   ├── core/                       # [保留+扩展] KA Schema、DAG 拓扑、掌握度推导、碎片粒度匹配纯函数
│   ├── durable/                    # [保留+扩展] pi-durable@1.5 封装：Workspace (支持 readOnly)、MasteryDoc、RhythmDoc、InterestDoc、ThreadRouteDoc、durable sleep Tasks
│   ├── deepseek/                   # [新增] DeepSeek 全家桶 SDK：Chat/Responses/Messages (SSE), WebSearch/DeepSearch, ReadURL, Files, ASR, TTS, OCR
│   ├── agent/                      # [改造] Loop 核心动作 (study/check/plan/review/settle/ingest) + Router/Worker Extensions (Learn, Chat, Coding, Work)
│   ├── feishu/                     # [新增] 飞书 IM 双向通道：事件接收、Opus 语音/文件下载、Thread 旁路路由、幂等回执发送
│   ├── server/                     # [新增] 本地 Host 服务：基于 pi-durable Watch 的 HTTP/SSE/WebSocket 网关
│   ├── web/                        # [新增] 浅色莫兰迪三栏 Web 工作台（对话/语音/工具流 + 原子卡片/历史时间轴/复习队列）
│   └── cli/                        # [升级] 统一启动器与全功能 CLI
├── apps/
│   └── desktop/                    # [新增] Electron 桌面应用壳（RunAsNode 托管 server + macOS 状态栏微学习托盘 + 全局快捷键）
└── eval/                           # [保留+扩展] Judge κ 回归体系、Ingest 拆解质量评测
```

### 4.2 数据平面与存储 Schema（单 `pi-durable` SQLite + Durable Docs）

**核心原则：整个系统只有 `~/.learnloop/learnloop.sqlite` 这一个 SQLite 数据库，全部通过 `pi-durable@1.5` 的 `Session`（写路径）或 `createSession(storage, { readOnly: true })`（只读路径）访问，绝不建立第二套旁路 SQLite 库。**

在 `packages/durable` 中，利用 `defineDoc` 定义四类持久化文档：

1. **`MasteryDoc`（已有，`scope: "conversation"`, `history: "rewindable"`, `fork: "asOf"`）**：
   - 存储每个原子的 `state: "learning" | "done"`、`evidence: EvidenceEntry[]`、`lastPassedAt`。
   - **M6 关键强化**：当 `judge` 发生网络超时或格式解析失败（`unavailable` / `judgeError: true`）时，**绝不写入 `evidence`**，保护「连续 2 次同类型通过 → `done`」的计数不被网关抖动清零；可恢复的待重判状态记入下方 `RhythmDoc.pendingUnavailable`。
2. **`RhythmDoc`（新增，`scope: "session"`，学习节奏、注意力门禁与 `observe→auto` 审计）**：
   ```ts
   export type RhythmValue = {
     /** 主动模式开关：默认 "observe"（仅记录 would_trigger 不发通知），验证稳定后切 "auto" */
     proactiveMode: "observe" | "auto";
     /** observe 模式下记录的影子决策日志，供人审阅校准 */
     observedLog: { at: string; atomId: string; reason: string; action: "would_push_review" | "would_push_gap" }[];
     /** 24 小时历史响应率与平均作答时长分布 */
     hourlyActivity: number[];
     /** 最近主动推送反馈：accepted / snoozed / ignored */
     proactiveHistory: { at: string; atomId: string; outcome: "accepted" | "snoozed" | "ignored" }[];
     /** Judge unavailable 待重判记录（status 命令第一屏可见） */
     pendingUnavailable: { at: string; atomId: string; check: string; reason: string }[];
     /** 免打扰时段与每日主动触达上限（默认 ≤ 2 次/天） */
     quietHours: { start: number; end: number };
     dailyProactiveCap: number;
   };
   ```
3. **`InterestDoc`（新增，`scope: "session"`，动态兴趣与跨工作流盲区信号）**：
   ```ts
   export type InterestValue = {
     /** 四线与细分技术标签的近期活跃权重 */
     tagWeights: Record<string, { weight: number; updatedAt: string }>;
     /** 从日常 Chat 追问或 Coding 报错中捕获的隐式知识盲区线索 */
     weaknessSignals: {
       id: string;
       at: string;
       sourceConversationId: number;
       summary: string;
       relatedAtomId?: string;
       status: "open" | "resolved";
     }[];
   };
   ```
4. **`ThreadRouteDoc`（新增，`scope: "session"`，借鉴 `dsh-superagent` 的话题订阅路由表）**：
   ```ts
   export type ThreadRouteValue = {
     /** 外部话题 key（如 "feishu:om_xxx" 或 "desktop:quick"）到 pi-durable ConversationId 的映射 */
     routes: Record<string, {
       conversationId: number;
       workerKind: "learn" | "chat" | "coding" | "work";
       atomId?: string;
       updatedAt: string;
     }>;
   };
   ```

### 4.3 控制平面：常驻 Router、两阶段准入（Gate + Assessor）与注意力纪律

吸收 `dsh-superagent` 的核心思想，但去除了多人团队冗余的审批流，专为**个人心流保护**定制两阶段准入：

```text
输入源：飞书消息(文字/Opus语音/PDF/URL)  |  桌面快捷键投喂  |  pi-durable onWake 到期唤醒
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Stage 1: Deterministic Gate (纯代码确定性路由，0 Token 消耗)                │
├─────────────────────────────────────────────────────────────────────────────┤
│ 1. 查 `ThreadRouteDoc`：该飞书话题/会话是否已绑定活跃 Worker Conversation？ │
│    ──► 【是】直接调用 `conversation.submit()` 旁路直投给该 Worker！         │
│ 2. 用户显式发起的新消息（飞书单聊发话、丢链接、发语音、CLI/Desktop 提问）： │
│    ──► 【是】进入 Root Router 会话识别意图并创建对应 Worker Conversation。  │
│ 3. 内部 `onWake` 主动唤醒（SM-2 复习到期 / Coding 盲区信号）：              │
│    - 是否有正在 `running` 的 Coding / Study 会话？（有则顺延 sleep 1h）     │
│    - 是否处于 `quietHours` 或今日已达 `dailyProactiveCap`？（是则拦截）     │
│    - 最近 2 次主动推送是否均未响应（`ignored`）？（是则静默退避 24h）       │
│    - 若 `proactiveMode === "observe"`：仅写入 `RhythmDoc.observedLog`，返回 │
│    ──► 全部通过且为 `auto` 模式，进入 Stage 2 组装微学习推送                │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Stage 2: Root Router (`ROOT_CONVERSATION_ID`, 跑 `deepseek-flash`)          │
├─────────────────────────────────────────────────────────────────────────────┤
│ - 极简只读工具集：`route_to_learn` / `route_to_chat` / `route_to_coding` /  │
│   `route_to_ingest` / `snooze_proactive`                                    │
│ - 创建或复用子 Conversation，写入 `ThreadRouteDoc`，将结果通过幂等回执发出  │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 4.4 执行平面：四类隔离 Worker 与全双工后台任务

在 `pi-durable@1.5` 的 `Harness` 中，通过 `defineExtension` 注册四套隔离的 Worker 能力束，按 Conversation 的 `AgentState.extensions` 动态挂载：

1. **`LearnWorker`（核心非线性学习闭环）**：
   - **12-Factor 增强陪学（对齐 M6 计划）**：
     - 自动将历史 `evidence` 中最近 2 条未通过的 `note`（薄弱点反馈）注入 `studySystemPrompt`；
     - 支持 `/hint` 中性求助指令（仅给方向性引导，不落 fail 证据）；
     - 超过 12 轮对话自动触发上下文渐进摘要（或利用 `pi-durable` 的 `CompactionTask`）。
   - **随身语音费曼自测（Voice Feynman Check）**：
     - 用户在飞书或桌面端托盘发送一条 60 秒语音 → 调用 DeepSeek `/v1/tools/asr`（原生支持飞书 Ogg Opus）转成文本 → 送入 `judge()` → 得到 `pass / fail / unavailable` 三态结果：
       - 若为 `unavailable`（网络故障/截断）：写入 `RhythmDoc.pendingUnavailable`，提示稍后重判，**绝不污染连胜计数**；
       - 若为 `pass / fail`：写入 `MasteryDoc`，并用精简文字（可选附带 DeepSeek `/v1/tools/tts` 合成的语音）回复点评与追问。
   - **多模态 Ingest（材料转原子）**：
     - 接收 URL、PDF/PPT 或截图 → 调 DeepSeek `deepseek_read_url` 或 `/files`（`rich_layout_recognition` 连图带公式解析）+ `deepseek_web_search`（Deep Thinking Search） → 自动生成候选 YAML 或 `gen-atoms.ts` 行定义。

2. **`ChatWorker`（日常百科与深度联网研究）**：
   - 挂载 `deepseek-flash` + 服务端 `deepseek_web_search` 与 `deepseek_read_url`。
   - 当你在日常问答中连续追问某个属于四线（`ml / agent / eval / arch`）或算法的概念时，对话结束钩子（`afterResponse`）静默提取一条 `weaknessSignal` 写入 `InterestDoc`。

3. **`CodingWorker`（代码开发、长任务后台化与盲区反哺）**：
   - 挂载 `deepseek-v4-pro`（支持 OpenAI Responses API 与 `apply_patch`）。
   - **长命令后台化**：利用 `pi-durable` 的 `createTask(..., { background: true })` 与 `ToolTask` 流式输出窗口（`outputWindow`），执行超过 5 秒的测试/训练命令不阻塞当前交互；用户随时可通过 `conversation.abort(ctx, { background: true })` 一键终止。
   - **Coding → LearnLoop 盲区闭环**：当本地 `verify` 测试脚本或单元测试因某类典型算法/框架原理报错时，自动关联或推荐对应的知识原子。

4. **`WorkWorker`（文档、论文与 Obsidian 协同）**：
   - 处理论文阅读、课程笔记整理，并可触发 `export-obsidian.ts`（走 `readOnly` Session）将最新掌握状态与 `content/` 讲义单向同步至 Obsidian Vault。

### 4.5 个性化学习节奏与兴趣建模（`RhythmDoc` & `InterestDoc`）

将现有的 `packages/agent/src/plan.ts`（四线宏观调度）与微观碎片上下文结合，形成双层个性化调度器：

1. **宏观层（保持 `plan.ts` 四线纪律不变）**：
   - 严格遵守「每天最多 2 条线、延续昨日活跃线、`ml > agent > eval > arch` 优先级、未选线记 `—` 不补课不追赶」的防弃坑法则。
2. **微观层（碎片时长与模态自适应匹配）**：
   - 在今日选定的 1–2 条线及到期 `due` 原子池内，根据当前交互入口动态排序：
     - **飞书移动端 / 桌面托盘快速呼出（预估可用时长 3–5 分钟）**：优先挑出 `check.type` 为 `quiz` 或 `feynman`、支持纯语音/短文本作答的原子，直接以「一句话问题」发起微检验。
     - **CLI / 桌面主工作台（预估可用时长 20–30 分钟）**：优先推 `code-problem` 与 `derivation` 原子，联动本地代码仓库与手写推导图片批改。
     - **热点共鸣加权**：若某原子的 `tags` 命中 `InterestDoc` 中最近 48 小时产生的 `weaknessSignals`，在同线就绪原子中置顶推荐。

### 4.6 完备的 CLI、Web GUI 与 Electron Desktop 架构

直接借鉴 `deepseek-harness` (`dsh`) 的 **Single-Host Wrapper** 工程结构，让一套核心代码同时呈现为专业 CLI、Web 工作台与 macOS 原生桌面应用：

#### 1. 完备的 CLI 命令体系（`packages/cli`）

在现有 8 个子命令基础上，按 M6–M10 渐进扩展：

```bash
# ── 1. 核心学习闭环（M1-M6，纯读命令全部强制走 readOnly Session） ──
learnloop status              # 按「三问」排序：1.需要我做什么(今日plan+到期review+unavailable项) 2.健康概览 3.引导
learnloop plan [--lines a,b]  # 四线节奏感知今日计划 + progress.md 记录行
learnloop history <slug>      # [M6 新增] 基于 durable snapshotAsOf 回放该原子的完整证据演变时间轴
learnloop next [--limit N] [--line a,b] [--minutes 5|30]
learnloop study <slug> [--voice]               # 苏格拉底陪学（支持 /hint、fail 反馈注入、语音对话）
learnloop check <slug> [--voice|--image <p>]   # 检验（三态 pass/fail/unavailable、语音费曼、推导图识别）
learnloop review [--all]                       # SM-2 遗忘曲线复习队列
learnloop settle [slug]                        # 沉淀教材到 content/
learnloop import-done [--manifest <file>]      # 历史进度幂等导入
learnloop export [--vault <dir>]               # 单向幂等导出 Obsidian Vault（只读开库）

# ── 2. 多模态摄取与全能助手（M7-M8） ──
learnloop ingest <url|pdf|ppt|image|md>        # 调用 DeepSeek Files/ReadURL/DeepSearch 拆解候选原子
learnloop chat [prompt] [--search] [--deep]    # DeepSeek V4.1 极速问答 / Deep Thinking Search
learnloop code <task>                          # 启动带盲区捕获的 Coding Worker 会话

# ── 3. 常驻守护、Web 与桌面端（M7-M10，对标 dsh） ──
learnloop daemon <start|stop|status> [--mode observe|auto]  # 启动 pi-durable onWake 调度与飞书通道
learnloop web [--port 3180]                    # 启动本地浅色莫兰迪 Web 工作台
learnloop desktop                              # 启动 Electron 桌面应用
```

#### 2. 浅色莫兰迪 Web GUI 工作台（`packages/server` + `packages/web`）

- **色彩与视觉纪律**：采用低饱和莫兰迪浅色系（暖灰底 `#F5F5F3`、白卡 `#FFFFFF`、鼠尾草绿 `#6B8E78` 表示 `done`、雾霾蓝 `#5B7C99` 表示 `learning`、琥珀灰 `#C89D7C` 表示 `unavailable/due`），消除视觉疲劳。
- **三栏同构布局**：
  - **左栏（四线进度与通道）**：顶部展示「今日两线计划（`planDay`）」与到期复习徽标；中部切换 `Learn / Chat / Coding / Ingest` 会话列表；底部显示飞书连接状态与 `observe / auto` 模式切换开关。
  - **中栏（全双工交互区）**：渲染流式对话、DeepSeek 思考过程折叠块、联网引用卡片（`citations`）、内联语音录制/TTS 播放条，以及一键 `/hint`、`/check` 按钮。
  - **右栏（原子检视与时间轴）**：基于 `session.watchDoc(MasteryDoc)` 实时展示当前原子的上下游 1 跳依赖、历史证据链时间轴（可拖动滑块调 `snapshotAsOf` 查看任意历史时点状态）、关联教材 `content/*.md` 预览及后台运行中的 Task 状态图（`watchTaskGraph`）。

#### 3. Electron 桌面端架构（`apps/desktop`）

采用 `dsh` 验证过的 **Electron `RunAsNode` 包装器模式**：
- **零重复后端**：Electron 主进程直接以子进程方式启动 `packages/server`，渲染进程加载 `packages/web` 页面，CLI 与 Desktop 共享同一个 `~/.learnloop/learnloop.sqlite`（通过本地 Server 串行化写操作，CLI 只读命令走 `readOnly` 直读）。
- **macOS 专属原生能力**：
  1. **Menu Bar Tray（顶部状态栏常驻微学习窗）**：状态栏直接显示今日剩余待办（如 `📖 ml·eval (2)`）。点击弹出轻量卡片，无需切出当前工作窗口即可按住说话完成 1 分钟语音费曼复检。
  2. **全局快捷键 `Cmd+Shift+L`（随手投喂框）**：在浏览器看论文或在 IDE 写代码时一键呼出，粘贴 URL / 截图 / 报错文本即后台触发 `ingest` 或记入 `InterestDoc.weaknessSignals`。
  3. **本地代码保存即验（Auto-Verify Watcher）**：在学习 `code-problem` 原子时，桌面端自动 `fs.watch` 对应的 `../Interview_prep/...` 代码文件，编辑器按下 `Cmd+S` 即自动在后台跑 `verify` 并在右上角弹出通过提示。

---

## 5. 分阶段实施路线图（v3.1 重排：M6–M11）与验收标准

严格遵循 `AGENTS.md` 中**「判定可信 → 状态可信 → 行为可信 → 运行可信」**的递进纪律。自 **M9 起不受旧版 v3（Web / Electron）排期约束**，按当前真实演进需求重新编号；Web 工作台、桌面端与 Obsidian 投影统一归入「按需可选视图层」，不占用主线里程碑。

### M6：判定与状态可信 + 12-Factor 陪学加固（✅ 已交付）
- **交付内容**：Judge 三态分离（`pass / fail / unavailable` + `UnjudgedDoc`）、12-Factor 陪学增强（fail 反馈注入、`/hint`、渐进摘要）、`openSnapshot` 真库只读快照隔离、`status/plan` 三问排序与 `history <slug>`、文档一致性 vitest 门禁；基座升至 `pi-durable@1.6.0`。

### M7：多模态语音与碎片摄取（🚧 进行中）
- **已落地**：碎片计划 `next --minutes`、DeepSeek ASR / TTS / 联网问答（已实测）、URL 候选原子摄取（`atoms/.candidates/`）、飞书双向语音（语音进 → 语音回）与分段语音讲解（`speech.ts` + `ffmpeg` Opus 转码）。
- **收官项**：确认飞书 `im:resource` 上传权限并完成真实语音回复端到端验证。

### M8：飞书常驻协调与注意力门禁（🚧 进行中）
- **已落地**：`learnloop daemon`（Router 两阶段准入、学练分离、`MicroCheck` 与 `Scheduler` durable tasks、事务性 `OutboxDoc`、`observe → auto` 影子推演、共享库单实例锁与 id 对齐）、飞书卡片 JSON 2.0（原生代码块 + 按钮即时 Toast 反馈 + 思考中 `Typing` 表情）。
- **收官标准**：观察期内只修 bug、不加新入口；在真实飞书单聊中连续运行 1–2 周，审阅 `learnloop rhythm` 影子日志与转化指标（推送响应率、到期复习按时完成率、`learning → done` 天数）后平稳切入 `--mode auto`。

### M9：运行可信与结构收口（v3.1 重排，先于并发与新入口）
- **目标**：还清「运行可信」阶段的结构债，解除跨进程共享库的私有反射依赖，为后续自动化打牢底座。
- **实施内容**：
  1. **拆瘦 `daemon.ts` 与时间纪律门禁**（✅ 已落地）：发件箱投递（`outbox.ts`）、陪学运行时（`tutoring.ts`）独立成模块；全仓统一本地日期（`localDate`）并加 daemon 时钟纪律源码扫描测试。
  2. **单写者收口**：daemon 运行时提供轻量本地写入口，终端写命令经其转发，逐步解除 `shared-db.ts` 对 `pi-durable` 私有字段的反射依赖。
  3. **外部写路径受控化与运行指标**：为 `scripts/record-check.mts` 补齐 `observe/auto` 与 `unavailable` 三态；在 `learnloop rhythm` 增加推送响应率、到期按时率与 `learning → done` 平均天数统计。
- **验收标准**：daemon 与 CLI 并发写无覆盖风险；所有外部写入均经过三态与门禁校验。

### M10：话题并发、陪学续接与隐式盲区闭环（v3.1 重排）
- **目标**：消除慢任务全局阻塞，让重启后的多轮陪学不断线，并按真实使用证据决定是否接入盲区回流。
- **实施内容**：
  1. **按 `threadKey` 分片并发与长任务异步化**：消除全局单一 `chain` 阻塞，将网页/文档摄取改为异步回执任务。
  2. **陪学多轮上下文持久化**：将进行中的多轮陪学 history 与摘要持久化进 `TutorDoc`（除非明确推翻 `AGENTS.md`「不做」清单里「study/check 不迁 pi agent runtime」的决定，否则不另建独立 Worker Conversation）。
  3. **按需落地 `InterestDoc`（带触发条件）**：仅当真实日志中观察到「连续多次在问答中追问同一四线概念」时再启动——从问答与错题追问提取 `weaknessSignals` 与标签权重，接入 `planFragment` 与主动推荐排序。
- **验收标准**：慢摄取任务执行期间其他话题与卡片按钮无阻塞；daemon 重启后多轮陪学上下文无缝续接。

### M11：深度多模态摄取与推导批改（新规划）
- **目标**：扩展碎片学习的输入边界，覆盖论文/讲义与手写推导类原子。
- **实施内容**：
  1. **文档切图摄取**：接入 DeepSeek `/files`（`rich_layout_recognition`），支持 PDF/PPT 自动拆解候选原子，并支持将候选 `deps` 挂接至既有原子图。
  2. **候选策展闭环**：提供 CLI 辅助命令预览、校验并合并 `atoms/.candidates/` 至正式原子库或 `scripts/gen-atoms.ts`。
  3. **手写推导批改**：接入飞书图片消息与 DeepSeek `/v1/tools/ocr`（或视觉模型），支持移动端拍照完成 `derivation` 类型检验。
- **验收标准**：丢入一篇论文 PDF 生成关联既有图谱的合格候选原子；飞书发送手写推导照片可完成三态判分与反馈。

### 按需可选视图层（不占主线里程碑）
- **Obsidian 投影收编（`learnloop export`）**：保持现有触发条件——连续两周在 Vault 中真实复习/查阅图谱后收编。
- **Web 工作台与桌面端（原 M9 / M10）**：仅当飞书 `auto` 模式稳定运行后，出现高频的「依赖图可视化、历史 `snapshotAsOf` 时间轴回放、或本地 `code-problem` 保存自动 `verify`」刚需时再启动，且桌面端需兼顾 Windows 与 macOS。

---

## 6. 风险边界与工程纪律

1. **绝不双库、绝不双源真相**：SQLite 真库只有一个（`~/.learnloop/learnloop.sqlite`），原子定义真源只有 `atoms/*.yaml`（四线由 `scripts/gen-atoms.ts` 生成）。Obsidian Vault、Web 面板与 `content/*.md` 全部是单向派生视图。
2. **先判定可信（M6），再谈自动化（M8）**：在 Judge 三态分离（`pass / fail / unavailable`）和只读会话保护落地前，不开启后台自动写库，防止错误判定污染证据链。
3. **注意力红线（Attention Discipline）**：遵循 `dsh-superagent` 的核心哲学——**“尽可能少占人类注意力，尽可能多给价值”**。主动推送必须先过 `observe` 模式验证；即使切入 `auto` 模式，忙时、免打扰时段、当日配额满或连续两次未理睬时 100% 保持静默。
4. **类型门与测试门**：每次变更必须满足 `npm run check`（`tsc --noEmit` 零报错，涵盖 `packages/`、`scripts/`、`eval/`）与 `npx vitest run` 全部通过；调试一律使用 `--db /tmp/...`，严禁污染真库。
