# 12-Factor Agents 借鉴改进实现计划

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** 把 [12-factor-agents](https://github.com/humanlayer/12-factor-agents) 中可落地的 4 条改进（factor 13 预取反馈、factor 9 错误中性化、factor 7 求助意图、factor 3 上下文压缩）实现进 learnloop，并给 interview-prep 四线原子补素材引用。

**Architecture:** 全部改动集中在 `packages/agent`（tutor / study / check），不碰 core/durable 的 schema——judge 故障用 CheckOutcome 上的可选标记表达，证据链结构零迁移。上下文压缩做成 study 会话内的渐进摘要（缓存在会话状态里），不新增持久化。

**Tech Stack:** TypeScript（Node ≥ 23.6 type stripping，无构建）、vitest、现有 `chat()` 最小 LLM 封装。

**背景对照（为什么是这 4 条）：**

| Factor | 现状 | 问题 |
|---|---|---|
| 13 预取上下文 | `study.ts:60-63` masteryLine 只有状态行 | 证据链里的 fail note（该补什么）没有进入 tutor prompt |
| 9 错误压缩 | `tutor.ts:71-77` 解析失败 retry 一次后按 `passed:false` 落证据 | 网关抖动会污染连续通过/失败计数（连续 2 次通过→done 的规则对脏证据敏感） |
| 7 联系人类 | study 会话只有 `/check` `/quit` | 卡住时只能硬答（fail）或放弃，没有中性出口 |
| 3 拥有上下文 | `tutor.ts:35` `history.slice(-16)` 裸截断 | 16 轮后早期诊断结论、薄弱点全丢 |

已天然命中、**不做**的：factor 5/12（durable 证据链 rewindable + status/plan 纯推导）、factor 8（五动作确定性编排）、factor 11（cron+飞书触发）、factor 1/2/6/10。

---

### Task 1: study 会话注入最近 fail 反馈（factor 13，价值最高改动最小）

**Objective:** study 启动时把该原子最近 1-2 条未通过证据的 note 注入 tutor 的上下文，针对性补弱。

**Files:**
- Modify: `packages/agent/src/study.ts:58-67`（masteryLine 构造处）
- Test: `packages/agent/test/plan.test.ts`（或新建 `packages/agent/test/mastery-line.test.ts`）

**Step 1: 写失败测试** —— 抽出纯函数 `buildMasteryLine(record: AtomMastery | undefined): string`：

```typescript
import { describe, expect, it } from "vitest";
import { buildMasteryLine } from "../src/study.ts";

describe("buildMasteryLine（factor 13：fail 反馈注入）", () => {
  it("无证据 → 首次学习", () => {
    expect(buildMasteryLine(undefined)).toContain("未开始");
  });

  it("最近有未通过 → 带上 fail note", () => {
    const record = {
      state: "learning" as const,
      evidence: [
        { at: "2026-10-10", check: "feynman", passed: false, note: "缺了 ease factor 的漂移规则" },
        { at: "2026-10-12", check: "feynman", passed: true },
        { at: "2026-10-13", check: "feynman", passed: false, note: "间隔序列第3档之后记不清" },
      ],
    };
    const line = buildMasteryLine(record);
    expect(line).toContain("间隔序列第3档之后记不清");
  });

  it("note 缺失的 fail 不炸、跳过", () => {
    const record = {
      state: "learning" as const,
      evidence: [{ at: "2026-10-10", check: "quiz", passed: false }],
    };
    expect(() => buildMasteryLine(record)).not.toThrow();
  });
});
```

**Step 2:** `npx vitest run` 预期 FAIL（函数不存在）。

**Step 3: 实现** —— `study.ts` 顶部导出纯函数，`studyCommand` 内替换原 60-63 行：

```typescript
/** 组装 mastery 状态行（factor 13：把最近 fail 反馈预取进 tutor 上下文）。 */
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

`AtomMastery` 从 `@learnloop/durable` import type。masteryLine 会随现有参数流进入 `studySystemPrompt`，无需改 tutor.ts。

**Step 4:** `npx vitest run` PASS；`npm run check` 无类型错误。

**Step 5: Commit**
```bash
git add packages/agent/src/study.ts packages/agent/test/mastery-line.test.ts
git commit -m "feat(agent): study 会话注入最近 fail 反馈——12fa factor 13 预取"
```

---

### Task 2: judge 解析失败记为「判分故障」不落证据（factor 9）

**Objective:** LLM/网关故障与「学生答错」分离：judge 不可解析时不写证据、不打断 streak。

**Files:**
- Modify: `packages/agent/src/tutor.ts:41-77`（JudgeResult + judge 返回）
- Modify: `packages/agent/src/check.ts:14-19, 53-64`（CheckOutcome + runJudged）
- Modify: `packages/agent/src/study.ts:126-139`（runCheckFlow 不写证据分支）
- Test: `packages/agent/test/tutor.test.ts`

**Step 1: 写失败测试**（加进现有 describe）：

```typescript
it("judge 输出不可解析 → judgeError 中性结果，不是 fail", () => {
  const r = parseJudgeJson("这学生讲得挺好，通过吧。");
  expect(r.judgeError).toBe(true);   // 而非 passed:false
});
```

以及 check 层测试：judge 抛异常时 `runCheck` 返回 `{ passed: false, judgeError: true }`（给 `judge: async () => { throw new Error("LLM 502"); }`）。

**Step 2:** 预期 FAIL（judgeError 字段不存在，TS 报错）。

**Step 3: 实现** —— 三处小改：

1. `tutor.ts`：
```typescript
export type JudgeResult = { passed: boolean; feedback: string; judgeError?: true };

// parseJudgeJson 的 fail-safe 分支改为：
return { passed: false, feedback: `judge 输出无法解析：${raw.slice(0, 200)}`, judgeError: true };
```
`judge()` 里网络层异常同样 catch 成 `{ passed:false, feedback: e.message, judgeError:true }`（现有 retry 一次的逻辑保留）。

2. `check.ts`：
```typescript
export type CheckOutcome = { readonly passed: boolean; readonly detail: string; readonly judgeError?: true };
// runJudged 末尾：
const { passed, feedback, judgeError } = await ctx.judge(...);
return { passed, detail: feedback.slice(0, 300), ...(judgeError === true ? { judgeError } : {}) };
```

3. `study.ts` runCheckFlow（现 132-139 行区域）：
```typescript
if (outcome.judgeError === true) {
  console.log(`⚠️ 判分故障（未记证据，不影响连续通过计数）\n${outcome.detail}\n`);
  return false;
}
```

**边界确认**：cron 判分走 `scripts/record-check.mts` 直接写证据，不经过这条路径，不受影响；code-problem 的 verify 失败是真实的 fail，保持原样。

**Step 4:** `npx vitest run` 全绿 + `npm run check`。

**Step 5: Commit**
```bash
git commit -m "feat(agent): judge 故障与答错分离——解析失败不落证据（12fa factor 9）"
```

---

### Task 3: study 会话加 /hint 中性求助（factor 7）

**Objective:** 卡住时要提示不算 fail——`/hint` 走一次方向性提示轮次，作为普通对话记录。

**Files:**
- Modify: `packages/agent/src/study.ts:76-92`（命令分发）
- Modify: `packages/agent/src/study.ts:65-67`（命令提示文案）

**Step 1: 写失败测试** —— Input 可注入，测 studyCommand 太重；改为测纯函数 `isHintCommand` 不值得。本任务以手测为主，测试弱化为：无新纯函数则不加测试（YAGNI），验证走 Step 3 的 echo 脚本。

**Step 2:** —（无自动化测试，见 Step 4 手测）

**Step 3: 实现** —— study 循环里 `/check` 分支前加：

```typescript
if (line === "/hint") {
  const reply = await guideTurn(
    llm, atom, history,
    "（学生卡住了，请求一条提示。只给方向性提示或一个引导问题，绝不给答案。）",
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

启动文案同步：`命令: /hint 要提示 · /check 进入检验 · /quit 退出`。

**Step 4: 手测**
```bash
node packages/cli/src/index.ts study ka/dp-fundamentals --db /tmp/ll-hint-test.sqlite
# 输入 /hint → 应得到方向性提示而非答案；/quit 退出；sqlite 里只有 turn 记录、无新证据
```

**Step 5: Commit**
```bash
git commit -m "feat(agent): study 会话 /hint 中性求助命令（12fa factor 7）"
```

---

### Task 4: tutor 上下文渐进摘要替代裸截断（factor 3）

**Objective:** 超过窗口时把旧对话 LLM 摘要成「学生画像」保留，而不是 `slice(-16)` 丢弃。

**Files:**
- Create: `packages/agent/src/history.ts`（窗口切分纯函数 + 摘要合并）
- Modify: `packages/agent/src/tutor.ts:26-39`（guideTurn 接受 summary 前缀）
- Modify: `packages/agent/src/study.ts:74-99`（会话内缓存 summary，超窗时增量合并）
- Test: `packages/agent/test/history.test.ts`（新建）

**设计**：窗口 = 保留最近 12 条消息；被挤出的部分与既有摘要合并。摘要结果缓存为会话局部变量（对话本身已在 durable conversation 里，YAGNI：不做摘要持久化）。LLM 摘要失败 → 降级为「拼接原文前 500 字」。

**Step 1: 写失败测试**（纯函数部分）：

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

  it("超窗 → 保留尾部 12、溢出按对切（user/assistant 不拆散）", () => {
    const h = Array.from({ length: 20 }, (_, i) => ({ role: "user" as const, content: `m${i}` }));
    const { recent, overflow } = splitWindow(h, 12);
    expect(recent).toHaveLength(12);
    expect(recent[0]?.content).toBe("m8");
    expect(overflow).toHaveLength(8);
  });
});

describe("mergeSummary", () => {
  it("无旧摘要 → 新摘要直通", () => {
    expect(mergeSummary(undefined, "画像A")).toBe("画像A");
  });
  it("有旧摘要 → 拼接", () => {
    expect(mergeSummary("画像A", "画像B")).toContain("画像A");
    expect(mergeSummary("画像A", "画像B")).toContain("画像B");
  });
});
```

**Step 2:** 预期 FAIL（模块不存在）。

**Step 3: 实现** —— `history.ts`：

```typescript
import type { LlmMessage } from "./llm.ts";

/** 窗口切分：recent 保留末尾 windowSize 条；溢出部分整对切（不拆 user/assistant 对）。 */
export function splitWindow(history: readonly LlmMessage[], windowSize: number): {
  recent: LlmMessage[];
  overflow: LlmMessage[];
} {
  if (history.length <= windowSize) return { recent: [...history], overflow: [] };
  let cut = history.length - windowSize;
  if (cut % 2 === 1) cut -= 1; // 对齐到偶数（history 总是 user/assistant 成对追加）
  return { recent: history.slice(cut), overflow: history.slice(0, cut) };
}

export function mergeSummary(oldSummary: string | undefined, newPart: string): string {
  return oldSummary === undefined ? newPart : `${oldSummary}\n${newPart}`;
}

/** 摘要 prompt（factor 3：上下文压缩成学生画像）。 */
export const SUMMARY_SYSTEM_PROMPT = `你是学习会话记录员。把较早的师生对话压缩成「学生画像」，供后续教学参考。只保留：学生已展示的理解、暴露的薄弱点、约定的学习偏好。输出不超过 150 字，不要客套。`;
```

`tutor.ts` guideTurn 签名加可选参数：
```typescript
export async function guideTurn(
  config: LlmConfig, atom: Atom, history: readonly LlmMessage[],
  userMessage: string, masteryLine: string, summary?: string,
): Promise<string> {
  const messages: LlmMessage[] = [
    { role: "system", content: studySystemPrompt(atom, masteryLine) },
    ...(summary === undefined ? [] : [{ role: "user" as const, content: `（此前对话摘要）\n${summary}` }]),
    ...history.slice(-16),
    { role: "user", content: userMessage },
  ];
  return chat(config, messages, 3072);
}
```

`study.ts` 会话状态与轮次改造：
```typescript
let summary: string | undefined;
// 每轮 guideTurn 调用前：
const { recent, overflow } = splitWindow(history, 12);
if (overflow.length > 0) {
  const digest = await summarizeOverflow(llm, overflow, summary).catch(() =>
    overflow.map((m) => m.content).join("\n").slice(0, 500));  // LLM 挂了降级
  summary = mergeSummary(summary, digest);
}
const reply = await guideTurn(llm, atom, recent, line, masteryLine, summary);
history.push(...); // history 仍全量追加（durable conversation 与摘要源都以全量为准
```

`summarizeOverflow` 放 `history.ts`：把 overflow 文本 + 旧摘要发给 `chat()`（用 SUMMARY_SYSTEM_PROMPT，maxTokens 800）。

**Step 4:** `npx vitest run` 全绿；手测：
```bash
node packages/cli/src/index.ts study ka/hash-table --db /tmp/ll-compact-test.sqlite
# 连续对话 10+ 轮后观察第 13 轮起导师仍记得第 1-2 轮的薄弱点（或看 --db 无关，摘要仅影响 prompt）
```

**Step 5: Commit**
```bash
git commit -m "feat(agent): tutor 上下文渐进摘要替代裸截断（12fa factor 3）"
```

---

### Task 5: interview-prep 原子补 12fa 素材引用（学习素材，非代码）

**Objective:** agent/eval 线相关原子把 12-factor-agents 对应章节加进 materials，作为复习出题源。

**Files:**
- Modify: `scripts/gen-atoms.ts` ROWS（注意：**改 ROWS 再重跑**，不能直接改 yaml——见 AGENTS.md）

对应关系（加到对应 Row 的 material 后追加第二材料，或 tags 加 `12fa`）：

| 原子 | 引用 |
|---|---|
| agent-00-protocols | factor-01（NL→tool calls）、factor-04（tools=structured outputs） |
| agent-02-react | factor-08（own your control flow）、factor-10（small focused agents） |
| agent-05-planning | factor-03（own your context window）、appendix-13（pre-fetch） |
| agent-08-evaluation | factor-02（own your prompts → 才能测 prompts） |
| eval-05-subjective-judge | factor-02 同上（judge 回归体系的理论背书） |

链接形如 `https://github.com/humanlayer/12-factor-agents/blob/main/content/factor-03-own-your-context-window.md`（CC BY-SA 4.0，可引用）。

**执行机制**（已核实 `gen-atoms.ts:476-482`：Row 只有单 `material` 字段，`materials` 生成时固定单元素）：

1. `Row` type 加可选字段 `extraMaterials?: { type: string; ref: string }[]`（`MaterialRef.type` 是自由字符串，`"url"` 可用，见 `packages/core/src/atom.ts:24-27`）。
2. 生成处改：`materials: [{ type: "notebook", ref: r.material }, ...(r.extraMaterials ?? [])]`。
3. 给上表 5 个原子（全在 ROWS 里，ml/quant 不动）的 Row 加：
   ```typescript
   extraMaterials: [{ type: "url", ref: "https://github.com/humanlayer/12-factor-agents/blob/main/content/factor-04-tools-are-structured-outputs.md" }, ...],
   ```
4. 重跑（幂等覆盖）：
   ```bash
   node scripts/gen-atoms.ts
   git diff atoms/ | head -80   # 确认只动了预期的 materials 行，ml/quant 原子零 diff
   ```

**Commit**
```bash
git add scripts/gen-atoms.ts atoms/
git commit -m "feat(atoms): agent/eval 线补 12-factor-agents 素材引用"
```

---

## 执行顺序与验收

**顺序：Task 1 → 2 → 3 → 4 → 5**（1/2 改动小价值高先做；4 最大，放后；5 独立收尾）。每 task 独立提交，可单独回滚。

**总验收清单：**
- [ ] `npm run check` + `npx vitest run` 全绿
- [ ] `learnloop study ka/<任一learning原子> --db /tmp/x.sqlite`：启动横幅能看到 fail 反馈注入、`/hint` 可用、20 轮对话不丢早期上下文
- [ ] 故意配错 `LEARNLOOP_BASE_URL` 跑 check：输出「判分故障」且 `--db` 里无新证据
- [ ] `git ls-files atoms/ | xargs grep -l 12-factor` 命中 5 个原子
- [ ] 里程碑追加进 docs/milestones.md（建议标 M6）

**真库注意**：所有手测一律 `--db /tmp/...`，`~/.learnloop/learnloop.sqlite` 不碰。
