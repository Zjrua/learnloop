# 日常使用 — 与 Interview_prep 的结合

怎么装、怎么跑命令见 [README](../README.md) 快速开始与 `learnloop help`；本文讲学习节奏——五线原子库怎么推进、历史进度怎么导入、复习为什么集中出现。

## 每日循环

`status` 看今天该做什么 → `plan` 出今日计划 → `study <slug>` 陪学（卡住用 `/hint` 要提示，对话内 `/check` 检验）→ `review` 到期复检；done 原子随时 `settle` 沉淀成教材，`history <slug>` 回看单个原子的证据链。

- **原子库即学习线**：`atoms/` 覆盖五线——ml（D2L 主路径）/ agent / eval / llm-arch（线 tag 为 arch）/ quant，外加 leetcode（lc 题 + 前置概念）。生成脚本是策展层：`scripts/gen-atoms.ts`（标题/deps/check prompt 逐条审定，幂等重跑）。
- **节奏规则**编码在 `plan` 命令：每天最多 2 线、延续活跃线（同线连续推进）、补线优先级
  ml > agent > eval > arch（ml 铺够之前 arch 只小步跟进）；plan 末尾输出可粘贴进
  `Interview_prep/docs/progress.md` 四线记录表的一行。
- **历史进度**：`imports.yaml`（日期全部可考据）→ `import-done` 写成 done 证据，
  遗忘曲线从真实完成日起算。
- **掌握状态**在 `~/.learnloop/learnloop.sqlite`（rewindable 证据链）；
  done 后 settle 自动把原子沉淀成 `content/` 下的复习章节。
- **`status` 只列要你管的事**：默认是「需要我做什么」（今日计划的线、到期复习、未判定项）加健康概览
  （有异常才展开：连续未通过、learning 停滞）；`status --all` 追加全部原子清单。
- **`/hint` 是中性求助**：只给方向和引导问题，不记任何证据——卡住时先要提示，想好了再 `/check`。

## 预期行为

quant/arch/agent 旧章的到期复习会在 review 里集中出现——历史导入按真实完成日计遗忘曲线，同日收官的章会同日到期，属预期。

检验遇到判分故障（LLM 不可用、输出解析不了、没作答）不会记成 fail：输出「判分故障」及原因，证据链与连续通过计数都不动；`status` / `plan` 的「未判定」会提醒重检。
