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
node --experimental-strip-types eval/run.ts self-check   # eval stats 自检（快，不调 LLM）
node --experimental-strip-types eval/run.ts judge        # M4 judge 回归，真实 LLM（.env）；加 --dry-run 走桩
```

无构建步骤：Node ≥ 23.6 原生跑 .ts，源码即运行时。atoms 目录默认取 cwd 下的 `./atoms`（不存在则 `~/.learnloop/atoms`），仓内免 `--atoms`。

## 原子库是生成物

四线原子（`ml-*` / `agent-*` / `eval-*` / `arch-*` / `quant-*` 前缀）由 `scripts/gen-atoms.ts` 的 `ROWS` 数据表生成，重跑幂等覆盖同名文件。**改这些原子改 `ROWS` 再重跑脚本**——直接编辑这些 yaml 会在下次生成时被静默覆盖。leetcode 与前置概念原子（`lc*` 及无前缀）是手写的，直接改 yaml。

daemon 摄取链接生成的只是**候选**，放在 `atoms/.candidates/`（加载器不读这个子目录）。入库要么并进 `ROWS`，要么作为手写原子拆进 `atoms/`。

## gotchas

- code-problem 的 `verify` 相对路径以 atoms 目录的**父目录**为 cwd 解析——`../Interview_prep/...` 依赖该仓与本仓同级 clone。
- `~/.learnloop/learnloop.sqlite` 是真实掌握状态（rewindable 证据链）。调试一律 `--db <临时路径>`，真库保持原样。
- 纯读命令（status / next / review / plan / history / rhythm）与导出脚本一律经 `openSnapshot`（`packages/durable/src/snapshot.ts`）：node:sqlite 只读连接 → `backup()` 成临时快照 → pi-durable 打开快照。pi-durable 的 open 会迁移 schema、写 WAL，又没有可用的只读 session（`createSession` 无 `readOnly` 选项；存储层 `mode: "read-only"` 初始化即失败）——别为了「只是读」直接 `Workspace.open` 真库。
- 真库首次被 pi-durable ≥1.4 打开会自动迁移 SQLite schema 到 v2，**之后不可回滚**到 ≤1.3.0——动基座版本前先备份真库。1.5 ↔ 1.6 同为 v2：learnloop 只写自有 doc，实测两版互相可读写（2026-11-23 副本验证）；官方不保证的是「1.6 写过 `pi.tool` v4 / `pi.generation` v3 的库」。
- 真库第一次被 `learnloop daemon` 打开：迁移 schema v2，并写入 pi-durable 自己的任务文档（经 Harness 创建的会话带 `pi.agent` 文档）。此后上一条「1.5 ↔ 1.6 互相可读写」的结论需重验。
- chord 1.6 起根入口不再转出 context 子模块：`Context` / `BACKGROUND_CONTEXT` 一律从 `@earendil-works/chord/context` 引。
- `content/` 是 settle 的 LLM 生成产物；`imports.yaml` 导入幂等（已有证据自动跳过）。两者都可安全重生成。
- `.env.omlx` → `.env` → `.env.local` 按序加载且不覆盖已有 key（本地 oMLX 优先、远端 fallback）；前两个在 `.gitignore` 里。
- 判分故障是判定三态里的 `unavailable`（原因词表在 `packages/core/src/verdict.ts`）：不写证据链，记在 `UnjudgedDoc`。新增任何写证据的路径都走 `recordEvidence`（要和别的东西放进同一个 commit 时用 `commitEvidence`）——它会顺手清掉该原子同类型的未判定项。
- `llm.ts` 的 `chat()` 只返回正文，绝不返回 `reasoning_content`：思考占满输出额度时正文为空，以前会把一大段英文推理当成导师的话回给学生并记进历史。空正文且是被截断会加倍额度重试一次，仍为空就抛错——陪学走 `askTutor`（返回提示，不让会话崩掉），检验落三态的 `unavailable`。新增调用 `chat()` 的地方要自己决定怎么向用户解释这个错误。
- `LEARNLOOP_BASE_URL` 要带 `/v1`：代码里拼的是 `${baseUrl}/chat/completions`；不带 `/v1` 会打到网关的网页首页，返回 200 但内容是 HTML。
- daemon 是单库：pi-durable 的 `Harness` 继承自 `Session`，`Workspace.open(harness, ctx)` 让 durable task 与证据读写共用一个会话。任务挂在 mastery 的根会话上，**daemon 不要调 `harness.root()`**——根会话的约定是「最小的 ownerless conversation」（见 `Workspace.open`），多出一个更小的会话 mastery 就读丢了。
- **这个库不是 daemon 独占的**：终端里的 learnloop 命令是第二个写进程（`study` 每次新建一个会话、追加 entry；`check` / `review` 改证据链），而 pi-durable 明言「一个存储同一时刻只能有一个进程写，没有跨进程锁」。与别的进程共用库的打开方式是一处实现（`packages/durable/src/shared-storage.ts`：`openSharedStorage`，配 `documentRetentionMs: 0`）——daemon、CLI 的 `openWritable` 与 scripts 的写脚本都走它；`packages/daemon/src/shared-db.ts` 转出它、只留单实例锁：
  - 读过的文档用完即丢（`documentRetentionMs: 0`）。默认会在内存里留十分钟，而调度器每十分钟必读一次证据链，缓存等于永不失效——daemon 拿旧的原子记录当底稿写回，终端里刚记的证据就被盖掉（临时库上实测丢过一条）。
  - 发 id 之前先把计数器抬到库里的实际进度（按 pi-durable 的内部结构读，`shared-db.test.ts` 有哨兵测试，升级后内部一变就红）。默认各进程各记一个计数器：终端里学一次，daemon 再建任务就发出一个已被占用的 id，pi-durable 把它当致命错误，整个会话报废。
  - 启动时 `Workspace.ensureDocs()` 把 learnloop 自己的文档一次建齐；新增一种文档要登记进 `ALL_DOCS`（测试对着源码数 `defineDoc`）。
  - 库旁边有个锁文件（`<库>.daemon.lock`，记 PID + 心跳 mtime），同一个库同一时刻只起一个 daemon。持有者每隔 5 秒刷新一次 mtime；认领不删别人的锁——持有者活着直接退让，锁文件空/坏/持有者已死也要等过 10 秒宽限期才接管（覆盖首次启动「创建到写完」的空文件窗口），接管前再校验一次 mtime 没被别人刷新。不引 fs-ext/proper-lockfile 这类原生绑定依赖。
  - 会话报废是致命的：daemon 记一行原因并调 `onSessionFailed`，CLI 以非零状态码退出。别在报废的会话上接着跑。
  - 两个进程同时改同一个原子的那几毫秒仍然互相覆盖：现有对齐（id 计数器、文档不缓存）只保证**严格交替**写不丢不撞；同一时刻**重叠**写仍可能丢证据或撞 ID 报废会话。单人工序里碰不上，但 M9 开 watch（常驻并发写）之前必须先收敛成单写（另开任务）。
  - 写探针时别在 daemon 进程里用同步方式起子进程（`execFileSync`）：事件循环被卡住，文档缓存的清理跑不了，读出来是旧的。
- `harness.waitForIdle()` 在有常驻任务时永不返回（调度器永远活着，睡着也算）。等任务安静要扫 `tx.scanTasks()` 的状态并按真实时间设上限，见 `daemon.ts` 的 `idle()`；空转固定次数在真实时钟下不够。
- durable task 的定义是模块级的（`defineTask`），拿不到运行时对象：daemon 启动时 `setHost()` 登记依赖，任务阶段里 `requireHost()` 取。一个进程只跑一个 daemon。
- tsconfig 的 lib 是 ES2022：`findLast` / `toSorted` 这类 ES2023 方法没有类型，用倒序循环。
- 主动找人的规则都在 `packages/daemon/src/rhythm.ts` 的 `canPush`，默认 observe（不真推，但拿同一套规则在影子记录上推演，`learnloop rhythm` 能看到每一步）。新增任何会主动触达的路径都必须先过它。题超时与调度器醒来可能在同一瞬间，门禁里「刚超时、还没结清」那条就是防调度器抢在前面再推一道的。学生自己要的题不在触达记录里，所以调度器 `nudge` 与 `MicroCheck.ask` 各另查一遍话题绑定：有题在等就让位。题目没送到记成 `undelivered`，不算「没理会」、不累计退避。
- Node 的 fetch 不走系统代理：daemon 里丢 GitHub 之类的链接可能抓取超时，需要 `NODE_USE_ENV_PROXY=1` 或直连网络。
- 飞书通道（`packages/daemon/src/feishu.ts`）：SDK 只用于长连接；收发、取 token、下载语音、发卡片、更新卡片走开放平台的 HTTP 接口。逻辑有单测（假传输层），SDK 调用有类型检查。2026-11-24/25 用真实应用验证了**文字收发、收语音条并转写、答完题看判分**；卡片按钮的真实点按也走通了（2026-11-25：点「再试一次」出题、点「看讲解」出讲解卡片、点「我试试」出刚讲的那块）。机器人身份需要的三项权限：`im:message.p2p_msg:readonly`（收单聊消息事件）、`im:message:send_as_bot`（发消息、发卡片、回复）、`im:message:readonly`（下载消息里的资源——官方文档列的是 `im:message` / `im:message:readonly` / `im:message.history:readonly` 三选一，**不是** `im:resource`，那是上传用的）。订阅方式选长连接**并且**要加事件 `im.message.receive_v1`：只开了长连接、没加事件时，日志里一样只有 `ws client ready`，却一条消息也收不到。`LEARNLOOP_FEISHU_OPEN_ID` 可选，配了就只理这个人（open_id 会打印在 daemon 日志的入站行里）。
  - 卡片：发件箱里带 `card` 的消息发成交互卡片（`cardJson`，JSON 1.0 结构），按钮的 `value` 里带 `act` / `thread` / `atom`。学生点按钮 → 飞书经同一条长连接推来 `card.action.trigger` → `parseCardAction` → 转成一条带 `button` 的入站消息，和发消息走同一条路（去重、串行、收尾）。点过的卡片用 `PATCH /im/v1/messages/:id` 把按钮收掉；进程重启后找不到那张卡片的内容，只是不收按钮。README 里「长连接不支持回调订阅」是旧话——SDK 自己的 Channel 模块就是在长连接的分发器上注册这个回调的。
  - 发语音（**还没接进 daemon**，另一个会话用临时脚本实测过）：DeepSeek 合成只出 `wav` / `pcm` → ffmpeg 转成 Opus（wav 直接传返回 234001）→ ffprobe 读出时长 → 上传时带 `file_type=opus` 与 `duration`（毫秒；放在发送消息的 content 里会被忽略，回执时长记 0）→ 发 `msg_type=audio`，content 里只放 `file_key`。需要 `im:resource` 或 `im:resource:upload` 权限，并且依赖本机的 ffmpeg。
- 主动触达发到哪（`RhythmDoc.homeThreadKey`）：显式配置的会话优先；否则 daemon 把学生第一次发来消息的「主场」会话（终端默认话题、飞书单聊，`InboundMessage.home`）记住。不知道去向时调度器只等不推。
- **daemon 里凡是和时间有关的判断都走 Harness 的时钟**（`startDaemon` 的 `options.now`，测试里是假钟）：任务里的 `runtime.now()`、发件箱里的过期与退避重试时刻都算在内。混进 `Date.now()` 在生产里看不出差别，测试里两套时钟对不上——题目刚写进发件箱就被当成过期丢掉。发件箱的重试定时器因此也经 `options.setRetryTimer` 注入，测试把它挂在假钟上。
- **睡到「过去某一刻」的任务不等定时器，下一次 commit 就醒**：调度器 `plan` 睡到 `min(到期时刻, now + RECHECK)`，到期时刻已经过去时就是这样。学生发「来一题」的那几个 commit 可能把调度器叫醒，它在题目落库前读到「话题上没有题」而建了推送任务——由 `MicroCheck.ask` 的第二道检查作废（记成没送到）。想让测试确定，先让调度器睡到一个未来的时刻（比如启动时不知道去向，它会等十分钟）。
- Router 的显式命令（来一题 / 讲解 / 计划 / 状态 / 停）先于话题绑定匹配：有题在等时发「计划」，题照旧等着；发「讲解」则先把题收掉（看过讲解再答不算数）。清掉话题绑定只认「绑定仍指向这道题」，并且那道题找不到时不能抛错（绑定可能是它了结的那一步进程退出时留下的）。
- **「学」和「练」是两个意图，别再合回去**：想学、想弄懂（`study`）交给陪学，想做题、被考（`micro`）才出题。以前评估器的「想学」一律映射到出题——学生答错后说「给我讲讲这一块」，换来的是同一道题再出一遍（2026-11-24 用户在飞书里遇到的）。新增入口时守住这条：评估器分 `learn` / `practice`，显式命令里「学习」「讲解」「讲讲 X」都是学。陪学的上下文在 `TutorDoc`（每个话题最近问的哪道题、学生怎么答的、判分说了什么），讲解卡片上「我试试」出的就是刚讲的那块。
- 判分的**判定**与**反馈**是两回事：判定标准要严（证据链不能注水），反馈要辩证（`JUDGE_FEEDBACK_RULES`：先肯定、再指差、给方向性提示，不评价人）。改反馈的写法之后要重跑 `eval/run.ts judge`，确认准确率没被语气带偏（2026-11-25 复跑：20 样本中 18 条出了判定且全部正确，另 2 条 unavailable 未计入，逐样本 verdict 见 `eval/archives/judge-2026-11-25.md`；更早的「基线与改后都是 20/20」是人工实测、未附记录）。标题措辞在 `verdictTitle`，不要写回「❌ 未通过」。

## 代码地图

| 路径 | 职责 |
|---|---|
| `packages/core` | atom schema + 校验、依赖图（拓扑/环检测/状态推导）、判定三态词表（`verdict.ts`）——纯函数，无 IO |
| `packages/durable` | pi-durable 封装：Workspace、证据链状态机（`recordEvidence` 带 `at` 支持历史导入；`commitEvidence` / `commitUnjudged` 供事务内调用）、九份 session doc（Mastery / Unjudged / Rhythm / ThreadRoute / Outbox / Tutor 陪学上下文 / InboundSeen 入站去重 / DeadLetter 丢信留痕 / AssessorFail 评估器故障留痕）、只读快照（`snapshot.ts`） |
| `packages/agent` | loop 动作：study 陪学（fail 反馈注入 / `/hint` / 渐进摘要）、聊天里的陪学讲解（`tutor.ts`：开场讲解 + 答疑）与判分反馈规则、check 检验（三态）、plan 节奏调度与碎片计划（`planFragment`）、review 遗忘曲线、settle 沉淀、语音与联网（`voice.ts`：DeepSeek 语音识别 / 带联网工具的问答，接口形态照官方文档；**合成（TTS）适配器是未接线原型**，做法见 gotcha，daemon 目前不发语音） |
| `packages/cli` | 参数解析与命令分发（`index.ts`，help 文本也在这里）；命令实现在 `commands/`，status / plan / history 的纯计算在 `view.ts` |
| `packages/daemon` | 常驻的 Router-Worker：Router（`router.ts` 确定性门禁 + `assessor.ts` 模型评估）、主动触达门禁（`rhythm.ts`）、durable task（`tasks.ts`：碎片检验 `MicroCheck`、调度器 `Scheduler`）、摄取（`ingest.ts`）、陪学的接线（`daemon.ts`：学 / 练分开、卡片按钮分派）、通道抽象与卡片（`channel.ts`）、飞书（`feishu.ts`，含卡片与回调）、与其他进程共用库的方式（`shared-db.ts`：文档不缓存、id 对齐、单实例锁）、错误说明（`errors.ts`）、接线（`daemon.ts`） |
| `eval/` | judge 回归体系（accuracy / κ；判分故障的样本单独计数，不进混淆矩阵） |
| `scripts/gen-atoms.ts` | 四线原子策展层（见上节） |
| `tests/` | 仓库级一致性测试：代码地图 ↔ 目录、docs 内链、milestones 格式、README 版本行 ↔ lockfile |

## 推进方向（2026-11 定）

主线：从人驱动 CLI 走向可信的半自动学习系统，按四级台阶——**判定可信 → 状态可信 → 行为可信 → 运行可信**，顺序不可换：自主性必须建立在判定完备与写路径受控之上。任务级判据见 [docs/plans/](./docs/plans/)；M7 起的范围与编号以 [v3 路线图](./docs/architecture-v3-roadmap.md) 为准；设计纪律参考 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（docs 000/001）与 pi-durable changelog。

**M6 · 判定与状态可信 ✅**（2026-11-23 交付，记录见 [docs/milestones.md](./docs/milestones.md)）——原定范围与落地方式：

- judge 三态 `pass / fail / unavailable`（12fa Task 2 升格）：判分故障不落证据、不清「连续 2 次」计数，记入 `UnjudgedDoc`，由 status / plan 的「未判定」提示重检；原因词表对齐 pi `runFailure`（`no_model` / `model_error` / `nothing_to_answer` / `faulted`）
- 纯读命令走只读快照 `openSnapshot`——「真库只读」从约定变机制
- status / plan 按「需要我做什么（今日 plan + 到期 review + 未判定项）→ 健康概览」排序，健康态不占版面；完整清单在 `status --all`，单原子历史是 `history <atom>`
- 文档一致性 vitest（`tests/`）：代码地图↔实际目录、docs 内链、milestones 格式、README 版本行↔lockfile
- agent / eval 线原子补素材引用：12fa 各章与 dsh docs 000/001（`ROWS` 的 `extraMaterials`）；arch 线原子讲 LLM 架构，与 dsh 无关，未挂

**M7 · 多模态与语音 🚧**（2026-11-24 第一阶段落地）：

- 已落地：碎片计划 `learnloop next --minutes N`（只挑几分钟里答得完的检验，到期复习优先）；语音作答 `learnloop check <slug> --voice <音频文件>`（DeepSeek 语音识别，需要 `DEEPSEEK_API_KEY`）；链接摄取——daemon 通道里丢一个链接，拆成候选原子写进 `atoms/.candidates/`（仅支持本地网页文本 `fetchPageText`，PDF / 截图 / DeepSeek 文档工具不在当前范围）；有 `DEEPSEEK_API_KEY` 时通道里的问答走带联网工具的问答。接口形态照 DeepSeek 官方文档核实（`/v1/tools/asr`、`/v1/tools/tts`、`deepseek_web_search` / `deepseek_read_url`），2026-11-24 又用真实 key 实测三个接口都通：合成出 wav、同一段再识别回来逐字一致、联网问答带来源；飞书语音条下载后直接送识别也已实测。
- 未做：语音回复（发语音的链路已用临时脚本打通，做法见 gotcha；还没接进通道，现在只发文字和卡片）；拍照批改推导（OCR / 图像理解）；独立的 DeepSeek SDK 包与流式输出。

**M8 · 主动调度与 superagent 式协调 🚧**（原本文档的「M7 行为与运行可信」并入这里；2026-11-24 第一阶段落地）：

- 已落地（`packages/daemon`，入口 `learnloop daemon`）：
  - Router：零 token 的确定性门禁（话题已绑定→直投、链接→摄取、显式命令、语音），判不了的才交模型评估（`learn` 想学 / `practice` 想被考 / `chat` / `ignore`）；**学与练分开**——想弄懂是陪学，想被考才出题
  - Worker 不直接回话，只写发件箱（`OutboxDoc`），与任务状态在同一个 commit 里落库，崩溃不丢
  - 碎片检验 `MicroCheck`（durable task）：出题 → 睡下等回答的 signal 或超时 → 判分；证据与任务终态在同一个 commit 里，重启不重复记证据
  - 调度器 `Scheduler`（durable task）：下一个到期时刻纯从证据链推，睡到那时；**默认 observe**（按 auto 的规则在影子记录上推演——影子题同样占着时限、每日上限、冷却与退避，每一步决策都记，`learnloop rhythm` 看），确认后 `--mode auto`；模式值不认识时什么都不做
  - 主动触达门禁 `canPush`：有题在等就不追加、免打扰时段、每日上限（按本地日期；默认每日上限 3，偏离 v3 路线图的 2 是有意取舍——碎片日里 3 次更贴近真实使用，2026-11-24）、上一题没人理冷却一小时、连续两次没理退避、刚超时未结清先等；学生自己要的题还在等回答时，主动推送让位
  - 话题绑定 `ThreadRouteDoc`：同一话题的后续消息直投，绕过 Router
  - 通道抽象 + 终端通道（本地端到端验证过）+ 飞书通道（文字收发、收语音并转写、答题判分已用真实应用走通；可选发送人白名单）
  - 发件箱投递失败不丢也不挡：同一时刻只跑一轮，送不出去的消息按退避重试（5 秒起，一次比一次久），连续 8 次放弃；题目被放弃时连同那道题一起撤回，主动触达记成「没送到」；入站消息串行处理
  - 语音没转出文字（没配、服务出错、空白）不了结题目：告诉学生怎么说，题继续等着
- 2026-11-24 第二阶段（独立评审之后的修复）：主动推送不抢学生自己要的题、没送到 ≠ 没理会、observe 真正按规则推演、每日上限按本地日期、发件箱并发投递不丢消息、飞书 token 失效自动换新 / 语音下载失败直接回复学生 / 发送人白名单
- 2026-11-24 接真库前的完整性核查（临时库上实测后修）：daemon 与终端命令共用一个库时，终端里记的证据会被 daemon 的旧缓存盖掉、daemon 会因 id 撞号而整个报废——都已修（见 gotchas「这个库不是 daemon 独占的」），外加单实例锁与会话报废时的干净退出
- 2026-11-25 第三阶段（用户在飞书里真实用了一天之后的反馈）：
  - 「想学」不再被当成「想被考」：`study` 意图 → 陪学。导师先把这块讲清楚（`tutorOpeningTurn`，学生刚答过题就先回应他的作答），之后他在这个话题上接着问都在这块知识的上下文里答（`tutorFollowUpTurn`，直接讲解模式）；陪学后「来一题」出的就是刚讲的那块。陪学上下文存在 `TutorDoc`（每个话题的「最近问的题」与进行中的陪学 `session`：历史、摘要都持久化，重启后追问仍接原话题；出题 / 停 / 改学别的知识点即清掉 session，题目记忆保留）。注意普通问答的 `chatHistory`（每话题 12 条）只在进程内存，重启即清
  - 判分反馈辩证（`JUDGE_FEEDBACK_RULES`）：先肯定、再指差、给方向性提示，不评价人；判定标准不放松；判分回归见 `eval/archives/judge-2026-11-25.md`（20 样本 18 条判定全对、2 条 unavailable 未计入），更早的「改前改后都是 20/20」是人工实测、未附记录。标题不再写「❌ 未通过」（`verdictTitle`）
  - 卡片：判分结果和讲解是带按钮的卡片（「看讲解」「再来一题」），飞书发交互卡片、终端回文字；按钮点击经 `card.action.trigger` 回调转成入站消息，不花 token
- 未做：陪学讲解与判分卡片用一段时间之后的效果评估（刚落地，按钮链路已实测）；`InterestDoc`（从问答里收集薄弱点信号）；语音回复；hermes 接管例行判分；`scripts/record-check.mts` 的 observe→auto（daemon 自己的写路径已受门禁与三态保护，脚本那条还没动）。
- 架构取舍：Router-Worker 用 learnloop 自己的模块加 pi-durable 的 task / sleep / signal 实现，**不是** Worker Agent Extension，依旧使用 Harness 与 `defineExtension`——study 与 judge 仍走自有 `chat()`（见「不做」）。

**M9 / M10（Web 工作台 / Electron 桌面端）**：未开始。碎片学习目前靠终端通道验证、飞书通道承载；Web 与桌面端是否还需要，等飞书真实用起来再定。

**视图层 · Obsidian 投影（按需，不占排期）**：原型 `scripts/export-obsidian.ts` + [docs/obsidian.md](./docs/obsidian.md) 已验证（幂等、无双源真相）。收编成 `learnloop export`（Phase 1）的触发条件 = **连续两周真实在 vault 里复习/看图**——投影的价值由打开频率证明；未触发则原型归档。导出与纯读命令共用只读快照 `openSnapshot`。

**不做**（否决记录，防重议；有新证据再翻案并更新此处）：

- Trigger/Ticket/Policy/Panel 事件机器——单人工具授权即操作者本人，搬来是负资产
- vault 作为原子源（方案 B / Phase 3）——除非「在 Obsidian 里创作原子」成为真实周常需求
- study/check 迁 pi agent runtime——自有 `chat()` 封装够用，只借它的失败词表
- 数值化掌握分数——证据推导的 done/learning 二态 + 遗忘曲线已覆盖，分数引入校准负担
- M6 前置未齐时做常驻 daemon——自动化会建在脏判定上（M6 交付之后才启动，2026-11-24）

## 提交约定

conventional commits，中文主题，scope 用包名（`feat(agent,cli): …` / `fix(durable): …` / `docs(cli): …`）；里程碑推进带「M5 阶段N」式标注，交付记录追加进 [docs/milestones.md](./docs/milestones.md)。
