# AGENTS.md

在 learnloop 仓内工作的 agent 读这里。项目定位见 [README.md](./README.md)，日常使用节奏见 [docs/usage.md](./docs/usage.md)；本文件只放维护迭代需要的约定，以及环境本身说不出来的 gotcha。

## 命令

```bash
npm install --ignore-scripts
npm run check                          # tsc --noEmit，提交前的类型门
npx vitest run                         # 测试
learnloop <cmd>                        # npm link（packages/cli 里，一次性）后可用
node packages/cli/src/index.ts <cmd>   # 未 link 时的等价形式
```

无构建步骤：Node ≥ 23.6 原生跑 .ts，源码即运行时。atoms 目录默认取 cwd 下的 `./atoms`（不存在则 `~/.learnloop/atoms`），仓内免 `--atoms`。

## 原子库是生成物

四线原子（`ml-*` / `agent-*` / `eval-*` / `arch-*` / `quant-*` 前缀）由 `scripts/gen-atoms.ts` 的 `ROWS` 数据表生成，重跑幂等覆盖同名文件。**改这些原子改 `ROWS` 再重跑脚本**——直接编辑这些 yaml 会在下次生成时被静默覆盖。leetcode 与前置概念原子（`lc*` 及无前缀）是手写的，直接改 yaml。

## gotchas

- code-problem 的 `verify` 相对路径以 atoms 目录的**父目录**为 cwd 解析——`../Interview_prep/...` 依赖该仓与本仓同级 clone。
- `~/.learnloop/learnloop.sqlite` 是真实掌握状态（rewindable 证据链）。调试一律 `--db <临时路径>`，真库保持原样。
- `content/` 是 settle 的 LLM 生成产物；`imports.yaml` 导入幂等（已有证据自动跳过）。两者都可安全重生成。
- `.env.omlx` → `.env` → `.env.local` 按序加载且不覆盖已有 key（本地 oMLX 优先、远端 fallback）；前两个在 `.gitignore` 里。

## 代码地图

| 路径 | 职责 |
|---|---|
| `packages/core` | atom schema + 校验、依赖图（拓扑/环检测/状态推导）——纯函数，无 IO |
| `packages/durable` | pi-durable 封装：Workspace、证据链状态机（`recordEvidence` 带 `at` 支持历史导入） |
| `packages/agent` | loop 动作：study 陪学 / check 检验 / plan 节奏调度 / review 遗忘曲线 / settle 沉淀 |
| `packages/cli` | 参数解析与命令分发；help 文本在 `index.ts` |
| `eval/` | judge 回归体系（accuracy / κ） |
| `scripts/gen-atoms.ts` | 四线原子策展层（见上节） |

## 提交约定

conventional commits，中文主题，scope 用包名（`feat(agent,cli): …` / `fix(durable): …` / `docs(cli): …`）；里程碑推进带「M5 阶段N」式标注，交付记录追加进 [docs/milestones.md](./docs/milestones.md)。
