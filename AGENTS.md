# AGENTS.md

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
- **这个库不是 daemon 独占的**：终端里的 learnloop 命令是第二个写进程（`study` 每次新建一个会话、追加 entry；`check` / `review` 改证据链），而 pi-durable 明言「一个存储同一时刻只能有一个进程写，没有跨进程锁」。daemon 长开，所以它打开库的方式是特制的（`packages/daemon/src/shared-db.ts`）：
  - 读过的文档用完即丢（`documentRetentionMs: 0`）。默认会在内存里留十分钟，而调度器每十分钟必读一次证据链，缓存等于永不失效——daemon 拿旧的原子记录当底稿写回，终端里刚记的证据就被盖掉（临时库上实测丢过一条）。
  - 发 id 之前先把计数器抬到库里的实际进度（按 pi-durable 的内部结构读，`shared-db.test.ts` 有哨兵测试，升级后内部一变就红）。默认各进程各记一个计数器：终端里学一次，daemon 再建任务就发出一个已被占用的 id，pi-durable 把它当致命错误，整个会话报废。
  - 启动时 `Workspace.ensureDocs()` 把 learnloop 自己的文档一次建齐；新增一种文档要登记进 `ALL_DOCS`（测试对着源码数 `defineDoc`）。
  - 库旁边有个锁文件（`<库>.daemon.lock`，记 PID），同一个库同一时刻只起一个 daemon。
  - 会话报废是致命的：daemon 记一行原因并调 `onSessionFailed`，CLI 以非零状态码退出。别在报废的会话上接着跑。
  - 两个进程同时改同一个原子的那几毫秒仍然互相覆盖，单人工序里碰不上；真要彻底解决得让写都经过 daemon，没做。
  - 写探针时别在 daemon 进程里用同步方式起子进程（`execFileSync`）：事件循环被卡住，文档缓存的清理跑不了，读出来是旧的。
- `harness.waitForIdle()` 在有常驻任务时永不返回（调度器永远活着，睡着也算）。等任务安静要扫 `tx.scanTasks()` 的状态并按真实时间设上限，见 `daemon.ts` 的 `idle()`；空转固定次数在真实时钟下不够。
- durable task 的定义是模块级的（`defineTask`），拿不到运行时对象：daemon 启动时 `setHost()` 登记依赖，任务阶段里 `requireHost()` 取。一个进程只跑一个 daemon。
- tsconfig 的 lib 是 ES2022：`findLast` / `toSorted` 这类 ES2023 方法没有类型，用倒序循环。
- 主动找人的规则都在 `packages/daemon/src/rhythm.ts` 的 `canPush`，默认 observe（不真推，但拿同一套规则在影子记录上推演，`learnloop rhythm` 能看到每一步）。新增任何会主动触达的路径都必须先过它。题超时与调度器醒来可能在同一瞬间，门禁里「刚超时、还没结清」那条就是防调度器抢在前面再推一道的。学生自己要的题不在触达记录里，所以调度器 `nudge` 与 `MicroCheck.ask` 各另查一遍话题绑定：有题在等就让位。题目没送到记成 `undelivered`，不算「没理会」、不累计退避。
- Node 的 fetch 不走系统代理：daemon 里丢 GitHub 之类的链接可能抓取超时，需要 `NODE_USE_ENV_PROXY=1` 或直连网络。
- 飞书通道（`packages/daemon/src/feishu.ts`）：SDK 只用于长连接；收发、取 token、下载语音走开放平台的 HTTP 接口。逻辑有单测（假传输层），SDK 调用有类型检查。2026-11-24 用真实应用验证了**凭证、长连接、文字消息的真实收发**（单聊里收「状态」「来一题」，回状态与题目）；**语音下载、飞书里「回答→判分」完整走一遍**还没有验证。机器人身份需要的三项权限：`im:message.p2p_msg:readonly`（收单聊消息事件）、`im:message:send_as_bot`（发消息、回复）、`im:message:readonly`（下载消息里的资源——官方文档列的是 `im:message` / `im:message:readonly` / `im:message.history:readonly` 三选一，**不是** `im:resource`，那是上传用的）。订阅方式选长连接**并且**要加事件 `im.message.receive_v1`：只开了长连接、没加事件时，日志里一样只有 `ws client ready`，却一条消息也收不到。`LEARNLOOP_FEISHU_OPEN_ID` 可选，配了就只理这个人（open_id 会打印在 daemon 日志的入站行里）。
- 主动触达发到哪（`RhythmDoc.homeThreadKey`）：显式配置的会话优先；否则 daemon 把学生第一次发来消息的「主场」会话（终端默认话题、飞书单聊，`InboundMessage.home`）记住。不知道去向时调度器只等不推。
- **daemon 里凡是和时间有关的判断都走 Harness 的时钟**（`startDaemon` 的 `options.now`，测试里是假钟）：任务里的 `runtime.now()`、发件箱里的过期与退避重试时刻都算在内。混进 `Date.now()` 在生产里看不出差别，测试里两套时钟对不上——题目刚写进发件箱就被当成过期丢掉。发件箱的重试定时器因此也经 `options.setRetryTimer` 注入，测试把它挂在假钟上。
- **睡到「过去某一刻」的任务不等定时器，下一次 commit 就醒**：调度器 `plan` 睡到 `min(到期时刻, now + RECHECK)`，到期时刻已经过去时就是这样。学生发「来一题」的那几个 commit 可能把调度器叫醒，它在题目落库前读到「话题上没有题」而建了推送任务——由 `MicroCheck.ask` 的第二道检查作废（记成没送到）。想让测试确定，先让调度器睡到一个未来的时刻（比如启动时不知道去向，它会等十分钟）。
- Router 的显式命令（来一题 / 计划 / 状态 / 停）先于话题绑定匹配：有题在等时发「计划」，题照旧等着。清掉话题绑定只认「绑定仍指向这道题」，并且那道题找不到时不能抛错（绑定可能是它了结的那一步进程退出时留下的）。

## 代码地图

| 路径 | 职责 |
|---|---|
| `packages/core` | atom schema + 校验、依赖图（拓扑/环检测/状态推导）、判定三态词表（`verdict.ts`）——纯函数，无 IO |
| `packages/durable` | pi-durable 封装：Workspace、证据链状态机（`recordEvidence` 带 `at` 支持历史导入；`commitEvidence` / `commitUnjudged` 供事务内调用）、未判定 / 节奏 / 话题路由 / 发件箱四份 session doc、只读快照（`snapshot.ts`） |
| `packages/agent` | loop 动作：study 陪学（fail 反馈注入 / `/hint` / 渐进摘要）、check 检验（三态）、plan 节奏调度与碎片计划（`planFragment`）、review 遗忘曲线、settle 沉淀、语音与联网（`voice.ts`：DeepSeek 语音识别 / 合成 / 带联网工具的问答，接口形态照官方文档） |
| `packages/cli` | 参数解析与命令分发（`index.ts`，help 文本也在这里）；命令实现在 `commands/`，status / plan / history 的纯计算在 `view.ts` |
| `packages/daemon` | 常驻的 Router-Worker：Router（`router.ts` 确定性门禁 + `assessor.ts` 模型评估）、主动触达门禁（`rhythm.ts`）、durable task（`tasks.ts`：碎片检验 `MicroCheck`、调度器 `Scheduler`）、摄取（`ingest.ts`）、通道抽象（`channel.ts`）、飞书（`feishu.ts`）、与其他进程共用库的方式（`shared-db.ts`：文档不缓存、id 对齐、单实例锁）、错误说明（`errors.ts`）、接线（`daemon.ts`） |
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

- 已落地：碎片计划 `learnloop next --minutes N`（只挑几分钟里答得完的检验，到期复习优先）；语音作答 `learnloop check <slug> --voice <音频文件>`（DeepSeek 语音识别，需要 `DEEPSEEK_API_KEY`）；链接摄取——daemon 通道里丢一个链接，拆成候选原子写进 `atoms/.candidates/`；有 `DEEPSEEK_API_KEY` 时通道里的问答走带联网工具的问答。接口形态照 DeepSeek 官方文档核实（`/v1/tools/asr`、`/v1/tools/tts`、`deepseek_web_search` / `deepseek_read_url`），2026-11-24 又用真实 key 实测三个接口都通：合成出 wav、同一段再识别回来逐字一致、联网问答带来源。
- 未做：语音回复（合成已通，但还没接进通道，现在只回文字）；拍照批改推导（OCR / 图像理解）；独立的 DeepSeek SDK 包与流式输出；飞书语音条的格式能不能直接送识别还没试（要等真发一条）。

**M8 · 主动调度与 superagent 式协调 🚧**（原本文档的「M7 行为与运行可信」并入这里；2026-11-24 第一阶段落地）：

- 已落地（`packages/daemon`，入口 `learnloop daemon`）：
  - Router：零 token 的确定性门禁（话题已绑定→直投、链接→摄取、显式命令、语音），判不了的才交模型评估
  - Worker 不直接回话，只写发件箱（`OutboxDoc`），与任务状态在同一个 commit 里落库，崩溃不丢
  - 碎片检验 `MicroCheck`（durable task）：出题 → 睡下等回答的 signal 或超时 → 判分；证据与任务终态在同一个 commit 里，重启不重复记证据
  - 调度器 `Scheduler`（durable task）：下一个到期时刻纯从证据链推，睡到那时；**默认 observe**（按 auto 的规则在影子记录上推演——影子题同样占着时限、每日上限、冷却与退避，每一步决策都记，`learnloop rhythm` 看），确认后 `--mode auto`；模式值不认识时什么都不做
  - 主动触达门禁 `canPush`：有题在等就不追加、免打扰时段、每日上限（按本地日期）、上一题没人理冷却一小时、连续两次没理退避、刚超时未结清先等；学生自己要的题还在等回答时，主动推送让位
  - 话题绑定 `ThreadRouteDoc`：同一话题的后续消息直投，绕过 Router
  - 通道抽象 + 终端通道（本地端到端验证过）+ 飞书通道（文字消息的真实收发已用真实应用验证；语音下载未验证；可选发送人白名单）
  - 发件箱投递失败不丢也不挡：同一时刻只跑一轮，送不出去的消息按退避重试（5 秒起，一次比一次久），连续 8 次放弃；题目被放弃时连同那道题一起撤回，主动触达记成「没送到」；入站消息串行处理
  - 语音没转出文字（没配、服务出错、空白）不了结题目：告诉学生怎么说，题继续等着
- 2026-11-24 第二阶段（独立评审之后的修复）：主动推送不抢学生自己要的题、没送到 ≠ 没理会、observe 真正按规则推演、每日上限按本地日期、发件箱并发投递不丢消息、飞书 token 失效自动换新 / 语音下载失败直接回复学生 / 发送人白名单
- 2026-11-24 接真库前的完整性核查（临时库上实测后修）：daemon 与终端命令共用一个库时，终端里记的证据会被 daemon 的旧缓存盖掉、daemon 会因 id 撞号而整个报废——都已修（见 gotchas「这个库不是 daemon 独占的」），外加单实例锁与会话报废时的干净退出
- 未做：飞书里的语音下载与完整答题链路验证；`InterestDoc`（从问答里收集薄弱点信号）；语音回复；hermes 接管例行判分；`scripts/record-check.mts` 的 observe→auto（daemon 自己的写路径已受门禁与三态保护，脚本那条还没动）。
- 架构取舍：Router-Worker 用 learnloop 自己的模块加 pi-durable 的 task / sleep / signal 实现，**不是** pi 的 Extension / agent loop——study 与 judge 仍走自有 `chat()`（见「不做」）。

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
