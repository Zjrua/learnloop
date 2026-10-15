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
| `@learnloop/durable` | pi-durable 封装：Workspace、rewindable mastery doc、证据链状态机 |
| `@learnloop/agent` | loop 五动作实现（M2） |
| `@learnloop/cli` | 命令行入口 |

## 快速开始

```bash
npm install --ignore-scripts
npm run check     # 类型检查
npx vitest run    # 测试（33 个）
node --experimental-strip-types packages/cli/src/index.ts status --atoms ./atoms
node --experimental-strip-types packages/cli/src/index.ts next --atoms ./atoms
node --experimental-strip-types packages/cli/src/index.ts study <slug>   # 陪学 → /check
node --experimental-strip-types packages/cli/src/index.ts review         # 到期复习
node --experimental-strip-types packages/cli/src/index.ts settle         # done 原子沉淀教材
```

LLM 配置（study/check/settle 需要）：`.env.omlx`（优先）→ `.env` → `.env.local`，
键为 `LEARNLOOP_BASE_URL` / `LEARNLOOP_API_KEY` / `LEARNLOOP_MODEL`。
code-problem 的 verify 相对路径以 atoms 目录所在仓的根解析（`../Interview_prep/...` 指向兄弟仓）。

## 原子格式（atoms/*.yaml）

```yaml
id: ka/lc0053
title: 最大子数组和（Kadane DP）
kind: algorithm          # concept | algorithm | derivation | project-skill
deps: [ka/dp-fundamentals]
check:
  type: code-problem     # quiz | feynman | code-problem | derivation
  prompt: O(n) 时间求最大子数组和
  verify: python3 ~/.../0053_maximum-subarray.py
```

掌握规则（M1）：**连续 2 次同类型 check 通过 → done**。证据链全量存 durable（rewindable，可回读任意时点）。

## 状态推导

- `done` / `learning`：来自 durable 证据
- `ready`：所有前置 done 且自身无证据
- `locked`：存在未 done 前置

## 里程碑

- **M1 ✅** core + durable + CLI 只读命令（status/next）+ 17 个真实原子（10 algorithm + 7 concept，挂接 interview-prep 真实题解代码）
- **M2 ✅** study/check 对话命令 + code-problem/quiz 检验闭环
- **M3 ✅** 遗忘曲线调度 + feynman judge + 产出沉淀
- **M4 ✅** eval 回归体系（judge accuracy 0.90 / κ 0.78）+ derivation check 类型；可选 Web 壳未做
- **M5** 真实接入四线学习内容（Interview_prep notebook 级原子 + 历史导入 + 节奏感知调度）

## 技术底座

- [pi](https://github.com/franekp/pi) `@earendil-works/pi-durable@1.2.0`：durable conversation/task/document runtime（SQLite 后端，原子 commit，conversation fork，rewindable as-of 读）
