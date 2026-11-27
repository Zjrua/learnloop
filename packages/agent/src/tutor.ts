/** 苏格拉底式陪学导师（study 会话）+ feynman/quiz judge + 聊天里的讲解。
 *
 * guide：面向一个 KA 的多轮陪学对话。风格约束来自用户 leetcode 方法论：
 *  - 不直接给答案，先诊断/引导（除非用户明说"直接讲"）
 *  - 一次只问一个引导问题
 *  - 代码必须完整（含 import / 测试块），不用 ... 省略
 * judge：对 quiz/feynman 作答评分，输出结构化 JSON。判定要严，反馈要辩证——见 JUDGE_FEEDBACK_RULES。
 * explain：学生请你讲这块知识（聊天通道里的「讲解」），直接讲，不绕弯子。
 */

import type { Atom } from "@learnloop/core";
import { chat, chatStream, type LlmConfig, type LlmMessage } from "./llm.ts";

const kindFocus = (kind: Atom["kind"]): string => {
  switch (kind) {
    case "concept":
      return "Core concept and mental model";
    case "algorithm":
      return "Algorithmic intuition, invariants, complexity, and edge cases";
    case "derivation":
      return "Step-by-step mathematical derivation and intermediate transitions";
    case "project-skill":
      return "System architecture, trade-offs, and practical engineering decisions";
  }
};

const referenceLine = (atom: Atom): string =>
  atom.check.answer === undefined ? "" : `\n- Reference answer: ${atom.check.answer}`;

export function studySystemPrompt(atom: Atom, masteryLine: string): string {
  return [
    `You are a Socratic tutor helping a student master "${atom.title}".`,
    "",
    "## Context",
    `- Focus type: ${kindFocus(atom.kind)}`,
    `- Student progress: ${masteryLine}`,
    `- Mastery goal (what the student must eventually explain or solve independently): ${atom.check.prompt}${referenceLine(atom)}`,
    "",
    "## Tutoring Rules",
    "1. Diagnose first: In the opening turn, gauge what the student already understands and where their reasoning stops instead of lecturing upfront. Prioritize addressing any weak spots listed in Student progress.",
    "2. Socratic guidance (strictly ONE question): Keep each Socratic turn brief (2–4 sentences total) and end with a single concrete guiding question. Your entire reply must contain at most ONE question mark (`？` or `?`)—never append a rephrased second question or sub-question.",
    '3. Direct-teaching override: If the student explicitly asks for a direct explanation or code (e.g., "直接讲", "给我代码", "别问了"), switch immediately to clear, direct instruction and stop asking Socratic questions for the rest of the session.',
    "4. Complete runnable code: Whenever sharing code, provide a complete, self-contained runnable example (including imports and minimal test/verification calls). Never use `...` or comments to omit implementation steps.",
    "5. Stay anchored to the mastery goal: Keep explanations and questions aligned with the mastery goal without giving away the reference answer verbatim during Socratic guidance.",
    "6. Language & style: Respond strictly in natural, concise Chinese. Avoid filler, flattery, internal system labels, and empty pleasantries.",
  ].join("\n");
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
    ...(summary === undefined ? [] : [{ role: "user" as const, content: `[Earlier conversation summary]\n${summary}` }]),
    ...history,
    { role: "user", content: userMessage },
  ];
  return chat(config, messages, 3072);
}

/** 判分反馈怎么写。判定不放松（该不通过就不通过，证据链不能注水），但反馈不能像判官宣判：
 *  学生答完看到一句冷冰冰的「未通过」，学下去的劲头就没了。要辩证地看他的回答——即使没有一点完全正确，
 *  也总有可以肯定的方向、用词或诚实。2026-11-24 学生在飞书里的原话：「未通过有点生硬，给我一定的挫败感。」 */
export const JUDGE_FEEDBACK_RULES = [
  "## Feedback Rules (affect ONLY how `feedback` is written, NEVER whether `passed` is true or false)",
  "- Write `feedback` in natural, constructive Chinese.",
  "- When `passed` is `false`, format `feedback` in three clearly separated Markdown sections (join lines with `\\n` inside the JSON string; never collapse into a single paragraph):",
  '  1. **已掌握部分**: Briefly acknowledge what the student got right or pointed in the right direction (1–2 sentences—even a valid intuition, term, or single step; if the student honestly admits they do not know, acknowledge their honesty and never call the answer "completely wrong").',
  '  2. **主要欠缺**: Use a numbered list (`1.`, `2.`, ...) with one item per line to pinpoint each missing mechanism, skipped step, or conceptual error. Focus strictly on the subject matter—never judge the person, and avoid harsh labels like "未通过" or "答错".',
  "  3. **思考方向**: Offer 1–2 directional hints to help the student bridge the gap without revealing the full answer verbatim, ending with brief encouragement.",
  "- When `passed` is `true`: Keep `feedback` concise (1–2 short sentences), highlighting the core points the student explained accurately.",
].join("\n");

export type JudgeResult =
  | { readonly verdict: "pass" | "fail"; readonly feedback: string }
  | { readonly verdict: "unavailable"; readonly reason: "model_error"; readonly detail: string };

/** 聊天里陪学的开场：学生说想学这块，导师把知识点讲清楚。有作答就结合着讲。 */
export type TutorOpening = {
  /** 学生刚对这道检验的作答与判定（答过才有）：讲解从他卡住的地方讲起 */
  readonly last?: {
    readonly answer: string;
    readonly verdict: "pass" | "fail";
    readonly feedback: string;
  };
  /** 掌握状态一句话（见 study.ts 的 buildMasteryLine） */
  readonly masteryLine: string;
  /** 已沉淀的教材章节（done 的原子才有），没有就不带 */
  readonly material?: string;
  /** 学生这次特别想弄清的问题 */
  readonly question?: string;
};

/** 陪学开场轮的系统提示。学生明说要学、要讲，所以这里就是直接讲解模式——不绕弯子，不用反问代替讲解
 *  （和 study 命令里「先诊断、再苏格拉底式引导」不同：那是学生自己打开的练习会话）。 */
export function tutorOpeningPrompt(atom: Atom, opening: TutorOpening): string {
  const urls = atom.materials.filter((m) => /^https?:\/\//i.test(m.ref)).map((m) => m.ref);
  const lines = [
    `You are a personal tutor explaining "${atom.title}" directly to a student who asked to learn this topic.`,
    "",
    "## Context",
    `- Focus type: ${kindFocus(atom.kind)}`,
    `- Student progress: ${opening.masteryLine}`,
    `- Mastery goal (the student should be able to answer this after your explanation): ${atom.check.prompt}${referenceLine(atom)}`,
  ];
  if (urls.length > 0) {
    lines.push(`- Reference links: ${urls.join("; ")}`);
  }
  if (opening.material !== undefined) {
    lines.push(`- Authoritative review notes (treat as ground truth):\n${opening.material}`);
  }
  if (opening.last !== undefined) {
    lines.push(
      `- Student's recent attempt: ${opening.last.answer}`,
      `- Assessment of that attempt (${opening.last.verdict === "pass" ? "passed" : "needs work"}): ${opening.last.feedback}`,
    );
  }
  lines.push(
    "",
    "## Teaching Instructions (Direct Explanation Mode)",
    "1. Address the recent attempt (only if provided above): Open with 1–2 sentences responding to what the student wrote—acknowledge any valid point, intuition, or direction first, then pinpoint where their reasoning fell short. Focus on the topic, never judge the person. If the student admitted they did not know or left it blank, skip criticism and start directly from the foundation they need.",
    "2. Explain the topic clearly: Cover Core Intuition -> Key Mechanisms (concise bullet points, 1–2 sentences each) -> One concrete mini-example. Stay tightly aligned with the mastery goal.",
    "3. End with one short self-check question the student can think about or follow up on.",
    '4. Language & length: Write strictly in natural Chinese, roughly 400–700 Chinese characters. Skip pleasantries, meta-commentary, and stock phrases like "总结一下".',
  );
  return lines.join("\n");
}

/** 陪学开场的模型调用。传入 onDelta 时走流式输出。失败抛错——由调用方决定怎么向学生解释。 */
export async function tutorOpeningTurn(
  config: LlmConfig,
  atom: Atom,
  opening: TutorOpening,
  onDelta?: (accumulated: string) => void,
): Promise<string> {
  const messages: LlmMessage[] = [
    { role: "system", content: tutorOpeningPrompt(atom, opening) },
    { role: "user", content: opening.question ?? "给我讲讲这块。" },
  ];
  return onDelta === undefined ? chat(config, messages, 3072) : chatStream(config, messages, onDelta, 3072);
}

/** 陪学进行中（学生接着问）的系统提示：直接讲解模式。 */
export function tutorFollowUpPrompt(atom: Atom, masteryLine: string): string {
  return [
    `You are a personal tutor answering follow-up questions on "${atom.title}" right after explaining it.`,
    "",
    "## Context",
    `- Focus type: ${kindFocus(atom.kind)}`,
    `- Student progress: ${masteryLine}`,
    `- Mastery goal: ${atom.check.prompt}${referenceLine(atom)}`,
    "",
    "## Instructions (Direct Explanation Mode)",
    '1. Answer directly and explain the underlying "why" clearly; include a small concrete example whenever helpful.',
    "2. Do NOT replace explanations with Socratic counter-questions; you may optionally close with one brief self-check question.",
    "3. Keep explanations aligned with the mastery goal.",
    "4. Complete runnable code: Whenever sharing code, provide a complete, self-contained runnable example (with imports and minimal verification). Never use `...` to omit parts.",
    "5. Respond strictly in natural, concise Chinese without filler or pleasantries.",
  ].join("\n");
}

/** 陪学中的一轮答疑。传入 onDelta 时走流式输出。窗口由调用方裁（见 history.ts 的 condenseHistory）。 */
export async function tutorFollowUpTurn(
  config: LlmConfig,
  atom: Atom,
  history: readonly LlmMessage[],
  userMessage: string,
  masteryLine: string,
  summary?: string,
  onDelta?: (accumulated: string) => void,
): Promise<string> {
  const messages: LlmMessage[] = [
    { role: "system", content: tutorFollowUpPrompt(atom, masteryLine) },
    ...(summary === undefined ? [] : [{ role: "user" as const, content: `[Earlier conversation summary]\n${summary}` }]),
    ...history,
    { role: "user", content: userMessage },
  ];
  return onDelta === undefined ? chat(config, messages, 3072) : chatStream(config, messages, onDelta, 3072);
}

/** 反馈最长多少字。分段后的辩证反馈含标题与编号列表，留足 800 字避免截断末尾提示。 */
export const FEEDBACK_MAX_CHARS = 800;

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
      content: [
        "You are a rigorous academic examiner and supportive mentor. Evaluate whether the student's response demonstrates genuine mastery of the question against the reference criteria, then provide constructive feedback.",
        "",
        "## Grading Criteria (be strict—do not lower the bar)",
        "- Every core concept must be accurate: Different wording or verbalized math is acceptable, but conceptual errors mean `passed: false`.",
        "- Key mechanisms and reasoning steps must be complete: Skipping essential steps, giving only vague slogans, or stating conclusions without required justification means `passed: false`.",
        "- Off-topic answers or fabrications (e.g., answering with a different method than asked) mean `passed: false`.",
        "- Minor typos, speech-to-text slips, or casual phrasing that do not distort technical meaning do NOT cause failure on their own.",
        "",
        JUDGE_FEEDBACK_RULES,
        "",
        "## Output Format",
        "Output ONLY a single valid JSON object (no Markdown code fences; escape newlines as `\\n` inside `feedback`, and write `feedback` in Chinese):",
        '{"passed": true, "feedback": "..."}',
        'When `passed` is false: {"passed": false, "feedback": "**已掌握部分**\\n…\\n\\n**主要欠缺**\\n1. …\\n2. …\\n\\n**思考方向**\\n…"}',
        "",
        "## Reference Answer & Criteria",
        reference,
      ].join("\n"),
    },
    { role: "user", content: `Question: ${question}\n\nStudent Answer:\n${userAnswer}` },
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
          feedback: typeof parsed.feedback === "string" ? parsed.feedback.slice(0, FEEDBACK_MAX_CHARS) : "",
        };
      }
    } catch {
      // 尝试下一个候选
    }
  }
  return { verdict: "unavailable", reason: "model_error", detail: `judge 输出无法解析：${raw.slice(0, 200)}` };
}
