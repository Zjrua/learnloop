# 12-Factor Agents 借鉴改进实现计划

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** 把 12-factor-agents 的 4 条改进实现进 learnloop（fail 反馈注入 / judge 故障中性化 / /hint 求助 / 上下文摘要），并给 agent、eval 线原子补 12fa 素材引用。

**Architecture:** 改动集中在 `packages/agent`（tutor / study / check）+ 一次 `scripts/gen-atoms.ts` 重跑。core/durable 的 schema 零迁移——judge 故障用 CheckOutcome 上的可选标记表达；上下文摘要缓存在会话局部变量，无新增持久化。

**Tech Stack:** TypeScript（Node ≥ 23.6 type stripping）、vitest、现有 `chat()` 封装。

**通用约定（每个 task 结束时全部成立）：**

- `npm run check` 无输出，`npx vitest run` 全绿
- 手测一律 `--db /tmp/ll-<task>.sqlite`，`~/.learnloop/learnloop.sqlite` 只读
- 提交遵循仓内 AGENTS.md 的 conventional commits 约定
- 12fa = [12-factor-agents](https://github.com/humanlayer/12-factor-agents)，下文直接用缩写

---

### Task 1: study 会话注入最近 fail 反馈（factor 13）

现状：`study.ts` 的 masteryLine 只有状态行，证据链里的 fail note（该补什么）进不了 tutor prompt。

**Files:**
- Modify: `packages/agent/src/study.ts`（masteryLine 构造处，抽出纯函数）
- Create: `packages/agent/test/mastery-line.test.ts`

**Step 1 — 失败测试。** `buildMasteryLine(record: AtomMastery | undefined): string`，三条用例：

```typescript
import { describe, expect, it } from "vitest";
import { buildMasteryLine } from "../src/study.ts";

describe("buildMasteryLine（fail 反馈注入）", () => {
  it("无证据 → 含「未开始」", () => {
    expect(buildMasteryLine(undefined)).toContain("未开始");
  });

  it("有带 note 的 fail → note 出现在状态行里", () => {
    const record = {
      state: "learning" as const,
      evidence: [
        { at: "2026-10-10", check: "feynman", passed: false, note: "缺了 ease factor 的漂移规则" },
        { at: "2026-10-12", check: "feynman", passed: true },
        { at: "2026-10-13", check: "feynman", passed: false, note: "间隔序列第3档之后记不清" },
      ],
    };
    expect(buildMasteryLine(record)).toContain("间隔序列第3档之后记不清");
  });

  it("note 缺失的 fail → 正常返回，不含空反馈段", () => {
    const record = { state: "learning" as const, evidence: [{ at: "2026-10-10", check: "quiz", passed: false }] };
    expect(buildMasteryLine(record)).not.toContain("弱项");
  });
});
```

**完成判据：** `npx vitest run` 三条 FAIL（函数未导出）。

**Step 2 — 实现。** `study.ts` 导出：

```typescript
import type { AtomMastery } from "@learnloop/durable";

/** mastery 状态行：fail 反馈是「该补什么」的最佳信号，随 prompt 进 tutor。 */
export function buildMasteryLine(record: AtomMastery | undefined): string {
  if (record === undefined) return "未开始（首次学习）";
  const last = record.evidence.at(-1)?.passed === true ? "通过" : "未通过";
  let line = `${record.state}，已有 ${record.evidence.length} 条证据，最近: ${last}`;
  const failNotes = record.evidence
    .filter((e) => !e.passed && e.note !== undefined && e.note !== "")
    .slice(-2)
    .map((e) => e.note);
  if (failNotes.length > 0) {
    line += `\n此前未通过的反馈（教学时优先补这些弱项）：\n${failNotes.map((n) => `- ${n}`).join("\n")}`;
  }
  return line;
}
```

`studyCommand` 原地替换为调用它。masteryLine 已随现有参数流进入 `studySystemPrompt`，tutor.ts 零改动。

**完成判据：** vitest 全绿；`npm run check` 无输出；`grep -n "弱项" packages/agent/src/study.ts` 命中。

**Step 3 — Commit**
```bash
git add packages/agent/src/study.ts packages/agent/test/mastery-line.test.ts
git commit -m "feat(agent): study 会话注入最近 fail 反馈（12fa factor 13）"
```

---

### Task 2: judge 故障与答错分离（factor 9）

现状：`tutor.ts` judge 解析失败 retry 一次后按 `passed:false` 落证据；网关抖动会污染「连续 2 次通过 → done」的计数。

**Files:**
- Modify: `packages/agent/src/tutor.ts`（JudgeResult、parseJudgeJson、judge）
- Modify: `packages/agent/src/check.ts`（CheckOutcome、runJudged）
- Modify: `packages/agent/src/study.ts`（runCheckFlow 写证据分支）
- Test: `packages/agent/test/tutor.test.ts`

**Step 1 — 失败测试。** 两条新用例：

```typescript
it("judge 输出不可解析 → judgeError 标记", () => {
  const r = parseJudgeJson("这学生讲得挺好，通过吧。");
  expect(r.judgeError).toBe(true);
});

it("judge 抛异常 → runCheck 返回 judgeError 而非 fail", async () => {
  const atom = parseAtom({
    id: "ka/t-judge-err", title: "t", kind: "concept",
    check: { type: "quiz", prompt: "p" },
  });
  const r = await runCheck(atom, {
    cwd: "/tmp",
    answer: "随便答",
    judge: async () => { throw new Error("LLM 502"); },
  });
  expect(r.judgeError).toBe(true);
});
```

**完成判据：** 两条 FAIL（judgeError 字段不存在，tsc 先报错即算）。

**Step 2 — 实现。** 三处：

1. `tutor.ts`：`JudgeResult` 加 `judgeError?: true`；`parseJudgeJson` fail-safe 分支带 `judgeError: true`；`judge()` 把网络异常 catch 成 `{ passed:false, feedback: e.message, judgeError:true }`（现有 retry 一次逻辑保留）。
2. `check.ts`：`CheckOutcome` 加 `readonly judgeError?: true`；`runJudged` 透传该字段。
3. `study.ts` `runCheckFlow`：写证据前拦截——

```typescript
if (outcome.judgeError === true) {
  console.log(`⚠️ 判分故障（未记证据，不影响连续通过计数）\n${outcome.detail}\n`);
  return false;
}
```

cron 判分走 `scripts/record-check.mts` 直写证据，与本路径无交集；code-problem 的 verify 失败是真实 fail，两者保持原样。

**完成判据：** vitest 全绿；故意 `LEARNLOOP_BASE_URL=http://127.0.0.1:9/v1` 跑 `study ka/hash-table --db /tmp/ll-t2.sqlite` 走 /check，输出含「判分故障」，且 `--db` 库中该原子证据条数与跑前一致。

**Step 3 — Commit**
```bash
git commit -m "feat(agent): judge 故障与答错分离——解析失败不落证据（12fa factor 9）"
```

---

### Task 3: study 会话 /hint 求助命令（factor 7）

现状：study 只有 `/check` `/quit`，卡住时硬答会落 fail 证据。加 `/hint`：方向性提示轮，按普通对话记录。

**Files:**
- Modify: `packages/agent/src/study.ts`（命令分发 + 启动文案）

**实现。** study 循环里 `/check` 分支前加：

```typescript
if (line === "/hint") {
  const reply = await guideTurn(
    llm, atom, history,
    "（学生卡住了，请求一条提示。只给方向性提示或一个引导问题。）",
    masteryLine,
  );
  history.push({ role: "user", content: "/hint" }, { role: "assistant", content: reply });
  await workspace.appendEntry(conversationId, "turn", [
    { role: "user", content: "/hint" },
    { role: "assistant", content: reply },
  ]);
  console.log(`\n导师> ${reply}\n`);
  continue;
}
```

启动文案改为 `命令: /hint 要提示 · /check 进入检验 · /quit 退出`。

纯分支逻辑走手测（YAGNI：无新纯函数即无新单测）。

**完成判据：** `study ka/dp-fundamentals --db /tmp/ll-t3.sqlite` 输入 `/hint` 得到方向性提示（给引导问题、给思路均可，出现完整答案即失败）；`/hint` 后接 `/check` 正常走检验；该库 evidence 表无因 /hint 新增的行。

**Commit**
```bash
git commit -m "feat(agent): study 会话 /hint 中性求助命令（12fa factor 7）"
```

---

### Task 4: tutor 上下文渐进摘要（factor 3）

现状：`tutor.ts` `history.slice(-16)` 裸截断，16 轮后早期诊断、薄弱点丢失。改为：保留最近 12 条，被挤出的部分 LLM 摘要成「学生画像」（会话局部变量，YAGNI：摘要本身不持久化——对话全量已在 durable conversation 里）。LLM 摘要失败 → 降级为溢出原文前 500 字。

**Files:**
- Create: `packages/agent/src/history.ts`
- Create: `packages/agent/test/history.test.ts`
- Modify: `packages/agent/src/tutor.ts`（guideTurn 加可选 summary 前缀）
- Modify: `packages/agent/src/study.ts`（会话内缓存 summary）

**Step 1 — 失败测试**（纯函数部分）：

```typescript
import { describe, expect, it } from "vitest";
import { splitWindow, mergeSummary } from "../src/history.ts";

describe("splitWindow", () => {
  it("未超窗 → 全保留、无溢出", () => {
    const h = Array.from({ length: 8 }, (_, i) => ({ role: "user" as const, content: `m${i}` }));
    const { recent, overflow } = splitWindow(h, 12);
    expect(recent).toHaveLength(8);
    expect(overflow).toHaveLength(0);
  });

  it("超窗 → 尾部 12 条 + 溢出按对切", () => {
    const h = Array.from({ length: 20 }, (_, i) => ({ role: "user" as const, content: `m${i}` }));
    const { recent, overflow } = splitWindow(h, 12);
    expect(recent[0]?.content).toBe("m8");
    expect(overflow).toHaveLength(8);
  });
});

describe("mergeSummary", () => {
  it("无旧摘要直通；有则拼接", () => {
    expect(mergeSummary(undefined, "A")).toBe("A");
    expect(mergeSummary("A", "B")).toContain("A");
    expect(mergeSummary("A", "B")).toContain("B");
  });
});
```

**完成判据：** 模块不存在，vitest FAIL。

**Step 2 — 实现 `history.ts`：**

```typescript
import type { LlmMessage, LlmConfig } from "./llm.ts";
import { chat } from "./llm.ts";

/** 窗口切分：recent 保留末尾 windowSize 条；溢出整对切（history 总是 user/assistant 成对追加）。 */
export function splitWindow(history: readonly LlmMessage[], windowSize: number): {
  recent: LlmMessage[];
  overflow: LlmMessage[];
} {
  if (history.length <= windowSize) return { recent: [...history], overflow: [] };
  let cut = history.length - windowSize;
  if (cut % 2 === 1) cut -= 1;
  return { recent: history.slice(cut), overflow: history.slice(0, cut) };
}

export function mergeSummary(oldSummary: string | undefined, newPart: string): string {
  return oldSummary === undefined ? newPart : `${oldSummary}\n${newPart}`;
}

export const SUMMARY_SYSTEM_PROMPT =
  "你是学习会话记录员。把较早的师生对话压缩成「学生画像」：已展示的理解、暴露的薄弱点、约定的学习偏好。150 字内，不客套。";

export async function summarizeOverflow(
  llm: LlmConfig, overflow: readonly LlmMessage[], oldSummary: string | undefined,
): Promise<string> {
  const transcript = overflow.map((m) => `${m.role}: ${m.content}`).join("\n");
  return chat(llm, [
    { role: "system", content: SUMMARY_SYSTEM_PROMPT },
    { role: "user", content: `既有画像：\n${oldSummary ?? "（无）"}\n\n新溢出对话：\n${transcript}` },
  ], 800);
}
```

`tutor.ts` guideTurn 加可选参数 `summary?: string`，messages 里 system 后插入 `{ role: "user", content: \`（此前对话摘要）\n${summary}\` }`，其余照旧。

`study.ts`：会话顶部 `let summary: string | undefined;`；每轮 guideTurn 前——

```typescript
const { recent, overflow } = splitWindow(history, 12);
if (overflow.length > 0) {
  const digest = await summarizeOverflow(llm, overflow, summary)
    .catch(() => overflow.map((m) => m.content).join("\n").slice(0, 500));
  summary = mergeSummary(summary, digest);
}
const reply = await guideTurn(llm, atom, recent, line, masteryLine, summary);
```

history 仍全量追加（摘要源与 durable 记录都以全量为准）。

**完成判据：** vitest 全绿 + `npm run check`；手测 `study ka/hash-table --db /tmp/ll-t4.sqlite` 对话 14+ 轮后，第 15 轮提及第 1-2 轮说过的薄弱点，导师能接住（答非所问即失败）。

**Commit**
```bash
git commit -m "feat(agent): tutor 上下文渐进摘要替代裸截断（12fa factor 3）"
```

---

### Task 5: agent/eval 线原子补 12fa 素材引用（学习素材）

原子库是生成物（AGENTS.md 已载约定）：**改 `scripts/gen-atoms.ts` 的 ROWS 再重跑，直接编辑 yaml 会被静默覆盖。**

已核实：`Row` 只有单 `material` 字段，`materials` 生成时固定单元素（gen-atoms.ts:476-482）；`MaterialRef.type` 是自由字符串，`"url"` 可用（core/src/atom.ts:24-27）。

**改动：**

1. `Row` 加 `extraMaterials?: { type: string; ref: string }[]`；生成处 `materials: [{ type: "notebook", ref: r.material }, ...(r.extraMaterials ?? [])]`。
2. 五个原子的 Row 各加 url 引用（`https://github.com/humanlayer/12-factor-agents/blob/main/content/<file>.md`）：

| 原子 | 引用章节 |
|---|---|
| agent-00-protocols | factor-01、factor-04 |
| agent-02-react | factor-08、factor-10 |
| agent-05-planning | factor-03、appendix-13-pre-fetch |
| agent-08-evaluation | factor-02 |
| eval-05-subjective-judge | factor-02 |

**完成判据：** `node scripts/gen-atoms.ts` 后 `git diff --stat atoms/` 恰好 5 个文件、各 +1 行材料；ml/quant 原子零 diff；`learnloop status --atoms atoms` 正常加载。

**Commit**
```bash
git add scripts/gen-atoms.ts atoms/
git commit -m "feat(atoms): agent/eval 线补 12-factor-agents 素材引用"
```

---

## 收尾

顺序 Task 1→5，每 task 独立提交可回滚。全部完成后：

- 总验收：`npm run check` + `npx vitest run` 全绿；`grep -rl "12-factor" atoms/ | wc -l` = 5
- 里程碑追加进 `docs/milestones.md`（建议标 M6）
