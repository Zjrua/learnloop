# LearnLoop × Obsidian：只读投影指南与设计说明

> 核心原则：**把「真相」和「视图」分开**。`atoms/*.yaml` 原子库 + SQLite 证据链是唯一真相，Obsidian vault 是可读、可连、可复习的单向只读投影。通过内置命令 `learnloop export --vault <dir>` 一键生成（原原型脚本 `scripts/export-obsidian.ts` 已收编为调用同一引擎的薄封装）。

---

## 0. 结论速览

1. **概念上同构**：learnloop 的 atom ≈ Obsidian 的 permanent note，deps ≈ wikilink，学习线 ≈ MOC / 文件夹，review ≈ 间隔重复。差异在于 learnloop 的原子多了一份**可执行的检验契约**（`check`）和**证据驱动的状态**。
2. **工程上已落地**：一条 `learnloop export --vault <dir>` 命令把全部原子（当前 77 个）投影为带扁平 frontmatter 的笔记，外加 Obsidian Bases 面板、JSON Canvas 1.0 有向依赖图、今日日记与根索引页；笔记中的用户批注区在重导出时原样保留。
3. **不建议反过来**：不要把掌握状态搬进 vault，也不要用 Dataview / Spaced Repetition 插件重建判分与调度。那样会得到两套真相、两套 SRS，且丢掉「跑测试 / judge 讲解」的能力。
4. **CLI / Daemon 是训练器，Obsidian 是地图与笔记本**：LearnLoop 负责检索练习、可执行判分、依赖调度、遗忘曲线与证据链；Obsidian 负责全局视野、反链上下文、排版与长期写作（本地图形交互看板另见 [views.md](./views.md)）。

---

## 1. 项目结构与投影数据流

```text
learnloop/
├─ atoms/                    77 个 KA（YAML）：ml / agent / eval / arch / quant 五线 + leetcode
├─ content/                  settle 生成的复习讲义（Markdown + frontmatter）
├─ packages/
│  ├─ core/                  atom schema + 依赖图（拓扑/环检测/状态推导）+ 三态词表 + 本地日期
│  ├─ durable/               pi-durable 封装：Workspace、证据链状态机、openSnapshot 只读快照、单写者代理
│  ├─ agent/                 study / check / plan / review / settle / candidates / obsidian.ts 投影引擎
│  ├─ daemon/                常驻 Router-Worker（终端 & 飞书通道、主动触达门禁、多模态与异步摄取）
│  └─ cli/                   命令行分发（含 learnloop export 与 web/ 本地莫兰迪工作台）
├─ apps/
│  └─ desktop/               Windows / macOS Electron 桌面工作台壳
├─ scripts/
│  ├─ gen-atoms.ts           四线/五线原子策展表（ROWS）→ 幂等生成 YAML
│  └─ export-obsidian.ts     learnloop export 的独立薄封装脚本
├─ eval/                     全链路评测（judge / router / agent / stats）
└─ docs/                     usage / cli-reference / daemon-and-feishu / views / obsidian / milestones
```

数据流：

```text
atoms/*.yaml ──loadAtoms──▶ Graph ──deriveStates──▶ status / next / plan / web
                              ▲
   evidence（SQLite 只读快照）─┼── learnloop export ──▶ Obsidian vault（Atoms / Bases / Canvas / Journal）
                              │
                              └── settle ──▶ content/*.md ──▶（仅 done 原子嵌入笔记讲义区）
```

三个关键事实决定了所有设计边界：

- **原子是文件，状态不是。** `atoms/*.yaml` 只描述「学什么、怎么验、依赖谁」；掌握状态来自 `~/.learnloop/learnloop.sqlite` 里的追加式证据链。首次冲击 `done` 须**跨天连续 2 次同类型通过**（按本地日历切日，防同日复述注水）。
- **原子库是生成物。** 四线/五线原子由 `scripts/gen-atoms.ts` 的 `ROWS` 表生成，重跑幂等覆盖；直接改这些 YAML 会在下次生成时被静默覆盖（详见 [usage.md](./usage.md)）。
- **只读快照零写原库。** `learnloop export` 与 `learnloop web` 的读路径一样，只通过 `openSnapshot` 打开临时备份快照（库不存在时退回 `EMPTY_READER`），绝不以可写方式触碰真库。

---

## 2. 两种「原子」不是一回事

Obsidian 社区说的 atomic note 是**写作原子**：一个想法一篇笔记，靠链接长成网络。LearnLoop 的 atom 是**评估原子**：一个可以在 30–120 分钟内学完、且有明确通过标准的单元。

| 维度 | Obsidian atomic note | LearnLoop atom |
|---|---|---|
| 存在形式 | `.md` + frontmatter | `.yaml` |
| 核心字段 | 标题、正文、链接、tags | `id` / `kind` / `deps` / `check` / `materials` / `estimateMin` |
| 状态 | 基本没有（或插件维护） | `locked → ready → learning → done`，由证据推导 |
| 「学会」的定义 | 作者自觉 | **跨天连续 2 次同类型 check 通过** |
| 前置关系 | 软链接，靠人读 | 硬依赖，参与拓扑排序与解锁 |
| 复习 | 插件按笔记排期 | SM-2 简化版，从证据链推导 |
| 产物 | 笔记本身 | 笔记 + 证据 + settle 讲义 |

**兼容的关键不是把 YAML 改成 Markdown，而是让 `check` 契约在笔记里活下来。** 只要笔记里还能看到「掌握标准是什么」，并且答案与讲义在未 `done` 前不提前泄露，1:1 映射就成立。

粒度同样关键：原子太碎（一个公式一个原子），检验成本会超过学习收益；太粗（一章一个原子），又定位不到卡点。当前 77 个原子大致是「一节 notebook / 一道题 / 一个机制」的粒度，与间隔重复的颗粒度匹配得较好。

---

## 3. 字段级兼容性矩阵

| learnloop | Obsidian 承载方式 | 兼容性 | 处理 |
|---|---|---|---|
| `id: ka/lc0053` | 文件名 `lc0053.md` + `aliases: [ka/lc0053]` | 中 | **斜杠不能直接做 wikilink**（会被当路径），链接一律用 slug |
| `title` | H1 + frontmatter `title` | 强 | 双写；Bases 用属性，人读用 H1 |
| `kind` | `kind` 属性 | 强 | 枚举值保留英文，展示层映射中文 |
| `deps: [ka/dp-fundamentals]` | 正文 `## 前置` 的 `[[dp-fundamentals]]` | 强 | 正文链接最稳，一定进图谱；frontmatter 另存 slug 列表供程序读 |
| `check.type/prompt` | `check_type` 属性 + `> [!abstract]` callout | 中 | **嵌套对象必须扁平化**；Properties UI 不支持嵌套 YAML |
| `check.verify/answer` | 不写进笔记 | — | 答案/测试命令留在 YAML；提前写进笔记会破坏检索练习 |
| `materials` | `## 材料` 文本/URL | 弱 | 路径在 vault 外，先按文本保留；需要可点再转 `file:///` |
| `tags` | `tags: [learnloop/atom, ml, ...]` | 强 | 首 tag 仍是线名；`learnloop/atom` 用作 Bases 与 `--prune` 作用域 |
| mastery 状态 | 生成属性 `state` / `last_passed` / `due` / `overdue_days` | 中 | SQLite 权威，属性是投影；重导出覆盖 |
| 证据链 | `## 学习记录` 列表 | 强 | 只读展示，最新在上 |
| `content/*.md` | 合并进原子笔记的 `## 讲义` | 强 | **严格 `done` 后才展示**，避免提前看结论 |
| plan | `Journal/YYYY-MM-DD.md` | 强 | 已存在则跳过，保住勾选与日记 |
| review | Bases「到期复习」视图 | 中 | 预计算 `review_due`，不依赖日期公式 |
| 依赖图 | Canvas（有向）+ Graph view（无向） | 强 | Canvas 保留前置 → 后继箭头方向 |
| 搜索/反链 | Obsidian 原生 | 强 | 与 SQLite 查询互补 |

### 五个硬约束

1. **`[[ka/lc0053]]` 解析不了。** 斜杠在 Obsidian 里是路径分隔符；文件名用 slug，完整 id 放 `aliases` 或属性。
2. **frontmatter 不能放嵌套 `check:`。** Obsidian Properties 只认文本/列表/数字/复选框/日期；嵌套对象在 UI 里不可编辑，Bases 也不方便读，必须拍平成 `check_type` 等扁平字段。
3. **日期属性会被 Obsidian 识别成 Date。** 写纯 ISO 日期 `due: 2026-10-09` 没问题，不要在日期属性里混写「2026-10-09（已过期 10 天）」。
4. **Graph view 是无向的。** 它擅长看「谁和谁相关」，不擅长看「谁是谁的前置」。方向感交给 JSON Canvas（`toEnd: "arrow"`）。
5. **两套真相一定打架。** 只要允许在 vault 里改 `state`，就要处理同步冲突。最省事的规则：**vault 只读生成，用户手写内容全部放在标记区内**。

另外两个环境细节：

- **Bases 需要 Obsidian 1.9+**（打开后若面板空白，先确认 Settings → Core plugins → Bases 已启用）；Canvas 是核心功能，无需插件；Dataview 不作为核心依赖。
- **Windows 下 Python 代码题编码**：`check` 通过 shell 跑 `verify` 时，若控制台是 GBK，Python 打印 `✅` 会触发 `UnicodeEncodeError` 导致误判 `fail`。设置 `PYTHONUTF8=1`（或 `PYTHONIOENCODING=utf-8`）即可。

---

## 4. 三种集成深度与取舍

### 方案 A：单向投影（推荐，已正式落地）

```text
learnloop（YAML + SQLite）  ──learnloop export──▶  Obsidian vault（笔记/面板/地图/日记）
        ▲                                                   │
        └───────────── 用户只读 + 写「我的笔记」标记区 ◀─────┘
```

- 原子的唯一真相仍是 `atoms/*.yaml`，状态的唯一真相仍是 SQLite。
- vault 里只有两类内容：**生成的笔记** 和 **用户标记区内的批注**。
- 重导出幂等：`%% ll:user:start %%` 与 `%% ll:user:end %%` 之间的手写内容原样保留；已存在的 `Journal/YYYY-MM-DD.md` 自动跳过，保住勾选。
- 代价：原子库或掌握状态变更后需要重新运行一次 `learnloop export`；跨设备时 SQLite 不同步，状态以导出机为准。

### 方案 B：vault 作为原子源（双向，暂不做）

把 `atoms/*.yaml` 换成 `vault/LearnLoop/Atoms/*.md`，让 `loader` 直接读 frontmatter + 正文。技术上可行，但需要补齐 Markdown 适配器、多行 prompt 落点（fenced block）以及 `gen-atoms.ts` 生成器改造，同时引入重命名、属性漂移与 Git diff 噪声风险。

**当前决策（同步 [AGENTS.md](../AGENTS.md) 否决记录）**：暂不做方案 B——除非「直接在 Obsidian 里创作与编辑原子」成为真实周常需求，否则维持方案 A 的单向投影。

### 方案 C：纯 Obsidian 重建（不做）

用 Bases/Dataview 做状态表、Spaced Repetition 插件做排期、Templater 做原子模板。这样会丢掉 LearnLoop 真正值钱的三件事：**可执行代码验证**、**开放题 LLM Judge 判分**、**依赖感知调度**，同时造成两套 SRS 打架。

### 方案对照

| 方案 | 定位 | 状态与取舍 |
|---|---|---|
| A：单向投影（`learnloop export`） | 笔记 + Bases + Canvas + Journal | **已落地**，零双源风险，日常主用 |
| B：Markdown 原子源 | 双向编辑原子定义 | **暂缓**，仅在 Obsidian 创作原子成为高频刚需时重议 |
| C：插件重建判分与调度 | 纯 Obsidian 闭环 | **否决**，两套 SRS 冲突且判分能力倒退 |

---

## 5. 命令行与 Obsidian 协同工作法

### 5.1 核心机制分工

- **终端 / Daemon 不可替代的四件事**：可执行验证（跑 `verify` 测试脚本）、开放题按 rubric 辩证判分、rewindable 证据链与历史回放、硬依赖拓扑调度。
- **Obsidian 不可替代的四件事**：全局与局部图谱浏览、反链上下文跳转、LaTeX / callout / 表格排版与长期批注沉淀、移动端纯文本阅读。

### 5.2 典型的一天（终端 + Obsidian 并排）

| 时段 | 终端（LearnLoop CLI） | Obsidian |
|---|---|---|
| 早上 2 分钟 | `learnloop plan` | 打开 `Journal/今天`，看今日 2 线与到期复习 |
| 学习 25–50 分钟 | `learnloop study <slug>`，卡住用 `/hint` | 打开对应原子笔记，看「掌握标准」「前置」「材料」，在 `我的笔记` 标记区记理解 |
| 写完作答 / 检验 | `/check` 或 `learnloop check <slug> --answer-file <笔记/草稿>` | 重跑 `learnloop export --vault <dir>`，状态与 `## 学习记录` 自动更新 |
| 复习 10 分钟 | `learnloop review` → 逐个 `check` | 打开 `学习面板.base` 的「到期复习」视图；用 `学习地图.canvas` 看上下文 |
| 每周复盘 | `learnloop status` / `learnloop web` | 用 Bases 按线检视进度与 `学习地图.canvas` 查找薄弱分支 |

注意顺序：**先被检验，再看讲义**。`done` 之前 `## 讲义（沉淀）` 默认锁定，防止把检索练习退化成阅读理解。

---

## 6. `learnloop export` 使用指南

### 用法

```bash
# 标准 CLI 命令（推荐）
learnloop export --vault <vault-dir> \
  [--folder LearnLoop] \
  [--today YYYY-MM-DD] \
  [--dry-run] \
  [--prune]

# 等价独立脚本入口（未 npm link 时也可直接跑）
node --experimental-strip-types scripts/export-obsidian.ts --vault <vault-dir> \
  [--folder LearnLoop] [--atoms atoms] [--db ~/.learnloop/learnloop.sqlite] \
  [--today YYYY-MM-DD] [--dry-run] [--prune]
```

常用参数说明（完整参数见 [cli-reference.md](./cli-reference.md)）：

- `--vault <dir>`：必填，目标 Obsidian vault 根目录。
- `--folder <name>`：vault 内的输出子目录，默认 `LearnLoop`。
- `--today <YYYY-MM-DD>`：覆盖今日日期（用于补生成指定日期的 `Journal/` 或固定时间点测试）。
- `--dry-run`：仅计算写入、未变、跳过与清理清单并输出统计，不修改任何文件。
- `--prune`：自动清理 `Atoms/` 目录下已不在当前原子库中的孤立笔记（**安全边界**：只删除带有 `learnloop/atom` 标签的生成笔记，绝不误删手工建立的其他笔记）。

### 生成产物结构

```text
<vault>/<folder>/
├─ <folder>.md               根 MOC 索引页：今日入口 + 嵌入面板 + 嵌入地图 + 命令速查
├─ 学习面板.base              Obsidian Bases 仪表盘（4 视图：到期复习 / 四线总览 / 已掌握 / 待检验）
├─ 学习地图.canvas            JSON Canvas 1.0 有向依赖图（列 = 拓扑深度，箭头 = 前置 → 后继，颜色 = 状态）
├─ Atoms/<slug>.md           全部原子笔记（当前 77 篇）
└─ Journal/YYYY-MM-DD.md     今日计划日记（文件已存在时自动跳过，保留用户勾选）
```

### 原子笔记结构（节选）

```markdown
---
atom_id: ka/lc0053
title: 最大子数组和（Kadane DP）
kind: algorithm
line: lc
state: done
evidence_passed: 2
evidence_total: 2
estimate_min: 30
check_type: code-problem
deps:
  - dp-fundamentals
unlocks: []
review_due: true
overdue_days: 10
tags:
  - learnloop/atom
  - lc
aliases:
  - ka/lc0053
last_passed: 2026-10-08
mastered: 2026-10-08
due: 2026-10-09
---

# 最大子数组和（Kadane DP）

> [!abstract] 掌握标准 · 代码题
> O(n) 时间求最大子数组和，说明与分治解法的关系

> [!info]- 状态
> ✅ **已掌握** · 证据 2/2 · 约 30 分钟
> 线 `lc` · 类型 算法 · 检验 `code-problem`
> 最近通过 2026-10-08 · 下次复习 2026-10-09（已过期 10 天）

## 前置
- [[dp-fundamentals]] — 动态规划基础（状态/转移/初始化）

## 讲义（沉淀）
### 核心结论
- 定义 f(i) 为以 nums[i] 结尾的最大子数组和，f(i)=max(nums[i], f(i-1)+nums[i])。
...

## 我的笔记
%% ll:user:start %%
（在这里写你的理解、类比、疑问；重新导出会原样保留这一段。）
%% ll:user:end %%
```

- **frontmatter** 给 Bases 与脚本读，**正文**给人读；
- `## 前置` / `## 解锁` 的 wikilink 让 Graph view 自动连边；`## 讲义` 在 `done` 前仅显示锁定提示，`done` 后才合并展示 `content/` 讲义正文；
- `%% ll:user:start %%` 与 `%% ll:user:end %%` 之间是唯一面向用户编辑的持久化批注区，每次重导出自动保留。

### 打开方式

```powershell
# 方式 1：Obsidian → Open folder as vault → 选择 <vault-dir>
# 方式 2：URI（vault 需已在 Obsidian 中注册）
obsidian "obsidian://open?vault=<vault-name>&file=LearnLoop/LearnLoop"
```

---

## 7. 演进状态与后续候选

| 阶段 | 内容 | 当前状态 |
|---|---|---|
| **Phase 0** | 原型设计、兼容性分析与字段约束验证 | **已落地** |
| **Phase 1** | 投影引擎入 `packages/agent/src/obsidian.ts`，收编为 `learnloop export --vault`（含 `--folder` / `--today` / `--dry-run` / `--prune` 与自动化测试），`scripts/export-obsidian.ts` 转为薄封装 | **已落地** |
| **Phase 2（部分）** | `learnloop check <slug> --answer-file <path>`（支持把 Obsidian 写好的推导/讲解直接交 Judge） | **已落地** |
| **Phase 2（候选）** | `open <slug>`（URI 跳转）、`today`（`plan` + 写 Journal 合并）、`import-notes`（把用户批注区作为陪学上下文） | 按需排期 |
| **Phase 3（方案 B）** | Markdown 原子源（`loader` 直接解析 vault `.md` 替代 YAML） | **明确暂缓**（见 [AGENTS.md](../AGENTS.md) 否决记录） |

---

## 8. 风险与边界

- **不要双源真相**：`state` 只能由 CLI / Daemon 写入 SQLite；在 vault 里手动改 `state` 不会写回数据库，且下次导出会被覆盖。
- **不要把答案写进笔记**：`check.answer` / `verify` 留在 YAML，讲义严格在 `done` 后展开，保证检索练习有效。
- **不要污染个人主 vault 的通用标签**：`ml` / `math` 这类标签并入既有个人 vault 时可能与旧笔记混杂；建议使用独立 vault 或用 `--folder` 隔离目录。
- **注意跨设备同步边界**：Obsidian vault 可通过同步盘同步，但 SQLite 不适合多机并发同步；跨设备场景以执行导出的机器为准。
- **`content/` 讲义滞后保护**：`content/` 属于生成物，即使磁盘上提前存在旧讲义，投影仍以 SQLite 快照中的实时 `state === "done"` 为准决定是否展示。

---

## 9. 参考

- [Obsidian Properties](https://obsidian.md/help/properties)
- [Obsidian Bases syntax](https://obsidian.md/help/bases/syntax)
- [Obsidian Bases functions](https://obsidian.md/help/bases/functions)
- [JSON Canvas Spec 1.0](https://jsoncanvas.org/spec/1.0/)
- 仓内文档：[README](../README.md) · [日常使用](./usage.md) · [CLI 速查](./cli-reference.md) · [Web 与桌面视图](./views.md) · [里程碑](./milestones.md) · [AGENTS.md](../AGENTS.md)
