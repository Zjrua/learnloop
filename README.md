<p align="center">
  <img src="assets/logo.jpg" alt="LearnLoop" width="240" />
</p>

# LearnLoop

非线性学习闭环 Agent：知识原子化 + 依赖图调度 + 证据驱动的掌握度 + durable 状态。

> 重构自 adaptive-learning-agent（旧版技能树形态已废弃，代码仅作参考）。核心理念：**教材是线性的，学习不是**——把知识点原子化后由 Agent 按当前状态调度「学什么、怎么练、何时算会」，形成 loop。

## 架构

```
diagnose → recommend → guide → verify → settle → (回到 diagnose)
```

| 包 | 职责 |
|---|---|
| `@learnloop/core` | Knowledge Atom schema（check 驱动 mastery）+ 依赖图（拓扑/环检测/状态推导） |
| `@learnloop/durable` | pi-durable 封装：Workspace、rewindable mastery doc、证据链状态机、陪学持久化与盲区信号、只读快照与历史回放、单写者代理 |
| `@learnloop/agent` | loop 五动作实现 + 碎片计划（盲区加权）+ 候选策展 + Obsidian 只读投影 + 语音/文档/OCR/联网 |
| `@learnloop/cli` | 命令行入口 + 本地莫兰迪 Web 工作台（`learnloop web`）与 Obsidian 导出（`learnloop export`） |
| `@learnloop/daemon` | 常驻的 Router-Worker：话题并发聊天做题、持久陪学、异步链接/文档摄取、手写图片 OCR 批改；到期主动找人（先 observe 后 auto） |

## 快速开始

需要 Node ≥ 23.6（type stripping 默认开启，无需构建）。一次性安装：

```bash
npm install --ignore-scripts
npm link          # 在 packages/cli 里执行，把 learnloop 挂到 PATH
npm run check     # 类型检查
npx vitest run    # 测试
```

之后直接用命令名（cwd 下有 `atoms/` 时免 `--atoms`）：

```bash
learnloop status
learnloop plan
```

`status` 默认只列需要你处理的事（今日计划、到期复习、未判定项、薄弱盲区与健康异常），`status --all` 看全部原子；
`history <slug>` 看单个原子的证据链。其余命令（`next` / `study` / `check`（含 `--voice` / `--image` / `--answer-file`）/ `review` / `settle` / `import-done` / `ingest` / `candidates` / `web` / `export`）与全部选项见 `learnloop help`。
study / check / settle / ingest 需要 LLM 配置：`.env.omlx`（本地 oMLX，优先）→ `.env` → `.env.local`，
键为 `LEARNLOOP_BASE_URL` / `LEARNLOOP_API_KEY` / `LEARNLOOP_MODEL`。

碎片时间、聊天通道与可视化视图：`learnloop next --minutes 5` 挑一道几分钟能答完的检验；`learnloop daemon` 启动常驻的
Router-Worker（终端通道，或 `--channel feishu`，支持语音、文档异步摄取与手写推导图 OCR）；`learnloop rhythm` 管它什么时候主动找你；`learnloop web` 启动本地莫兰迪 Web 工作台（另有跨平台 Windows/macOS 桌面封装 [apps/desktop](apps/desktop/README.md)）；`learnloop export --vault <dir>` 导出 Obsidian 只读投影。语音/文档/OCR/联网另需 `DEEPSEEK_API_KEY`，飞书另需 `LEARNLOOP_FEISHU_*`。详见 [日常使用](docs/usage.md)。

## 原子格式（atoms/*.yaml）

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

掌握规则：**跨天连续 2 次同类型 check 通过 → done**（防同日复述注水；已是 done 后复习失败保持 done，靠 review 持续提醒）。证据链全量存 durable（rewindable，可回读任意时点）。判分故障（LLM 不可用等）不记证据，`status` 会提示重检。

## 状态推导

- `done` / `learning`：来自 durable 证据
- `ready`：所有前置 done 且自身无证据
- `locked`：存在未 done 前置

## 文档

- [日常使用](docs/usage.md) — 五线学习节奏与 Interview_prep 结合：plan/study/review 怎么转、历史进度怎么导入、碎片时间与聊天通道怎么用
- [Obsidian 投影](docs/obsidian.md) — 原子库与 vault 的兼容性、字段映射、CLI 学习法（原型 `scripts/export-obsidian.ts`）
- [架构取舍与演进路线图](docs/architecture-v3-roadmap.md) — 现行 v3.1 架构边界与后续未完成里程碑规划（原始 v3.0 调研稿归档于 `docs/archive/`）
- [里程碑](docs/milestones.md) — 已交付进度账本（append-only，唯一进度真源）
- [AGENTS.md](AGENTS.md) — 仓内维护约定与 gotchas，改代码前读

## 技术底座

- [pi](https://github.com/franekp/pi) `@earendil-works/pi-durable@1.6.0`：durable conversation/task/document runtime（SQLite 后端，原子 commit，rewindable as-of 读；daemon 的碎片检验与调度器建在它的 durable sleeps / signals 上）
- [飞书开放平台 Node SDK](https://github.com/larksuite/nodejs-sdk) `@larksuiteoapi/node-sdk`：只用于长连接接收事件
