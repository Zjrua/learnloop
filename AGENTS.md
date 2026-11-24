# AGENTS.md

在 learnloop 仓内工作的 agent 读这里。项目定位见 [README.md](./README.md)，日常使用节奏见 [docs/usage.md](./docs/usage.md)；本文件只放维护迭代需要的约定，以及环境本身说不出来的 gotcha。

## 命令

```bash
npm install --ignore-scripts
npm run check                          # tsc --noEmit，提交前的类型门
npx vitest run                         # 测试
learnloop <cmd>                        # npm link（packages/cli 里，一次性）后可用
node packages/cli/src/index.ts <cmd>   # 未 link 时的等价形式
node --experimental-strip-types eval/run.ts self-check   # eval stats 自检（快，不调 LLM）
node --experimental-strip-types eval/run.ts judge        # M4 judge 回归，真实 LLM（.env）；加 --dry-run 走桩
```

无构建步骤：Node ≥ 23.6 原生跑 .ts，源码即运行时。atoms 目录默认取 cwd 下的 `./atoms`（不存在则 `~/.learnloop/atoms`），仓内免 `--atoms`。

## 原子库是生成物

四线原子（`ml-*` / `agent-*` / `eval-*` / `arch-*` / `quant-*` 前缀）由 `scripts/gen-atoms.ts` 的 `ROWS` 数据表生成，重跑幂等覆盖同名文件。**改这些原子改 `ROWS` 再重跑脚本**——直接编辑这些 yaml 会在下次生成时被静默覆盖。leetcode 与前置概念原子（`lc*` 及无前缀）是手写的，直接改 yaml。

## gotchas

- code-problem 的 `verify` 相对路径以 atoms 目录的**父目录**为 cwd 解析——`../Interview_prep/...` 依赖该仓与本仓同级 clone。
- `~/.learnloop/learnloop.sqlite` 是真实掌握状态（rewindable 证据链）。调试一律 `--db <临时路径>`，真库保持原样。
- 纯读命令（status / next / review / plan / history）与导出脚本一律经 `openSnapshot`（`packages/durable/src/snapshot.ts`）：node:sqlite 只读连接 → `backup()` 成临时快照 → pi-durable 打开快照。pi-durable 的 open 会迁移 schema、写 WAL，又没有可用的只读 session（`createSession` 无 `readOnly` 选项；存储层 `mode: "read-only"` 初始化即失败）——别为了「只是读」直接 `Workspace.open` 真库。
- 真库首次被 pi-durable ≥1.4 打开会自动迁移 SQLite schema 到 v2，**之后不可回滚**到 ≤1.3.0——动基座版本前先备份真库。1.5 ↔ 1.6 同为 v2：learnloop 只写自有 doc，实测两版互相可读写（2026-11-23 副本验证）；官方不保证的是「1.6 写过 `pi.tool` v4 / `pi.generation` v3 的库」，用到 pi 自有 task 文档（M7）后此结论需重验。
- chord 1.6 起根入口不再转出 context 子模块：`Context` / `BACKGROUND_CONTEXT` 一律从 `@earendil-works/chord/context` 引。
- `content/` 是 settle 的 LLM 生成产物；`imports.yaml` 导入幂等（已有证据自动跳过）。两者都可安全重生成。
- `.env.omlx` → `.env` → `.env.local` 按序加载且不覆盖已有 key（本地 oMLX 优先、远端 fallback）；前两个在 `.gitignore` 里。
- 判分故障是判定三态里的 `unavailable`（原因词表在 `packages/core/src/verdict.ts`）：不写证据链，记在 `UnjudgedDoc`。新增任何写证据的路径都走 `recordEvidence`——它会顺手清掉该原子同类型的未判定项。

## 代码地图

| 路径 | 职责 |
|---|---|
| `packages/core` | atom schema + 校验、依赖图（拓扑/环检测/状态推导）、判定三态词表（`verdict.ts`）——纯函数，无 IO |
| `packages/durable` | pi-durable 封装：Workspace、证据链状态机（`recordEvidence` 带 `at` 支持历史导入）、未判定记录（`UnjudgedDoc`）、只读快照（`snapshot.ts`） |
| `packages/agent` | loop 动作：study 陪学（fail 反馈注入 / `/hint` / 渐进摘要）、check 检验（三态）、plan 节奏调度、review 遗忘曲线、settle 沉淀 |
| `packages/cli` | 参数解析与命令分发（`index.ts`，help 文本也在这里）；命令实现在 `commands/`，status / plan / history 的纯计算在 `view.ts` |
| `packages/daemon` | 常驻的 Router-Worker：Router（门禁 + 评估器）、碎片检验与调度器的 durable task、主动触达门禁、通道抽象、摄取 |
| `eval/` | judge 回归体系（accuracy / κ；判分故障的样本单独计数，不进混淆矩阵） |
| `scripts/gen-atoms.ts` | 四线原子策展层（见上节） |
| `tests/` | 仓库级一致性测试：代码地图 ↔ 目录、docs 内链、milestones 格式、README 版本行 ↔ lockfile |

## 推进方向（2026-11 定）

主线：从人驱动 CLI 走向可信的半自动学习系统，按四级台阶——**判定可信 → 状态可信 → 行为可信 → 运行可信**，顺序不可换：自主性必须建立在判定完备与写路径受控之上。任务级判据见 [docs/plans/](./docs/plans/)；设计纪律参考 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（docs 000/001）与 pi-durable changelog。

**M6 · 判定与状态可信 ✅**（2026-11-23 交付，记录见 [docs/milestones.md](./docs/milestones.md)）——原定范围与落地方式：

- judge 三态 `pass / fail / unavailable`（12fa Task 2 升格）：判分故障不落证据、不清「连续 2 次」计数，记入 `UnjudgedDoc`，由 status / plan 的「未判定」提示重检；原因词表对齐 pi `runFailure`（`no_model` / `model_error` / `nothing_to_answer` / `faulted`）
- 纯读命令走只读快照 `openSnapshot`——「真库只读」从约定变机制（原计划的 `createSession(storage, { readOnly: true })` 不是真实 API，见 gotchas）
- status / plan 按「需要我做什么（今日 plan + 到期 review + 未判定项）→ 健康概览」排序，健康态不占版面；完整清单在 `status --all`，单原子历史是 `history <atom>`
- 文档一致性 vitest（`tests/`）：代码地图↔实际目录、docs 内链、milestones 格式、README 版本行↔lockfile
- agent / eval 线原子补素材引用：12fa 各章与 dsh docs 000/001（`ROWS` 的 `extraMaterials`）；arch 线原子讲 LLM 架构，与 dsh 无关，未挂

**M7 · 行为与运行可信**（底座已随 pi-durable 1.5 / 1.6 就位，勿提前启动）：

- 自动写库路径（record-check 等 cron/agent 路径）一律 observe→auto：先 dry-run 记录「会写什么证据」，样本人审后再真写
- 复习调度 daemon 化：pi durable sleeps + `onWake` 替代 cron 硬扫，到期即达；crash-loop 防护由 pi 内置
- hermes 接管 loop 例行判分，人只处理需要人决定的事项

**视图层 · Obsidian 投影（按需，不占 M6/M7 排期）**：原型 `scripts/export-obsidian.ts` + [docs/obsidian.md](./docs/obsidian.md) 已验证（幂等、无双源真相）。收编成 `learnloop export`（Phase 1）的触发条件 = **连续两周真实在 vault 里复习/看图**——投影的价值由打开频率证明；未触发则原型归档。导出与纯读命令共用只读快照 `openSnapshot`。

**不做**（否决记录，防重议；有新证据再翻案并更新此处）：

- Trigger/Ticket/Policy/Panel 事件机器——单人工具授权即操作者本人，搬来是负资产
- vault 作为原子源（方案 B / Phase 3）——除非「在 Obsidian 里创作原子」成为真实周常需求
- study/check 迁 pi agent runtime——自有 `chat()` 封装够用，只借它的失败词表
- 数值化掌握分数——证据推导的 done/learning 二态 + 遗忘曲线已覆盖，分数引入校准负担
- 提前做常驻 daemon——M6 前置未齐时自动化会建在脏判定上

## 提交约定

conventional commits，中文主题，scope 用包名（`feat(agent,cli): …` / `fix(durable): …` / `docs(cli): …`）；里程碑推进带「M5 阶段N」式标注，交付记录追加进 [docs/milestones.md](./docs/milestones.md)。
