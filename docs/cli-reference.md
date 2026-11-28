# 命令行与环境变量速查手册

本文对照 `packages/cli` 源码整理 LearnLoop 的全部子命令、参数默认值、读写隔离规则、维护评测脚本与环境变量。日常学习工作流见 [usage.md](./usage.md)。

无构建步骤（Node ≥ 23.6 原生执行 `.ts`）：在 `packages/cli` 下执行一次 `npm link` 后可直接调用 `learnloop <cmd>`；未 link 时等价于在仓库根目录运行 `node packages/cli/src/index.ts <cmd>`。所有 `<slug>` 参数均支持省略 `ka/` 前缀（例如 `lc0053` 与 `ka/lc0053` 等价）。

---

## 1. 全局参数与读写隔离机制

全局参数在分发具体子命令前解析，适用于所有 `learnloop <cmd>`：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--atoms <dir>` | `./atoms`（不存在则 `~/.learnloop/atoms`） | 知识原子 YAML 目录。在仓库根目录运行自动命中 `./atoms`，免传此参数；加载器自动忽略 `atoms/.candidates/` 候选子目录。 |
| `--db <sqlite>` | `~/.learnloop/learnloop.sqlite` | `pi-durable` 状态数据库。调试或试验时务必传 `--db <临时路径>`，保持真实证据链不动。 |

### 只读快照与单写者代理

`pi-durable` 要求同一时刻只有一个进程写入同一个 SQLite 存储，且普通打开操作会触发 schema 迁移与 WAL 写入。CLI 按命令读写性质严格分流：

- **只读命令零写原库（`openSnapshot`）**：`status`、`plan`、`next`、`review`、`history`、`settle`、`export`、不带修改参数的 `rhythm`，以及 `web` 的全部 `GET` 接口，统一先通过 `node:sqlite` 只读连接将原库 `backup()` 为临时快照再打开读取（数据库文件尚不存在时退回空状态 `EMPTY_READER`），绝不改动原库文件。
- **写命令自动汇入单写者（`openWritableWorkspace`）**：`study`、`check`、`import-done`、带修改参数的 `rhythm`，以及 `web` 中显式带 `{ "record": true }` 的 `POST /api/verify/:slug`，在打开工作区时自动检查 `<db>.daemon.lock`：
  - 若 `daemon` 正在运行且健康，写操作经 `127.0.0.1` 随机端口 + 一次性 Bearer token 的本地写代理转发进 `daemon` 唯一会话，零锁竞争且状态即时同步；
  - 若无活跃 `daemon`，直接以可写模式打开 SQLite；
  - 若锁文件显示 `daemon` 进程存活但本地写代理不可达，直接报错退出，拒绝跨进程双写。

---

## 2. 诊断与规划命令

全部为纯读命令，不调 LLM，不改数据库。

### `learnloop status [--all]`

按「需要我做什么 → 健康概览」两段输出当前最需要处理的事项：

- **需要我做什么**：今日计划建议线（最多 2 条）、到期复习总数及按线分布、判分故障留下的未判定项（提示重检命令）。
- **健康概览**：原子总数与四态计数（`✅ done` / `🔥 learning` / `▶️ ready` / `🔒 locked`），仅在存在异常时展开告警（最近 2 条证据均未通过的原子、`learning` 状态超过 14 天无新证据的停滞原子），并附上 `InterestDoc` 记录的高频薄弱标签与待巩固盲区。
- `--all`：在末尾按拓扑序追加全部原子清单，标出前置依赖（`⟵`）与学完后解锁的下游原子（`→ 解锁`）。

```bash
learnloop status
learnloop status --all
```

### `learnloop plan [--lines a,b]`

生成节奏感知的今日学习计划：

- 若存在未判定项（`unavailable`），置顶列出并提示 `learnloop check <slug>` 重检。
- **选线优先级**：显式 `--lines` 参数 > 延续昨日或今日已有新证据的活跃四线 > 按 `ml > agent > eval > arch` 补足至最多 2 条线。
- 每条建议线列出拓扑序前 2 个 `ready` 原子与该线到期复习（存在未解决盲区或正向兴趣标签权重时优先排前）；非建议线（如 `lc`、`quant`）的到期复习单列在「其他线到期复习（不占今日线额）」。
- 末尾输出一行可直接粘贴进 `Interview_prep/docs/progress.md` 四线记录表的 Markdown 表格行（未排入今日计划的线记 `—`）。
- `--lines <a,b>`：逗号分隔指定今日学习线（如 `ml,eval`；传入 `llm-arch` 会自动映射为线标签 `arch`）。

```bash
learnloop plan
learnloop plan --lines ml,agent
```

### `learnloop next [--limit N] [--line a,b] [--minutes M]`

推荐下一步可学或可练的原子，分常规与碎片两种模式：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--limit <N>` | `5` | 常规模式下最多展示多少个拓扑序 `ready` 原子。 |
| `--line <a,b>` | 无（全部线） | 常规模式下按原子首个 tag 过滤学习线（逗号分隔，如 `ml` 或 `ml,eval`）。 |
| `--minutes <M>` | 无 | 切换到碎片时间模式（正数分钟，如 `5`），只挑几分钟内答得完的题。 |

- **碎片模式规则（`--minutes M`）**：仅筛选检验类型为 `quiz` 或 `feynman` 的原子（排除需电脑环境的 `code-problem` 与需纸笔演算的 `derivation`），按每题约 3 分钟估算条数上限 `max(1, floor(M / 3))`。候选顺序为：到期复习（逾期最久优先）→ `learning` 待巩固原子 → `estimateMin <= M` 的短耗时 `ready` 新原子；命中未解决盲区的原子在同一梯队前优先排前。

```bash
learnloop next
learnloop next --limit 3 --line ml,eval
learnloop next --minutes 5
```

### `learnloop review [--all]`

基于证据链推导 SM-2 简化版遗忘曲线排期，显示每个原子的复习轮次、当前间隔天数、`ease` 系数以及逾期或剩余天数。

- 默认只列出已到期（`dueInDays <= 0`）的原子；
- `--all`：同时列出已到期与尚未到期的全部排期原子。

```bash
learnloop review
learnloop review --all
```

### `learnloop history <slug>`

查看单个原子的掌握状态、按时间顺序排列的完整证据链（日期、检验类型、通过与否、反馈摘要）以及下一次 SM-2 复习排期。

```bash
learnloop history lc0053
learnloop history ml-01-02-autograd
```

---

## 3. 学练、沉淀与导入命令

### `learnloop study <slug>`

进入指定原子的苏格拉底式多轮陪学会话（需配置对话模型，写入学习对话历史；`/check` 时写入检验结果）：

- 启动时读取该原子的掌握进度，若近期有未通过证据，自动把最近 2 条失败反馈作为待补弱项注入导师上下文；多轮长对话超过窗口上限时自动生成渐进摘要。
- 会话内斜杠命令：
  - `/hint`：中性求助。导师只给一个方向提示或引导问题，不直接给答案，**不记录任何掌握证据**。
  - `/check`：结束陪学，原地进入该原子的检验流程。
  - `/quit`：直接退出陪学会话。

```bash
learnloop study ml-02-03-optimizers
```

### `learnloop check <slug> [--voice <file> | --image <file> | --answer-file <file>]`

直接执行指定原子的掌握检验，并按三态（`pass` / `fail` / `unavailable`）处理结果。首次冲击 `done` 需**跨天连续 2 次同类型检验通过**；晋升为 `done` 时自动触发 `settle` 生成复习讲义。

`--voice`、`--image`、`--answer-file` 三个非交互输入参数互斥，一次只能选一个：

| 模式 | 参数 | 行为与前置要求 |
|---|---|---|
| 默认交互 | 无额外参数 | `code-problem` 在 `atoms` 父目录下执行 `check.verify`（默认 30 秒超时，超时终止子进程树并判 `fail`）；`quiz` / `feynman` / `derivation` 在终端读取多行输入（空行结束）后交 LLM Judge 判分。 |
| 语音作答 | `--voice <file>` | 读取本地音频（16 位 PCM WAV 或 Ogg Opus，≤ 120 秒、≤ 8 MiB），经 DeepSeek `/v1/tools/asr`（需 `DEEPSEEK_API_KEY`）转写为文字后送检。 |
| 图片作答 | `--image <file>` | 读取手写推导或答题照片，优先调 DeepSeek `/v1/tools/ocr` 提取文本与 LaTeX（未配 `DEEPSEEK_API_KEY` 或调用失败时，若配了 `LEARNLOOP_VISION_MODEL` 则回退视觉模型）。OCR 失败或识别为空文本一律记为 `unavailable`（写 `UnjudgedDoc`，不污染证据链）。 |
| 文件作答 | `--answer-file <file>` | 读取本地 UTF-8 文本或 Markdown 文件作为回答送检；文件内容为空时记为 `unavailable`（`nothing_to_answer`）。 |

```bash
learnloop check lc0053
learnloop check agent-01-tool-use --voice /tmp/answer.ogg
learnloop check ml-00-02-calculus --image ./handwritten.jpg
learnloop check eval-01-metrics --answer-file ./my-notes.md
```

### `learnloop settle [slug]`

将已达 `done` 状态的原子沉淀为精简复习讲义（含「核心结论 / 易错点 / 复查建议」与 YAML frontmatter），输出到 `atoms` 同级的 `content/<concepts|algorithms>/<slug>.md`（`kind: algorithm` 写入 `content/algorithms/`，其余写入 `content/concepts/`，同名幂等覆盖）。

- 传 `[slug]`：仅沉淀该原子（若尚未 `done` 则打印跳过提示）；
- 省略 `[slug]`：批量沉淀库内全部已 `done` 的原子。
- 状态读取走只读快照 `openSnapshot`，不写 SQLite。

```bash
learnloop settle
learnloop settle ml-00-01-linear-algebra
```

### `learnloop import-done [--manifest <file>]`

将历史学习进度批量导入为 `done` 证据，遗忘曲线从清单记录的真实完成日期起算。

- `--manifest <file>`：指定 YAML 清单路径，默认读取当前工作目录下的 `imports.yaml`。清单顶层为列表，每项包含 `slug`（必填）、`at`（必填，ISO 日期如 `2026-10-08`）与可选 `note`（默认 `"imported"`）。
- **幂等保护**：库内已有任何证据的原子自动跳过，重复执行不会追加重复证据。

```bash
learnloop import-done
learnloop import-done --manifest ./imports.yaml
```

---

## 4. 内容摄取与候选策展命令

外部链接与文档一律先拆解进候选隔离区 `atoms/.candidates/`，经人工审阅与全图无环校验后再提升入库。

### `learnloop ingest <url-or-file> [--purpose ...]`

抓取网页或解析本地文档，结合当前正式原子列表由 LLM 拆解出一批候选原子（自动挂接既有原子的 `deps`）并写入 `atoms/.candidates/<timestamp>-<slug>.yaml`。

- `<url-or-file>`：`http://` / `https://` 链接，或本地文件路径（`.md` / `.txt` 本地 UTF-8 直读，无需额外密钥；PDF / PPT / Word / 图片等经 DeepSeek `/v1/files` 解析，需 `DEEPSEEK_API_KEY`）。
- `--purpose <rich_layout_recognition|text_recognition|user_data>`：指定 DeepSeek `/v1/files` 的文档解析模式。省略时按扩展名自动推断：CSV / Excel / EPUB / JSON / YAML / 源码文件默认 `user_data`，PDF / PPT / Word 等富排版文档默认 `rich_layout_recognition`。

```bash
learnloop ingest https://arxiv.org/abs/2305.14314
learnloop ingest ./slides/attention.pdf
learnloop ingest ./paper-scan.pdf --purpose text_recognition
```

### `learnloop candidates [list | show | check | promote]`

管理 `atoms/.candidates/` 下的候选批次文件（省略子命令时默认执行 `list`；`<file>` 可传文件名或相对路径）：

| 子命令与参数 | 说明 |
|---|---|
| `candidates list` | 列出 `atoms/.candidates/` 下所有候选文件、包含的候选原子数与来源。 |
| `candidates show <file>` | 展开查看指定候选文件内每个原子的 `id`、标题、`kind`、`deps`、`tags` 与检验题目。 |
| `candidates check <file>` | 执行 schema 校验、悬空依赖检查，以及与当前正式图谱合并后的有向无环（DAG）检测。 |
| `candidates promote <file> [--atom <slug>] [--to-rows] [--dry-run]` | 校验通过后提升为正式原子 `atoms/<slug>.yaml`。 |

`promote` 选项说明：

- `--atom <slug>`：只提升该候选批次中的指定单个原子（可省 `ka/` 前缀）。
- `--dry-run`：只运行完整校验并打印将写入的目标路径，不写盘。
- `--to-rows`：`scripts/gen-atoms.ts` 中 `ROWS` 表管理的四线/五线生成原子默认受覆盖保护（直接 `promote` 同名 slug 会报错拒绝）；加上 `--to-rows` 会生成可直接粘贴进 `ROWS` 的代码片段。

```bash
learnloop candidates list
learnloop candidates show 2026-11-28-attention.yaml
learnloop candidates check 2026-11-28-attention.yaml
learnloop candidates promote 2026-11-28-attention.yaml --dry-run
learnloop candidates promote 2026-11-28-attention.yaml --atom kv-cache-basics
learnloop candidates promote 2026-11-28-attention.yaml --to-rows
```

---

## 5. 常驻守护与主动节奏命令

详细交互协议、飞书企业自建应用配置与主动触达门禁规则见 [daemon-and-feishu.md](./daemon-and-feishu.md)。

### `learnloop daemon [--channel cli|feishu] [--mode observe|auto]`

启动单库常驻的 Router-Worker 守护进程：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--channel <cli\|feishu>` | `cli` | `cli` 从终端标准输入/输出收发消息（支持 `:audio <文件>` 模拟发语音，`/quit` 退出）；`feishu` 通过飞书 SDK 长连接收发消息与卡片回调（`Ctrl-C` 退出）。 |
| `--mode <observe\|auto>` | 沿用库内设置（首次为 `observe`） | 在获取 `<db>.daemon.lock` 单实例锁之后更新主动触达模式。 |

```bash
learnloop daemon
learnloop daemon --channel feishu
learnloop daemon --channel feishu --mode auto
```

### `learnloop rhythm [--mode observe|auto] [--cap <n>] [--quiet <start-end>]`

查看或修改到期复习主动触达的节奏门禁、运行指标与决策日志：

- 不传修改参数时为纯读命令：显示当前模式、目标会话（`homeThreadKey`）、免打扰时段、每日上限、退避小时数、运行转化指标（推送响应率、到期复习按时率、`learning → done` 平均天数）、盲区摘要，以及最近 10 条影子决策与主动触达记录。
- 修改参数（可组合传入，经 `openWritableWorkspace` 写入）：
  - `--mode <observe|auto>`：`observe`（默认，按 `auto` 同一套规则在影子记录上推演并记日志，不真发消息）或 `auto`（满足门禁时真实推送到期题）。
  - `--cap <n>`：每日主动触达次数上限（非负整数，首次默认 `3`）。
  - `--quiet <start-end>`：本地免打扰起止小时（`0–23` 整数且起止不相等，支持跨午夜，首次默认 `23-8`）。

```bash
learnloop rhythm
learnloop rhythm --quiet 23-8 --cap 3
learnloop rhythm --mode auto
```

---

## 6. 可视化视图与维护评测脚本

Web 工作台与桌面端详情见 [views.md](./views.md)，Obsidian 投影设计见 [obsidian.md](./obsidian.md)。

### `learnloop web [--port 3180] [--open] [--json-ready]`

启动仅绑定 `127.0.0.1` 的本地莫兰迪 Web 工作台：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--port <0-65535>` | `3180` | 监听端口；传 `0` 由操作系统分配空闲临时端口。 |
| `--open` | 关闭 | 服务就绪后自动用系统默认浏览器打开工作台地址。 |
| `--json-ready` | 关闭 | 向 `stdout` 输出单行 `{"url":"http://127.0.0.1:<port>","port":<port>}` 就绪信号，供 `apps/desktop` 桌面壳挂载。 |

```bash
learnloop web --open
learnloop web --port 4000
```

### `learnloop export --vault <dir> [--folder LearnLoop] [--today YYYY-MM-DD] [--dry-run] [--prune]`

通过只读快照将原子库、掌握证据链与已沉淀讲义单向投影到 Obsidian vault：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--vault <dir>` | 必填 | 目标 Obsidian vault 根目录路径。 |
| `--folder <name>` | `LearnLoop` | 在 vault 内生成的子目录名（产物位于 `<vault>/<folder>/`）。 |
| `--today <YYYY-MM-DD>` | 本地今日日期 | 覆盖生成 `Journal/<today>.md` 与计算复习逾期天数的基准日期。 |
| `--dry-run` | 关闭 | 仅计算写入、未变、跳过与清理数量并打印摘要，不改动磁盘。 |
| `--prune` | 关闭 | 删除 `Atoms/` 下已不在当前 YAML 原子库中的孤立生成笔记（仅清理带 `learnloop/atom` 标签的笔记）。 |

```bash
learnloop export --vault ~/Documents/ObsidianVault
learnloop export --vault ~/Documents/ObsidianVault --dry-run --prune
```

### 仓内维护与评测脚本

以下脚本在仓库根目录下使用 Node 原生 Type Stripping 运行：

```bash
# 1. 从 ROWS 策展表幂等重生成四线/五线原子 YAML（默认输出到 ./atoms）
node --experimental-strip-types scripts/gen-atoms.ts [atomsDir]

# 2. 外部写入单条检验结果（默认 --mode observe 只预览不落库；加 --mode auto 经单写者写入）
node --experimental-strip-types scripts/record-check.mts <slug> <pass|fail|unavailable> [note...] \
  [--mode observe|auto] [--reason no_model|model_error|nothing_to_answer|faulted] [--db <sqlite>] [--atoms <dir>]

# 3. 删除指定原子某天的误写证据（经单写者写入；默认保持当前 state 不变，可传 --state 显式重设）
node --experimental-strip-types scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done] [--db <sqlite>]

# 4. Obsidian 投影独立脚本入口（委托 packages/agent/src/obsidian.ts）
node --experimental-strip-types scripts/export-obsidian.ts --vault <dir> \
  [--folder LearnLoop] [--atoms <dir>] [--db <sqlite>] [--today YYYY-MM-DD] [--dry-run] [--prune]

# 5. 全链路评测套件
node --experimental-strip-types eval/run.ts self-check                 # 统计函数与数据集不变量自检（快，不调 LLM）
node --experimental-strip-types eval/run.ts judge [--dry-run] [--prod] # 30 样本判分与反馈合规评测（--prod 隐去参考答案测生产基线）
node --experimental-strip-types eval/run.ts router [--dry-run]         # 26 样本 Gate + Assessor 意图路由评测
node --experimental-strip-types eval/run.ts agent [--dry-run]          # 6 场景陪学/沉淀/摄取行为护栏评测
node --experimental-strip-types eval/run.ts all [--dry-run] [--prod]   # 依次运行全部评测
```

---

## 7. 环境变量参考表

CLI（`study` / `check` / `settle` / `daemon` / `ingest`）与 `eval/run.ts` 启动时按以下顺序读取工作目录下的环境文件，**先读到的键值优先，绝不覆盖进程已有同名环境变量**：

1. `.env.omlx`（本地推理端点优先，已加入 `.gitignore`）
2. `.env`（远端默认配置，已加入 `.gitignore`）
3. `.env.local`（本机局部覆盖）

| 变量名 | 是否必填 | 默认值 / 格式要求 | 作用范围与说明 |
|---|---|---|---|
| `LEARNLOOP_BASE_URL` | LLM 命令必填 | **末尾须带 `/v1`**（如 `https://api.example.com/v1`） | OpenAI 兼容对话接口根地址；代码直接拼接 `${baseUrl}/chat/completions`，漏掉 `/v1` 会请求到站点 HTML 首页。 |
| `LEARNLOOP_API_KEY` | LLM 命令必填 | 字符串 | 对话、判分、沉淀、路由评估与候选拆解使用的 API Key。 |
| `LEARNLOOP_MODEL` | LLM 命令必填 | 模型 ID | 主模型名称（供 `study`、`check`、`settle`、`daemon`、`ingest`、`eval` 调用）。 |
| `DEEPSEEK_API_KEY` | 可选 | 不配则关闭对应能力 | 开启 DeepSeek 独立工具链：语音识别（`/v1/tools/asr`）、语音合成（`/v1/tools/tts`）、富文档解析（`/v1/files`）、手写推导 OCR（`/v1/tools/ocr`）及 `daemon` 联网问答。 |
| `DEEPSEEK_BASE_URL` | 可选 | `https://api.deepseek.com` | DeepSeek 工具接口根地址覆盖（无需带 `/v1`，内部按各工具路径拼接）。 |
| `LEARNLOOP_VISION_MODEL` | 可选 | 无 | `learnloop check --image` 的视觉模型回退：当未配 `DEEPSEEK_API_KEY` 或 `/v1/tools/ocr` 报错时，改走 `chat/completions` 多模态图片识别。 |
| `LEARNLOOP_VISION_BASE_URL` | 可选 | 复用 `LEARNLOOP_BASE_URL` | 视觉回退模型的接口根地址（需带 `/v1`）。 |
| `LEARNLOOP_VISION_API_KEY` | 可选 | 复用 `LEARNLOOP_API_KEY` | 视觉回退模型的 API Key。 |
| `LEARNLOOP_FEISHU_APP_ID` | 飞书通道必填 | `cli_xxx` | 飞书企业自建应用 App ID（`daemon --channel feishu` 使用）。 |
| `LEARNLOOP_FEISHU_APP_SECRET` | 飞书通道必填 | 字符串 | 飞书企业自建应用 App Secret。 |
| `LEARNLOOP_FEISHU_CHAT_ID` | 可选 | 自动记忆首次单聊 | 显式指定主动触达投递的飞书单聊 `chat_id`（`oc_xxx`）。 |
| `LEARNLOOP_FEISHU_OPEN_ID` | 可选 | 不限制发送者 | 单用户白名单 `open_id`（`ou_xxx`）；配置后忽略其他用户的消息与卡片点击。 |
| `LEARNLOOP_FEISHU_ENCRYPT_KEY` | 可选 | 无 | 飞书事件订阅开启加密时的 Encrypt Key。 |
| `LEARNLOOP_FEISHU_VERIFICATION_TOKEN` | 可选 | 无 | 飞书事件订阅 Verification Token。 |
| `LEARNLOOP_ATOMS_DIR` | 可选 | 仓内 `./atoms` | `apps/desktop` 桌面端未通过命令行传 `--atoms` 时的原子目录覆盖。 |
| `LEARNLOOP_DB` | 可选 | `~/.learnloop/learnloop.sqlite` | `apps/desktop` 桌面端未通过命令行传 `--db` 时的 SQLite 数据库路径覆盖。 |
| `NODE_USE_ENV_PROXY` | 可选 | 设为 `1` 启用 | Node 内置 `fetch` 默认忽略系统代理；抓取 GitHub 等外部网页超时时设 `NODE_USE_ENV_PROXY=1` 走 `HTTPS_PROXY` / `HTTP_PROXY`。 |
| `PYTHONUTF8` | 可选（Windows 推荐） | 设为 `1` | Windows 控制台默认 GBK 编码时，Python 测试脚本打印 `✅` 等字符会抛 `UnicodeEncodeError` 导致正确代码被判 `fail`；设 `PYTHONUTF8=1` 强制 UTF-8 输出。 |
