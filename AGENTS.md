# AGENTS.md

# Discuss Before Diverging

- **Hard circuit breaker on reasoning & scouting**: When a request leaves ≥ 2 plausible product, scope, or architectural interpretations:
  1. **Stop simulating branches in `<thought>`**: State each plausible fork and its core trade-off in 1 sentence — do NOT mentally design implementation details, edge cases, or speculative refactors for unchosen paths.
  2. **Cap pre-alignment scouting to 1 pass**: Run at most ≤ 3 direct file reads or 1 parallel read-only subagent batch (`research` / `Explore`) to verify codebase facts before asking. *(Full parallel scouting for unambiguous tasks remains unrestricted.)*
  3. **Zero unrequested scope**: Never invent hypothetical future requirements or bundle "while we're here" cleanups.
- **Single-turn check-in (overrides `superpowers:brainstorming` multi-turn/no-menu rule)**: Unless the user explicitly asks for open brainstorming or an interactive design interview (e.g., `/grill-me`), share known codebase facts in 2–3 sentences and resolve ambiguity in **one** check-in (merging any model or execution-mode recommendation into the same check-in):
  - **Finite choices (approaches, scope boundary, execution mode)**: Call the structured question tool (`ask_question` / `AskUserQuestion` / `AskQuestion`) with 2–4 concrete options, `(Recommended)` first.
  - **Open intent ("what goal do you want?")**: Ask 1 concise plain-text question without steering options.

在 learnloop 仓内工作的 agent 读这里。项目定位见 [README.md](./README.md)，日常使用节奏见 [docs/usage.md](./docs/usage.md)；本文件只放维护迭代需要的约定，以及环境本身说不出来的 gotcha。

## 命令

```bash
npm install --ignore-scripts
npm run check                          # tsc --noEmit，提交前的类型门
npx vitest run                         # 测试
learnloop <cmd>                        # npm link（packages/cli 里，一次性）后可用
node packages/cli/src/index.ts <cmd>   # 未 link 时的等价形式
learnloop daemon                       # 常驻的 Router-Worker（终端通道；--channel feishu 见 docs/usage.md）
learnloop rhythm                       # 主动触达的节奏设置与影子决策日志
node --experimental-strip-types eval/run.ts self-check        # eval stats 与数据集不变量自检（快，不调 LLM）
node --experimental-strip-types eval/run.ts judge [--prod]    # judge 回归，真实 LLM（.env）；--prod 模拟无参考答案生产条件；--dry-run 走桩
```

无构建步骤：Node ≥ 23.6 原生跑 .ts，源码即运行时。atoms 目录默认取 cwd 下的 `./atoms`（不存在则 `~/.learnloop/atoms`），仓内免 `--atoms`。

## 原子库是生成物

四线原子（`ml-*` / `agent-*` / `eval-*` / `arch-*` / `quant-*` 前缀）由 `scripts/gen-atoms.ts` 的 `ROWS` 数据表生成，重跑幂等覆盖同名文件。**改这些原子改 `ROWS` 再重跑脚本**——直接编辑这些 yaml 会在下次生成时被静默覆盖。leetcode 与前置概念原子（`lc*` 及无前缀）是手写的，直接改 yaml。

daemon 或 `learnloop ingest` 摄取链接/文档生成的只是**候选**，放在 `atoms/.candidates/`（加载器不读这个子目录）。用 `learnloop candidates list|show|check|promote` 预览、校验或提升入库（默认拒绝覆盖 `ROWS` 生成的 slug，需 `--to-rows` 显式输出片段并进 `ROWS`）。

## gotchas

- code-problem 的 `verify` 相对路径以 atoms 目录的**父目录**为 cwd 解析——`../Interview_prep/...` 依赖该仓与本仓同级 clone；执行默认 30s 超时（`DEFAULT_CODE_TIMEOUT_MS`），超时终止子进程树并判 `fail`。
- 掌握与日期口径：首次冲 `done` 须**跨天连续 2 次同类型通过**（`last.at !== today`，防同日复述注水）；已是 `done` 后复习失败保持 `done` 且 `lastPassedAt` 不变（靠 `review` 持续提醒，不重锁下游）。所有日期切片一律用 `@learnloop/core` 的 `localDate()`（按本地日历切日，禁止用 `toISOString().slice(0, 10)` 导致东八区凌晨 0–8 点落到前一天）。
- `~/.learnloop/learnloop.sqlite` 是真实掌握状态（rewindable 证据链）。调试一律 `--db <临时路径>`，真库保持原样。
- 纯读命令（status / next / review / plan / history / rhythm / settle / export）与 `learnloop web` 的 GET 只读接口、导出脚本一律经 `openSnapshot`（`packages/durable/src/snapshot.ts`，库不存在时退回 `EMPTY_READER`）：node:sqlite 只读连接 → `backup()` 成临时快照 → pi-durable 打开快照。pi-durable 的 open 会迁移 schema、写 WAL，又没有可用的只读 session（`createSession` 无 `readOnly` 选项；存储层 `mode: "read-only"` 初始化即失败）——别为了「只是读」直接 `Workspace.open` 真库。
- 真库首次被 pi-durable ≥1.4 打开会自动迁移 SQLite schema 到 v2，**之后不可回滚**到 ≤1.3.0——动基座版本前先备份真库。1.5 ↔ 1.6 同为 v2：learnloop 只写自有 doc，实测两版互相可读写（2026-11-23 副本验证）；官方不保证的是「1.6 写过 `pi.tool` v4 / `pi.generation` v3 的库」。
- 真库第一次被 `learnloop daemon` 打开：迁移 schema v2，并写入 pi-durable 自己的任务文档（经 Harness 创建的会话带 `pi.agent` 文档）。此后上一条「1.5 ↔ 1.6 互相可读写」的结论需重验。
- chord 1.6 起根入口不再转出 context 子模块：`Context` / `BACKGROUND_CONTEXT` 一律从 `@earendil-works/chord/context` 引。
- `content/` 是 settle 的 LLM 生成产物；`imports.yaml` 导入幂等（已有证据自动跳过）。两者都可安全重生成。
- `.env.omlx` → `.env` → `.env.local` 按序加载且不覆盖已有 key（本地 oMLX 优先、远端 fallback）；前两个在 `.gitignore` 里。
- 判分故障是判定三态里的 `unavailable`（原因词表在 `packages/core/src/verdict.ts`）：不写证据链，记在 `UnjudgedDoc`。新增任何写证据的路径都走 `recordEvidence`（要和别的东西放进同一个 commit 时用 `commitEvidence`）——它会顺手清掉该原子同类型的未判定项。
- `llm.ts` 的 `chat()` 只返回正文，绝不返回 `reasoning_content`：思考占满输出额度时正文为空，以前会把一大段英文推理当成导师的话回给学生并记进历史。空正文且是被截断会加倍额度重试一次，仍为空就抛错——陪学走 `askTutor`（返回提示，不让会话崩掉），检验落三态的 `unavailable`。新增调用 `chat()` 的地方要自己决定怎么向用户解释这个错误。
- `LEARNLOOP_BASE_URL` 要带 `/v1`：代码里拼的是 `${baseUrl}/chat/completions`；不带 `/v1` 会打到网关的网页首页，返回 200 但内容是 HTML。
- daemon 是单库：pi-durable 的 `Harness` 继承自 `Session`，`Workspace.open(harness, ctx)` 让 durable task 与证据读写共用一个会话。任务挂在 mastery 的根会话上，**daemon 不要调 `harness.root()`**——根会话的约定是「最小的 ownerless conversation」（见 `Workspace.open`），多出一个更小的会话 mastery 就读丢了。
- **单写者收口（`packages/durable/src/bridge.ts`）**：pi-durable 明言「一个存储同一时刻只能有一个进程写，没有跨进程锁」。不再靠跨进程双写或反射 `pi-durable` 私有字段，改为单写者写代理：
  - 同一个库同一时刻只能有一个 daemon，由 `<库>.daemon.lock`（记 PID + 启动时间）挡掉重复实例；`startDaemon` 的 `initialMode` 在拿锁之后统一写入。
  - daemon 启动时 `Workspace.ensureDocs()` 把 learnloop 自己的文档一次建齐（当前共 7 份：含 `InterestDoc` 与带 `active` 的 `TutorDoc`；新增一种文档要登记进 `ALL_DOCS`，测试对着源码数 `defineDoc`），随后启动仅绑定 `127.0.0.1` 随机空闲端口 + 32 字节一次性 Bearer token 的本地写代理（`startWriteBridge`），把 `{ pid, at, port, token }` 原子写入锁文件。
  - 终端写命令（`study` / `check` / `rhythm --mode/--cap/--quiet` / `import-done`）、`learnloop web` 显式带 `{ record: true }` 的 `POST /api/verify/:slug` 与维护脚本（`scripts/record-check.mts` / `scripts/remove-evidence.mts`）统一走 `openWritableWorkspace(db)`：检测到活跃 daemon 且写代理健康时经本地 HTTP RPC 转发进 daemon 唯一会话（零缓存陈旧、零 id 撞号、零跨进程写锁竞争）；daemon 活着但写代理不可达时直接报错拒绝双写；无 daemon 时直开 SQLite。
  - 会话报废是致命的：daemon 记一行原因并调 `onSessionFailed`，CLI 以非零状态码退出。别在报废的会话上接着跑。
- `harness.waitForIdle()` 在有常驻任务时永不返回（调度器永远活着，睡着也算）。等任务安静要扫 `tx.scanTasks()` 的状态并按真实时间设上限，见 `daemon.ts` 的 `idle()`；空转固定次数在真实时钟下不够。
- durable task 的定义是模块级的（`defineTask`），拿不到运行时对象：daemon 启动时 `setHost()` 登记依赖，任务阶段里 `requireHost()` 取。一个进程只跑一个 daemon。
- tsconfig 的 lib 是 ES2022：`findLast` / `toSorted` 这类 ES2023 方法没有类型，用倒序循环。
- 主动找人的规则都在 `packages/daemon/src/rhythm.ts` 的 `canPush`，默认 observe（不真推，但拿同一套规则在影子记录上推演，`learnloop rhythm` 能看到每一步）。新增任何会主动触达的路径都必须先过它。题超时与调度器醒来可能在同一瞬间，门禁里「刚超时、还没结清」那条就是防调度器抢在前面再推一道的。学生自己要的题不在触达记录里，所以调度器 `nudge` 与 `MicroCheck.ask` 各另查一遍话题绑定：有题在等就让位。题目没送到记成 `undelivered`，不算「没理会」、不累计退避。
- Node 的 fetch 不走系统代理：daemon 里丢 GitHub 之类的链接可能抓取超时，需要 `NODE_USE_ENV_PROXY=1` 或直连网络。
- 飞书通道（`packages/daemon/src/feishu.ts`）：SDK 只用于长连接；收发、取 token、下载/上传语音、发卡片、更新卡片走开放平台的 HTTP 接口。逻辑有单测（假传输层），SDK 调用有类型检查。单聊基础三项权限：`im:message.p2p_msg:readonly`（收单聊）、`im:message:send_as_bot`（发消息/卡片/回复）、`im:message:readonly`（下载资源——**不是** `im:resource`）；订阅选长连接**并**加事件 `im.message.receive_v1` + 回调 `card.action.trigger`。`LEARNLOOP_FEISHU_OPEN_ID` 可选，配了就只理这个人。
  - 卡片：发件箱里带 `card` 的消息发成交互卡片 **JSON 2.0**（支持流式 CardKit 2.0 打字机、原生代码块、按钮 Toast 反馈与 Typing 表情），按钮 `value` 带 `act` / `thread` / `atom`。回调经同一条长连接转入站消息，点过后收掉按钮。
  - 发语音（已接进 daemon：`speech.ts` 分段清理 + `outbox.ts` `speakText`）：DeepSeek TTS 出 `wav`/`pcm` → 本机 `ffmpeg` 转 Opus、`ffprobe` 读时长 → 上传时带 `file_type=opus` 与 `duration`（毫秒）→ 发 `msg_type=audio`（只放 `file_key`）。需要 `im:resource` 或 `im:resource:upload` 权限与本机 `ffmpeg`。
- 主动触达发到哪（`RhythmDoc.homeThreadKey`）：显式配置的会话优先；否则 daemon 把学生第一次发来消息的「主场」会话（终端默认话题、飞书单聊，`InboundMessage.home`）记住。不知道去向时调度器只等不推。
- **daemon 里凡是和时间有关的判断都走 Harness 的时钟**（`startDaemon` 的 `options.now`，测试里是假钟）：任务里的 `runtime.now()`、发件箱过期/退避/时间戳、`composePlan` / `composeStatus` / `planFragment` / `ingestUrl` 全算在内；`tests/clock-discipline.test.ts` 对源码做静态扫描门禁（墙钟例外须注 `// clock-allow:`）。发件箱重试定时器经 `options.setRetryTimer` 注入。
- **睡到「过去某一刻」的任务不等定时器，下一次 commit 就醒**：调度器 `plan` 睡到 `min(到期时刻, now + RECHECK)`，到期时刻已经过去时就是这样。学生发「来一题」的那几个 commit 可能把调度器叫醒，它在题目落库前读到「话题上没有题」而建了推送任务——由 `MicroCheck.ask` 的第二道检查作废（记成没送到）。想让测试确定，先让调度器睡到一个未来的时刻（比如启动时不知道去向，它会等十分钟）。
- Router 的显式命令（来一题 / 讲解 / 计划 / 状态 / 停）先于话题绑定匹配：有题在等时发「计划」，题照旧等着；发「讲解」则先把题收掉（看过讲解再答不算数）。清掉话题绑定只认「绑定仍指向这道题」，并且那道题找不到时不能抛错（绑定可能是它了结的那一步进程退出时留下的）。
- **「学」和「练」是两个意图，别再合回去**：想学、想弄懂（`study`）交给陪学（`tutoring.ts`），想做题、被考（`micro`）才出题。新增入口时守住这条：评估器分 `learn` / `practice`，显式命令里「学习」「讲解」「讲讲 X」都是学。`TutorDoc` 持久化每个话题最近问的哪道题、作答与判分，以及进行中的多轮陪学会话 `TutorDoc.active`（`history` 上限 `TUTOR_HISTORY_LIMIT = 24`、`summary`、`summarizedCount`、`atomId`、`startedAt`）；daemon 冷启动/重启后懒恢复并校验 TTL，切题/停止/过期时清除。
- **话题分片并发与多模态异步流**：`daemon.ts` 按 `threadKey` 维护 `threadChains`（同话题严格 FIFO、不同话题并发不互阻塞）；URL 与文档摄取走 `runAsyncIngest` + `inFlightJobs`（先回执、后台跑，不阻塞其他话题与卡片按钮，`daemon.idle()` 同时排空 durable tasks 与 `inFlightJobs`）。文档解析走 DeepSeek `/v1/files`（本地 `.md`/`.txt` 零网络直读），手写推导批改走 `/v1/tools/ocr` + 可选视觉回退（`ocrImage`），OCR 失败或空文本均落三态 `unavailable` 且不关闭在途题目。
- 判分的**判定**与**反馈**是两回事：判定标准要严（证据链不能注水），反馈要辩证（`JUDGE_FEEDBACK_RULES`：先肯定、再指差、给方向性提示，不评价人）。改反馈的写法之后要重跑 `eval/run.ts judge`（以及 `--prod` 无参考答案基线），确认准确率没被语气带偏。标题措辞在 `verdictTitle`，不要写回「❌ 未通过」。

## 代码地图

| 路径 | 职责 |
|---|---|
| `packages/core` | atom schema + 校验、依赖图（拓扑/环检测/状态推导）、判定三态词表（`verdict.ts`）、本地日期（`date.ts`）——纯函数，无 IO |
| `packages/durable` | pi-durable 封装：Workspace、`WorkspaceClient` 统一接口、证据链状态机（`recordEvidence` 带 `at` 支持历史导入；`commitEvidence` / `commitUnjudged` 供事务内调用；`removeEvidence`）、7 份 session doc（含 `TutorDoc.active` 陪学持久化与 `InterestDoc` 盲区信号）、只读快照与历史回放（`snapshot.ts`：`replayMasteryAsOfDate` / `masteryAsOf` / `rootEntryIds`）、单写者锁与 `127.0.0.1` 本地写代理（`bridge.ts`） |
| `packages/agent` | loop 动作：study 陪学（fail 反馈注入 / `/hint` / 渐进摘要）、聊天里的陪学讲解（`tutor.ts`：开场讲解 + 答疑）与判分反馈规则、check 检验（三态 + 代码超时）、plan 节奏调度与碎片计划（`planFragment`，支持 `InterestDoc` 盲区加权）、review 遗忘曲线、settle 沉淀、候选策展（`candidates.ts`）、Obsidian 只读投影（`obsidian.ts`）、语音/联网/文档解析/手写 OCR（`voice.ts`） |
| `packages/cli` | 参数解析与命令分发（`index.ts`，help 文本也在这里）；命令实现在 `commands/`（含 `ingest` / `candidates` / `web` / `export`），status / plan / history / rhythm 指标的纯计算在 `view.ts`，本地莫兰迪 Web 工作台（只读快照看板 + 时间轴回放 + 保存即验 SSE + CSRF/Host 防护）在 `web/` |
| `packages/daemon` | 常驻的 Router-Worker：Router（`router.ts` 确定性门禁 + `assessor.ts` 模型评估）、主动触达门禁（`rhythm.ts`）、durable task（`tasks.ts`：`MicroCheck` / `Scheduler`）、发件箱投递与重试（`outbox.ts`）、陪学持久化运行时（`tutoring.ts`）、语音清理分段（`speech.ts`）、URL/文档摄取与既有图谱 `deps` 挂接（`ingest.ts`）、通道抽象与飞书（`channel.ts` / `feishu.ts`，含 `audio`/`image`/`file`）、错误说明（`errors.ts`）、话题分片并发与接线（`daemon.ts`） |
| `apps/desktop` | 跨平台（Windows / macOS）Electron `ELECTRON_RUN_AS_NODE=1` 桌面封装，直接拉起 `learnloop web --port 0 --json-ready` 并提供托盘/菜单栏与全局快捷键 |
| `eval/` | 全链路评测（judge 含 `--prod` 无参考答案模式、router 路由、agent 行为护栏；stats 含 Wilson CI / κ / McNemar） |
| `scripts/gen-atoms.ts` | 四线原子策展层（见上节；由 `tests/atoms-library.test.ts` 校验与 `atoms/*.yaml` 逐字同步）；外部写脚本 `record-check.mts`（默认 `observe` + 三态）与 `remove-evidence.mts` 均走单写者入口；`export-obsidian.ts` 委托 `packages/agent/src/obsidian.ts` |
| `tests/` | 仓库级一致性测试：文档与代码地图（`docs-consistency.test.ts`）、真实原子库与 `ROWS` 同步（`atoms-library.test.ts`）、daemon 时钟纪律（`clock-discipline.test.ts`）、外部写脚本门禁与三态（`record-check.test.ts`） |

## 推进方向（2026-11 定）

主线：从人驱动 CLI 走向可信的半自动学习系统，按四级台阶——**判定可信 → 状态可信 → 行为可信 → 运行可信**，顺序不可换：自主性必须建立在判定完备与写路径受控之上。

- **已交付进度（唯一真源）**：见 [docs/milestones.md](./docs/milestones.md)（append-only）。
- **现行架构取舍与后续规划**：见 [docs/architecture-v3-roadmap.md](./docs/architecture-v3-roadmap.md)（本文件不重复维护具体里程碑进度）。
- 设计纪律参考 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（docs 000/001）与 pi-durable changelog；架构取舍保持 Router-Worker 用自有模块 + pi-durable task/sleep/signal，不迁 pi agent runtime。

**不做**（否决记录，防重议；有新证据再翻案并更新此处）：

- Trigger/Ticket/Policy/Panel 事件机器——单人工具授权即操作者本人，搬来是负资产
- vault 作为原子源（方案 B / Phase 3）——除非「在 Obsidian 里创作原子」成为真实周常需求
- study/check 迁 pi agent runtime——自有 `chat()` 封装够用，只借它的失败词表
- 数值化掌握分数——证据推导的 done/learning 二态 + 遗忘曲线已覆盖，分数引入校准负担
- M6 前置未齐时做常驻 daemon——自动化会建在脏判定上（M6 交付之后才启动，2026-11-24）

## 提交约定

conventional commits，中文主题，scope 用包名（`feat(agent,cli): …` / `fix(durable): …` / `docs(cli): …`）；里程碑推进带「M5 阶段N」式标注，交付记录追加进 [docs/milestones.md](./docs/milestones.md)。
