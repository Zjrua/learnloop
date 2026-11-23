/** 苏格拉底式陪学导师（study 会话）+ feynman/quiz judge。
 *
 * guide：面向一个 KA 的多轮陪学对话。风格约束来自用户 leetcode 方法论：
 *  - 不直接给答案，先诊断/引导（除非用户明说"直接讲"）
 *  - 一次只问一个引导问题
 *  - 代码必须完整（含 import / 测试块），不用 ... 省略
 * judge：对 quiz/feynman 作答评分，输出结构化 JSON。
 */

import type { Atom } from "@learnloop/core";
import { chat, type LlmConfig, type LlmMessage } from "./llm.ts";

export function studySystemPrompt(atom: Atom, masteryLine: string): string {
  return `你是「${atom.title}」的苏格拉底式陪学导师。学生在用非线性学习系统 LearnLoop 学习，当前原子：${atom.id}（${atom.kind}）。
掌握状态：${masteryLine}

教学守则（必须遵守）：
1. 先诊断再教学：第一轮先弄清学生当前理解到哪一步，不要上来就灌输。
2. 苏格拉底式引导：用问题引导学生自己推出结论，一次只问一个引导问题。
3. 学生明确说"直接讲"/"给我代码"/"别问了"时，切换直接讲解模式，之后不再反问。
4. 给代码必须完整可运行（含 import、必要的测试块），绝不用 ... 省略。
5. 讲解紧扣检验标准："${atom.check.prompt}"——教学的终点是学生能通过这个检验。
6. 回复用中文，简洁，不堆客套。`;
}

export async function guideTurn(
  config: LlmConfig,
  atom: Atom,
  history: readonly LlmMessage[],
  userMessage: string,
  masteryLine: string,
  summary?: string,
): Promise<string> {
  // 窗口由调用方裁（见 history.ts 的 condenseHistory）：这里拿到什么就送什么
  const messages: LlmMessage[] = [
    { role: "system", content: studySystemPrompt(atom, masteryLine) },
    ...(summary === undefined ? [] : [{ role: "user" as const, content: `（此前对话摘要）\n${summary}` }]),
    ...history,
    { role: "user", content: userMessage },
  ];
  return chat(config, messages, 3072);
}

export type JudgeResult =
  | { readonly verdict: "pass" | "fail"; readonly feedback: string }
  | { readonly verdict: "unavailable"; readonly reason: "model_error"; readonly detail: string };

/** quiz / feynman 评分。返回三态结果：pass / fail 是判定；unavailable = LLM 调用失败或
 * 输出无法解析（重试一次后仍然）——那是判分器故障，不是学生答错。LLM 错误不向外抛。 */
export async function judge(
  config: LlmConfig,
  question: string,
  reference: string,
  userAnswer: string,
): Promise<JudgeResult> {
  const messages: LlmMessage[] = [
    {
      role: "system",
      content: `你是严格的学业检验员。学生会针对一个问题作答（讲解或解答），你判断其是否达到掌握标准。

判断标准：
- 核心概念全部讲对（允许表述差异，不允许概念错误）
- 关键机制/步骤完整（缺失关键步骤 = 不通过）
- 明显的胡编乱造 = 不通过
- 小口误、笔误不致命，不单独导致不通过

严格输出 JSON（不要 markdown 代码块）：
{"passed": true/false, "feedback": "一句话评价 + 若不通过指出缺了什么"}

参考答案/标准：
${reference}`,
    },
    { role: "user", content: `问题：${question}\n\n学生作答：\n${userAnswer}` },
  ];
  try {
    // reasoning 模型的思考也占 token：截断在思考阶段就永远出不了 JSON
    const parsed = parseJudgeJson(await chat(config, messages, 6000));
    if (parsed.verdict !== "unavailable") return parsed;
    // 思考过长截断 → 重试一次（reasoning 模型二次采样通常更短）
    return parseJudgeJson(await chat(config, messages, 6000));
  } catch (e) {
    // 网络错误 / 非 2xx / 空内容：没有产生判定
    const message = e instanceof Error ? e.message : String(e);
    return { verdict: "unavailable", reason: "model_error", detail: message.slice(0, 300) };
  }
}

/** 从模型输出（可能含 reasoning 草稿、多个 JSON 片段）提取最后一个有效 judge JSON；
 * 一个都没有 = 没有判定（unavailable），而不是 fail。 */
export function parseJudgeJson(raw: string): JudgeResult {
  // 收集所有顶层平衡 JSON 候选，从后往前找第一个含 passed 布尔值的
  const cands: string[] = [];
  let depth = 0;
  let start: number | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start !== undefined) {
        cands.push(raw.slice(start, i + 1));
        start = undefined;
      }
    }
  }
  for (const c of cands.reverse()) {
    try {
      const parsed = JSON.parse(c) as { passed?: unknown; feedback?: unknown };
      if (typeof parsed.passed === "boolean") {
        return {
          verdict: parsed.passed ? "pass" : "fail",
          feedback: typeof parsed.feedback === "string" ? parsed.feedback.slice(0, 300) : "",
        };
      }
    } catch {
      // 尝试下一个候选
    }
  }
  return { verdict: "unavailable", reason: "model_error", detail: `judge 输出无法解析：${raw.slice(0, 200)}` };
}
