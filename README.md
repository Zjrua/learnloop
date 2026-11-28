<p align="center">
  <img src="assets/logo.jpg" alt="LearnLoop" width="240" />
</p>

# LearnLoop

非线性学习闭环 Agent：知识原子化 + 依赖图调度 + 证据驱动的掌握度 + durable 状态。

> 重构自 adaptive-learning-agent（旧版技能树形态已废弃，代码仅作参考）。核心理念：**教材是线性的，学习不是**——把知识点拆解为可独立检验的原子，由 Agent 按当前掌握证据调度「学什么、怎么练、何时算会」，形成闭环。

## 架构

```
diagnose → recommend → guide → verify → settle → (回到 diagnose)
```

| 包 | 职责 |
|---|---|
| `@learnloop/core` | Knowledge Atom schema + 校验、依赖图（拓扑排序 / 环检测 / 状态推导）、判定三态词表与本地日期 |
| `@learnloop/durable` | pi-durable 封装：Workspace、rewindable 证据链状态机、陪学持久化与盲区信号、只读快照与历史回放、本机单写者代理 |
| `@learnloop/agent` | loop 五动作实现（study / check / plan / review / settle）+ 碎片计划（盲区加权）+ 候选策展 + Obsidian 只读投影 + 语音 / 文档解析 / 手写 OCR / 联网问答 |
| `@learnloop/cli` | 命令行入口（15 个子命令）+ 本地莫兰迪 Web 工作台（`learnloop web`）+ Obsidian 投影导出（`learnloop export`） |
| `@learnloop/daemon` | 常驻 Router-Worker：按话题分片并发做题、多轮持久陪学、异步网页 / 文档摄取、手写推导图 OCR 批改；到期主动触达（默认 `observe`，验证后切 `auto`） |

仓库另含跨平台（Windows / macOS）Electron 桌面端封装 [apps/desktop](apps/desktop/README.md)，复用内置 Node 运行时直接拉起 `learnloop web`，提供系统托盘与全局快捷键（详见 [本地 Web 工作台与桌面端](docs/views.md)）。

## 5 分钟快速开始

### 1. 环境要求与安装

需要 **Node.js ≥ 23.6**（原生支持 TypeScript 类型擦除，零构建步骤，直接运行 `.ts` 源码）：

```bash
npm install --ignore-scripts

# 可选：将 learnloop 挂到全局 PATH（未 link 时可用 node packages/cli/src/index.ts <cmd> 等价调用）
cd packages/cli && npm link && cd ../..

# 提交或修改代码前的类型检查与测试门禁
npm run check
npx vitest run
```

### 2. 配置 `.env`

纯读与看板命令（`status` / `plan` / `next` / `review` / `history` / `web` / `export`）无需配置即可直接运行；涉及对话与判分的命令（`study` / `check` / `settle` / `ingest` / `daemon`）需要 OpenAI 兼容模型配置。

项目按 `.env.omlx`（本地 oMLX 优先）→ `.env` → `.env.local` 顺序读取且不覆盖已有同名变量。在仓库根目录创建 `.env`：

```dotenv
# 必填：对话、陪学、判分、沉淀与摄取（注意 BASE_URL 末尾必须带 /v1）
LEARNLOOP_BASE_URL=https://api.deepseek.com/v1
LEARNLOOP_API_KEY=sk-your-api-key
LEARNLOOP_MODEL=deepseek-chat

# 可选：DeepSeek 多模态能力（语音识别/合成、PDF/PPT/Word 文档解析、手写推导 OCR、联网问答）
# 未配置时本地 .md/.txt 仍可直接摄取，联网问答自动退回普通问答
# DEEPSEEK_API_KEY=sk-your-deepseek-key
# DEEPSEEK_BASE_URL=https://api.deepseek.com

# 可选：飞书长连接机器人（learnloop daemon --channel feishu，详见 docs/daemon-and-feishu.md）
# LEARNLOOP_FEISHU_APP_ID=cli_xxx
# LEARNLOOP_FEISHU_APP_SECRET=xxx
# LEARNLOOP_FEISHU_OPEN_ID=ou_xxx
# LEARNLOOP_FEISHU_CHAT_ID=oc_xxx
```

### 3. 跑通第一条学习闭环

在仓库根目录执行时默认加载 `./atoms`（免传 `--atoms`）；真实学习进度默认保存在 `~/.learnloop/learnloop.sqlite`，试用或调试时可追加 `--db /tmp/demo.sqlite` 隔离真库：

```bash
learnloop status                  # 查看待处理事项（今日计划、到期复习、未判定项、薄弱盲区；--all 列全部原子）
learnloop plan                    # 生成今日计划（节奏感知：≤2 条主线 + 到期复习 + 未判定重检）
learnloop study lc0053            # 进入多轮陪学对话（/hint 要提示 · /check 去检验 · /quit 退出）
learnloop check lc0053            # 直接执行检验（支持 --voice <音频> | --image <手写图> | --answer-file <文件>）
learnloop next --minutes 5        # 按碎片时间挑一道 5 分钟内可答完的题
learnloop web --open              # 启动本地莫兰迪 Web 工作台（只读快照看板 + 依赖图 + 历史时间轴）
```

常驻守护进程（`learnloop daemon`）、主动触达节奏（`learnloop rhythm`）、外部资料摄取与候选入库（`learnloop ingest` / `candidates`）、讲义沉淀（`learnloop settle`）及全量参数详见 [CLI 命令与环境变量参考](docs/cli-reference.md)。

## 核心机制

### 原子契约（`atoms/*.yaml`）

每个知识原子显式声明前置依赖（`deps`）与检验契约（`check`）：

```yaml
id: ka/lc0053
title: 最大子数组和（Kadane DP）
kind: algorithm          # concept | algorithm | derivation | project-skill
deps: [ka/dp-fundamentals]
check:
  type: code-problem     # quiz | feynman | code-problem | derivation
  prompt: O(n) 时间求最大子数组和
  verify: python ../Interview_prep/leetcode/code/0053_maximum-subarray.py
```

### 掌握判定与状态推导

- **跨天掌握规则**：首次晋升 `done` 须**跨天连续 2 次同类型 check 通过**（防同日短期复述注水）。已是 `done` 的原子后续复习未通过时保持 `done`，不重锁下游依赖，由遗忘曲线在 `review` / `plan` 中持续提醒重温。
- **判定三态（`pass` / `fail` / `unavailable`）**：LLM 超时、截断无正文或手写图片 OCR 失败统一判为 `unavailable`，记入 `UnjudgedDoc` 待重检，不写证据链、不断连胜，`status` 与 `plan` 会显式提示。
- **四态自动推导**：
  - `locked`：存在未 `done` 的前置原子
  - `ready`：所有前置均已 `done`，且自身尚无检验记录
  - `learning`：已有检验记录，尚未达成跨天连续 2 次同类型通过
  - `done`：已达成跨天连续 2 次同类型通过（证据链全量持久化且支持按任意历史日期回放）
- **单真源原则**：原子定义真源为 `atoms/*.yaml`（四线原子由 `scripts/gen-atoms.ts` 生成，摄取候选隔离在 `atoms/.candidates/`）；掌握状态唯一真源为 `~/.learnloop/learnloop.sqlite`（单写者代理收口，纯读接口一律走只读快照）。沉淀讲义 `content/*.md`、Web 工作台与 Obsidian Vault 均为单向派生视图。

## 文档导航

| 文档 | 内容与适用场景 |
|---|---|
| [日常使用与策展工作流](docs/usage.md) | 五线日常学习节奏、碎片做题与聊天陪学、`imports.yaml` 历史导入、网页/文档摄取与候选策展工作流 |
| [CLI 命令与环境变量参考](docs/cli-reference.md) | 全部 15 个 `learnloop` 子命令、全局与子命令参数、`.env*` 环境变量说明 |
| [常驻守护进程与飞书机器人配置](docs/daemon-and-feishu.md) | `learnloop daemon` 运行机制、`rhythm` 主动触达门禁（`observe → auto`）、飞书长连接应用权限与双向语音配置 |
| [本地 Web 工作台与桌面端](docs/views.md) | `learnloop web` 只读看板、SVG 依赖图、历史时间轴回放、保存即验 SSE 与 `apps/desktop` 桌面封装用法 |
| [Obsidian 只读投影指南](docs/obsidian.md) | `learnloop export` 单向投影契约、YAML frontmatter 映射、手写区块保留与 `.base` / `.canvas` 视图 |
| [架构取舍与演进路线图](docs/architecture-v3-roadmap.md) | v3.1 单内核单写者架构边界、四级演进原则与当前飞书运行观察窗口收官标准 |
| [里程碑交付账本](docs/milestones.md) | M1 至今的阶段交付历史记录（append-only，项目唯一进度真源） |
| [仓内维护规范（AGENTS.md）](AGENTS.md) | 编码 Agent 与维护者指南：开发与评测命令、生成物约定、技术 gotchas、代码地图与「不做」否决清单 |

## 技术底座

- [pi](https://github.com/franekp/pi) `@earendil-works/pi-durable@1.6.0`：durable conversation/task/document runtime（SQLite 后端，原子 commit，rewindable as-of 历史回读；daemon 的碎片检验与调度器建在它的 durable sleeps / signals 上）
- [飞书开放平台 Node SDK](https://github.com/larksuite/nodejs-sdk) `@larksuiteoapi/node-sdk`：只用于长连接接收消息事件与卡片回调，其余收发、卡片与媒体接口直调开放平台 HTTP API
