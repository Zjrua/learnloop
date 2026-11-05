# LearnLoop × Obsidian：知识点原子化的兼容性与 CLI 学习法

> 研究问题：learnloop 的「知识点原子化」能不能和 Obsidian 结合？以及 CLI 模式下它怎么帮人学习？
>
> 结论先说：**能，而且互补性很强；但要把「真相」和「视图」分开**。YAML 原子库 + SQLite 证据链是真相，Obsidian vault 是可读、可连、可复习的投影。本文附带一个已跑通的原型：`scripts/export-obsidian.ts`。

---

## 0. 结论速览

1. **概念上同构**：learnloop 的 atom ≈ Obsidian 的 permanent note，deps ≈ wikilink，四线 ≈ MOC/文件夹，review ≈ 间隔重复。差异在于 learnloop 的原子多了一份**可执行的检验契约**（`check`）和**证据驱动的状态**。
2. **工程上可行**：一条命令把 77 个原子投影成 77 篇带 frontmatter 的笔记，外加 Bases 面板、Canvas 依赖图、今日日记；笔记里的用户批注在重导出时保留。
3. **不建议反过来**：不要把掌握状态搬进 vault，也不要用 Dataview/Spaced Repetition 插件重建判分与调度。那会得到两套真相、两套 SRS，且丢掉「跑测试 / judge 讲解」的能力。
4. **CLI 是训练器，Obsidian 是地图与笔记本**：CLI 负责检索练习、可执行判分、依赖调度、遗忘曲线、证据链；Obsidian 负责全局视野、反链上下文、排版与长期写作。两者拼起来才是完整闭环。

---

## 1. 项目结构速览

```
learnloop/
├─ atoms/           77 个 KA（YAML）：ml / agent / eval / arch / quant 五线 + leetcode
├─ content/         settle 生成的复习讲义（Markdown + frontmatter）
├─ packages/
│  ├─ core/         atom schema + 依赖图（拓扑/环检测/状态推导），纯函数
│  ├─ durable/      pi-durable 封装：Workspace、证据链状态机、rewindable mastery doc
│  ├─ agent/        study / check / plan / review / settle 五个 loop 动作
│  └─ cli/          参数解析与命令分发
├─ scripts/
│  ├─ gen-atoms.ts  四线原子策展表（ROWS）→ 幂等生成 YAML
│  └─ export-obsidian.ts   ← 本文新增：Obsidian 投影原型
├─ eval/            judge 回归（accuracy / κ）
└─ docs/            usage / milestones / 本文
```

数据流：

```
atoms/*.yaml ──loadAtoms──▶ Graph ──deriveStates──▶ status / next / plan
                              ▲
        evidence（SQLite）────┘
              │
              └── settle ──▶ content/*.md
```

当前真实库（复制到临时路径读取，未动真库）的状态：**77 个原子，✅17 done / ▶️15 ready / 🔒45 locked**。

三个关键事实，决定了后面所有设计：

- **原子是文件，状态不是。** `atoms/*.yaml` 只描述「学什么、怎么验、依赖谁」；掌握状态来自 `~/.learnloop/learnloop.sqlite` 里的追加式证据链。连续 2 次同类型 check 通过 → `done`。
- **原子库是生成物。** 四线原子由 `scripts/gen-atoms.ts` 的 `ROWS` 表生成，重跑幂等覆盖；直接改 YAML 会被下次生成静默覆盖（AGENTS.md 已注明）。
- **settle 已经在写 Markdown。** `content/<kind>/<slug>.md` 带 YAML frontmatter（`atom` / `kind` / `deps` / `mastered` / `evidence`）。也就是说，learnloop 早就有一只脚踩在 Obsidian 的格式里，只是没有把链接、属性、面板补齐。

---

## 2. 两种「原子」不是一回事

Obsidian 社区说的 atomic note，是**写作原子**：一个想法一篇笔记，靠链接长成网络。LearnLoop 的 atom 是**评估原子**：一个可以在 30–120 分钟内学完、并且有明确通过标准的单元。

| 维度 | Obsidian atomic note | LearnLoop atom |
|---|---|---|
| 存在形式 | `.md` + frontmatter | `.yaml` |
| 核心字段 | 标题、正文、链接、tags | `id` / `kind` / `deps` / `check` / `materials` / `estimateMin` |
| 状态 | 基本没有（或插件维护） | `locked → ready → learning → done`，由证据推导 |
| 「学会」的定义 | 作者自觉 | 连续 2 次同类型 check 通过 |
| 前置关系 | 软链接，靠人读 | 硬依赖，参与拓扑排序与解锁 |
| 复习 | 插件按笔记排期 | SM-2 简化版，从证据链推导 |
| 产物 | 笔记本身 | 笔记 + 证据 + settle 讲义 |

**兼容的关键，不是把 YAML 改成 Markdown，而是让 `check` 契约在笔记里活下来。** 只要笔记里还能看到「掌握标准是什么」，并且答案不提前泄露，1:1 映射就成立。

粒度也值得说清楚：原子太碎（一个公式一个原子），检验成本会超过学习收益；太粗（一章一个原子），又定位不到卡点。当前 77 个原子大致是「一节 notebook / 一道题 / 一个机制」的粒度，和间隔重复的颗粒度匹配得不错。

---

## 3. 字段级兼容性矩阵

| learnloop | Obsidian 承载方式 | 兼容性 | 处理 |
|---|---|---|---|
| `id: ka/lc0053` | 文件名 `lc0053.md` + `aliases: [ka/lc0053]` | 中 | **斜杠不能直接做 wikilink**（会被当路径），链接一律用 slug |
| `title` | H1 + frontmatter `title` | 强 | 双写；Bases 用属性，人读用 H1 |
| `kind` | `kind` 属性 | 强 | 枚举值保留英文，展示层映射中文 |
| `deps: [ka/dp-fundamentals]` | 正文 `## 前置` 的 `[[dp-fundamentals]]` | 强 | 正文链接最稳，一定进图谱；frontmatter 里另存 slug 列表供程序读 |
| `check.type/prompt` | `check_type` 属性 + `> [!abstract]` callout | 中 | **嵌套对象必须扁平化**；Properties UI 不支持嵌套 YAML |
| `check.verify/answer` | 不写进正文 | — | 答案/测试命令留在 YAML；提前写进笔记会破坏检索练习 |
| `materials` | `## 材料` 文本/URL | 弱 | 路径在 vault 外，先按文本保留；需要可点再转 `file:///` |
| `tags` | `tags: [learnloop/atom, ml, ...]` | 强 | 首 tag 仍是线名；`learnloop/atom` 用作 Bases 作用域 |
| mastery 状态 | 生成属性 `state` / `last_passed` / `due` / `overdue_days` | 中 | SQLite 权威，属性是投影；重导出覆盖 |
| 证据链 | `## 学习记录` 列表 | 强 | 只读展示，最新在上 |
| `content/*.md` | 合并进原子笔记的 `## 讲义` | 强 | done 后才展示，避免提前看结论 |
| plan | `Journal/YYYY-MM-DD.md` | 强 | 已存在则跳过，保住勾选 |
| review | Bases「到期复习」视图 | 中 | 预计算 `review_due`，不依赖日期公式 |
| 依赖图 | Canvas（有向）+ Graph view（无向） | 强 | Canvas 才保留箭头方向 |
| 搜索/反链 | Obsidian 原生 | 强 | 与 SQLite 查询互补 |

### 五个硬约束（踩过才知道）

1. **`[[ka/lc0053]]` 解析不了。** 斜杠在 Obsidian 里是路径分隔符；文件名用 slug，id 放 aliases 或属性。
2. **frontmatter 不能放嵌套 `check:`。** Obsidian Properties 只认文本/列表/数字/复选框/日期；嵌套对象在 UI 里不可编辑，Bases 也不方便读。必须拍平成 `check_type` / `check_prompt`（或正文 fenced block）。
3. **日期属性会被 Obsidian 识别成 Date。** 脚本写 `due: 2026-10-09` 没问题，但别在属性里写「2026-10-09（已过期 10 天）」这种混合字符串。
4. **Graph view 是无向的。** 它擅长看「谁和谁相关」，不擅长看「谁是谁的前置」。方向感交给 Canvas（`toEnd: "arrow"`）。
5. **两套真相一定打架。** 只要允许在 vault 里改 `state`，就要处理冲突。最省事的规则：**vault 只读生成，用户笔记写在标记区**。

另外两个环境级 gotcha：

- **Bases 需要 Obsidian 1.9+**（本机 1.12.7，没问题）；Dataview 是社区插件，不应作为核心依赖。
- **Windows 下 Python 校验可能被编码坑**：`check` 用 shell 跑 `verify`，Python 打印 `✅` 时若控制台是 GBK 会 `UnicodeEncodeError`，导致正确答案被判 fail。设置 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` 即可（实测 `lc0053` 从 exit 1 变 exit 0）。

---

## 4. 三种集成深度

### 方案 A：单向投影（推荐，已实现）

```
learnloop（YAML + SQLite）  ──export──▶  Obsidian vault（笔记/面板/地图/日记）
        ▲                                        │
        └────────── 用户只读 + 写「我的笔记」 ◀──┘
```

- 原子的唯一真相仍是 `atoms/*.yaml`，状态的唯一真相仍是 SQLite。
- vault 里只有两类东西：**生成的笔记** 和 **用户标记区内的批注**。
- 重导出幂等；`%% ll:user:start %%` 与 `%% ll:user:end %%` 之间的内容原样保留；已存在的 Journal 不覆盖，保住勾选。
- 代价：原子改动后要重新导出；跨设备时 SQLite 不同步，状态会滞后。

这是当前唯一「没有双源真相」的方案，也是原型的实现方式。

### 方案 B：vault 作为原子源（双向，可选）

把 `atoms/*.yaml` 换成 `vault/LearnLoop/Atoms/*.md`，让 `loader` 直接读 frontmatter + 正文。技术上可行，但要补三件事：

1. **Markdown 适配器**：拆 frontmatter，把扁平字段还原成 `AtomFile`；`deps` 从属性或 `## 前置` 的 wikilink 读。
2. **多行 prompt 的落点**：Properties 的单行输入不适合长 prompt。更稳的是正文里的 fenced block：

   ````md
   ```yaml learnloop-check
   type: feynman
   prompt: |
     不看笔记讲清……
   ```
   ````

3. **生成器改造**：`gen-atoms.ts` 从写 YAML 改成写 Markdown（或双写），并处理「Obsidian 属性编辑器把日期/列表重排」的差异。

什么时候值得做：你确实想在 Obsidian 里**创作/修改原子**（改 prompt、加材料、拆原子），并且接受「YAML 不再是唯一真相」。如果只是读和复习，方案 A 足够。

风险：重命名、属性类型漂移、生成器覆盖、Git diff 噪声。缓解方式：`id` 只放 frontmatter，文件名可改；加载时校验 schema；生成物与手写物分目录。

### 方案 C：纯 Obsidian 重建（不推荐）

用 Bases/Dataview 做状态表、Spaced Repetition 插件做排期、Templater 做原子模板。看起来什么都有，但会丢掉 learnloop 真正值钱的三件事：

- **可执行验证**：跑 `pytest` / 测试脚本，exit 0 才算过；
- **可判分的开放题**：feynman/derivation 用 LLM judge 按 rubric 评分；
- **依赖感知的调度**：前置没 done 的原子不进入候选池。

所以 C 只适合做「展示层」，不适合做「训练层」。

### 推荐路线

| 阶段 | 做什么 | 为什么 |
|---|---|---|
| 现在 | A：投影 + Bases + Canvas + Journal | 零双源风险，立刻可读可复习 |
| 下一步 | 把原型收编成 `learnloop export --vault` | 一条命令，可测试、可发现 |
| 可选 | B：Markdown 原子源 | 只有「在 Obsidian 里创作原子」成为真实需求时才做 |
| 不做 | C：用插件重建判分与调度 | 两套 SRS 会互相打架，且判分能力倒退 |

---

## 5. CLI 如何帮助学习

### 5.1 现有命令对应的学习机制

| 命令 | 机制 | 学习科学依据 | 产物 |
|---|---|---|---|
| `status` / `next` | 依赖图推导 locked/ready，按拓扑序推荐 | 最近发展区（ZPD）：只推「前置已会」的下一步 | 候选池 |
| `plan` | 每天最多 2 线、延续活跃线、不补课不追赶 | 降低决策疲劳；防弃坑优先于推进速度 | 今日计划 + progress.md 一行 |
| `study <slug>` | 苏格拉底式多轮对话，先诊断再教学，一次只问一个引导问题 | 生成效应、自我解释；避免直接灌输 | 对话记录（durable） |
| `check <slug>` | code-problem 跑测试；quiz/feynman/derivation 走 judge | 检索练习 + 可执行验证；连续 2 次同类型通过才算 done | 证据链 |
| `review` | 从证据链推导 SM-2 简化版间隔 | 间隔重复；失败降 ease，通过升 ease | 到期清单 |
| `settle <slug>` | 把 done 原子整理成「核心结论/易错点/复查建议」 | 精细化复述、生成效应 | `content/*.md` 讲义 |
| `import-done` | 按可考据日期导入历史进度 | 诚实基线；遗忘曲线从真实完成日起算 | done 证据 |

其中最关键的设计是：**掌握不由用户勾选，由 check 的实际执行证据驱动。** 这是它和「Obsidian 里打个勾」最本质的区别。

### 5.2 典型的一天（终端 + Obsidian 并排）

| 时间 | 终端 | Obsidian |
|---|---|---|
| 早上 2 分钟 | `learnloop plan` | 打开 `Journal/今天`，看今日 2 线 + 到期复习 |
| 学习 25–50 分钟 | `learnloop study <slug>`，卡住时问导师 | 打开对应原子笔记，看「掌握标准」「前置」「材料」 |
| 学完 | `/check`（或另开终端 `learnloop check <slug>`） | 重新导出后，状态从 ▶️ 变 🔥/✅，证据写进 `## 学习记录` |
| 复习 10 分钟 | `learnloop review` → 逐个 `check` | Bases「到期复习」视图；Canvas 看上下文 |
| 每周 | `learnloop status` | Bases「全部原子」按线分组 + 学习地图，找孤岛和断链 |

注意顺序：**先在终端被检验，再回笔记看讲义**。原型里 `done` 之前 `## 讲义（沉淀）` 是锁住的，就是防止「先看结论再去做题」把检索练习变成阅读理解。

### 5.3 终端不可替代的四件事

1. **可执行验证**：`verify` 跑真实测试，exit code 是唯一标准。Obsidian 插件做不到。
2. **开放题判分**：feynman/derivation 由 judge 按 rubric 评分，能指出「缺了哪个中间步」。
3. **证据链与回读**：每次 check 的日期、类型、通过与否、反馈都追加保存；durable doc 支持按 entry 回读任意时点（「上周我会什么」）。
4. **依赖感知的调度**：locked 原子不会进入候选池；review 也只对学过的原子排期。

### 5.4 Obsidian 不可替代的四件事

1. **全局与局部图谱**：77 个原子在终端里是一列，在 Graph view 里是一个可缩放的网络。
2. **反链与上下文**：从 `lc0053` 点回 `dp-fundamentals`，再看谁引用了它。
3. **写作与排版**：LaTeX、callout、表格、图片；settle 的讲义和你的批注放在同一页。
4. **移动端与长期可读**：手机上看笔记、通勤时复习；Markdown 不会被工具锁死。

### 5.5 值得补的 CLI 接口（按 ROI 排序）

1. **`learnloop export --vault <dir>`**：把原型收编进 CLI，加 `--prune`/`--dry-run`，写 golden test。
2. **`learnloop open <slug>`**：拼 `obsidian://open?vault=<name>&file=LearnLoop/Atoms/<slug>`，一行命令从终端跳到笔记；需要 vault 名可配置。
3. **`learnloop check <slug> --answer-file <path>`**：把在 Obsidian 里写好的讲解直接喂给 judge，省掉终端多行粘贴。当前 `runCheckFlow` 只支持交互输入，加一个参数即可。
4. **`learnloop today`**：`plan` + 写 Journal + 可选 `open`，把「早上 2 分钟」压成一条命令。
5. **`learnloop note <slug>`**：打开笔记并定位到「我的笔记」标记区，减少找文件成本。
6. **`learnloop import-notes`**：把「我的笔记」作为 `study` 的上下文（RAG-lite），让导师知道你已经写过什么、卡在哪。这个价值高但实现重，放最后。

前三个都是小改动，建议先做；第 6 个会改变 study 的 prompt 结构，需要单独设计。

---

## 6. 原型：`scripts/export-obsidian.ts`

### 用法

```bash
node --experimental-strip-types scripts/export-obsidian.ts \
  --vault <vault-dir> \
  [--atoms atoms] \
  [--db ~/.learnloop/learnloop.sqlite] \
  [--today YYYY-MM-DD]
```

### 产物

```
<vault>/LearnLoop/
├─ LearnLoop.md              索引：今日 + 嵌入面板 + 嵌入地图 + 命令速查
├─ 学习面板.base             Bases：今日可学 / 到期复习 / 全部原子 / 已掌握
├─ 学习地图.canvas           JSON Canvas：列 = 拓扑深度，箭头 = 前置 → 后继，颜色 = 状态
├─ Atoms/<slug>.md           77 篇原子笔记
└─ Journal/YYYY-MM-DD.md     今日计划（已存在则跳过）
```

### 一篇笔记长什么样（节选）

```markdown
---
atom_id: ka/lc0053
title: 最大子数组和（Kadane DP）
kind: algorithm
line: lc
state: done
evidence_passed: 1
evidence_total: 1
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
> ✅ **已掌握** · 证据 1/1 · 约 30 分钟
> 线 `lc` · 类型 算法 · 检验 `code-problem`
> 最近通过 2026-10-08 · 下次复习 2026-10-09（已过期 10 天）

## 前置
- [[dp-fundamentals]] — 动态规划基础（状态/转移/初始化）

## 讲义（沉淀）
### 核心结论
- 定义 f(i) 为以 nums[i] 结尾的最大子数组和，f(i)=max(nums[i], f(i-1)+nums[i])。
...
```

- **frontmatter** 是给 Bases 和脚本读的；**正文**是给人读的。
- `## 前置` / `## 解锁` 的 wikilink 让 Graph view 自动长出依赖边；`## 讲义` 在 done 前只显示锁定提示，done 后才展开正文。
- `## 我的笔记` 里的标记区在重导出时保留，是唯一「用户可以写」的地方。
- 页脚 `%% ... %%` 是 Obsidian 注释，阅读视图不显示。

### 已验证

| 检查项 | 结果 |
|---|---|
| 原子笔记 | 77 篇，frontmatter 全部可被 YAML 解析 |
| wikilink | 156 条，0 条悬空（目标笔记都存在） |
| Canvas | 78 节点 / 78 边（77 原子 + 标题），id 唯一，无悬空边 |
| Bases | 合法 YAML，4 个视图 |
| 幂等 | 重导出保留「我的笔记」，Journal 已存在则跳过 |
| 状态投影 | 用真实库副本导出：17 done / 15 ready / 45 locked；`check lc0053` 后变 learning 并写入 1 条证据 |

未验证：Bases/Canvas 在 Obsidian 里的**视觉渲染**需要手动打开 vault 确认（脚本只能校验语法与引用完整性）。本机 Obsidian 1.12.7，Bases 可用；官方 CLI 需要 Obsidian 正在运行。打开后若面板空白，先确认 Settings → Core plugins → Bases 已启用；Canvas 是核心功能，无需插件。

### 打开方式

```powershell
# 方式 1：Obsidian → Open folder as vault → 选择 <vault>
# 方式 2：URI（vault 需已在 Obsidian 中注册）
obsidian "obsidian://open?vault=<vault-name>&file=LearnLoop/Atoms/lc0053"
```

原型验证用的临时 vault 在 `%TEMP%\learnloop-vault-lc`（含一篇 done 的 lc0053）与 `%TEMP%\learnloop-vault-check`（learning 状态），可以直接打开看效果。

---

## 7. 落地路线图

**Phase 0（已完成）**：原型脚本 + 本文 + 临时 vault 验证。

**Phase 1（0.5 天）**：把脚本收编成 CLI 命令。
- `packages/cli/src/index.ts` 加 `export` 分支；help 文本补一行。
- 逻辑搬到 `packages/agent/src/obsidian.ts`，脚本只做 thin wrapper。
- 加 golden test：固定 `--today`、固定 db 快照，断言笔记数、链接无悬空、canvas 边数、base YAML 可解析。
- README/docs 索引补链接。

**Phase 2（1 天）**：三个桥接命令。
- `open <slug>`：拼 URI；vault 名从 `--vault-name` 或 `.obsidian` 配置读。
- `check --answer-file`：`runCheckFlow` 增加可选 `answer` 参数，跳过交互输入。
- `today`：`plan` + 写 Journal（复用投影的 renderJournal）。

**Phase 3（2–3 天，可选）**：Markdown 原子源。
- `loader` 支持 `.md`；schema 校验不变；`gen-atoms` 双写或切换。
- 只对「确实要在 Obsidian 里创作原子」的需求做，否则收益不如 Phase 2。

---

## 8. 风险与边界

- **不要双源真相**：`state` 只能由 CLI 写；用户在 vault 改 `state` 会在下次导出被覆盖，且不会改变 SQLite。
- **不要把答案写进笔记**：`check.answer` / `verify` 留在 YAML；讲义 done 后可见。否则检索练习失效。
- **不要解析任意 vault**：只认 `LearnLoop/` 下带 `learnloop/atom` 标签的笔记，避免误伤用户其他笔记。
- **标签污染**：并入个人 vault 时，`ml` / `math` 这类通用 tag 会和既有笔记混在一起；要么用独立 vault，要么把线/topic 改成 `learnloop/ml` 前缀。
- **不要依赖社区插件做核心**：Bases 是核心功能；Dataview、Spaced Repetition、Templater 只能做增强。两套 SRS 会互相打架。
- **注意同步边界**：vault 可能进 iCloud/OneDrive；SQLite 不会。跨设备时状态以导出机为准，或者把 SQLite 也放进同步目录（有并发风险）。
- **Windows 编码**：Python verify 打印 emoji 时设 `PYTHONUTF8=1`；否则正确答案会被判 fail。
- **content/ 可能过期**：`content/` 是生成物，可能与当前 SQLite 不一致（本机就有一篇 `lc0053` 的 content 但库里没有证据）。投影以 SQLite 为准，且只在 done 时展示讲义。

---

## 9. 参考

- [Obsidian CLI](https://obsidian.md/help/cli)（官方 CLI，需要 Obsidian 运行中）
- [Obsidian Properties](https://obsidian.md/help/properties)
- [Obsidian Bases syntax](https://obsidian.md/help/bases/syntax)
- [Obsidian Bases functions](https://obsidian.md/help/bases/functions)
- [JSON Canvas Spec 1.0](https://jsoncanvas.org/spec/1.0/)
- 仓内：[README](../README.md)、[日常使用](./usage.md)、[里程碑](./milestones.md)、[AGENTS.md](../AGENTS.md)
