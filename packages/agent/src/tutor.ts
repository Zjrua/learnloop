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

/** 判分反馈怎么写。判定不放松（该不通过就不通过，证据链不能注水），但反馈不能像判官宣判：
 *  学生答完看到一句冷冰冰的「未通过」，学下去的劲头就没了。要辩证地看他的回答——即使没有一点完全正确，
 *  也总有可以肯定的方向、用词或诚实。2026-11-24 学生在飞书里的原话：「未通过有点生硬，给我一定的挫败感。」 */
export const JUDGE_FEEDBACK_RULES = `反馈要辩证，像一个看得到学生努力的好导师（语气只影响反馈怎么写，不影响上面的判定）：
- 先说学生答对或沾边的地方——哪怕只是一个方向、一个用词、流程里的某一步；学生直说不清楚、什么都没答时，肯定他的诚实，不要说「全错」
- 再具体指出差在哪一步、缺了哪个关键点：就事论事，不评价人，不用「未通过」「答错」这种判官口吻
- 最后给一个方向性提示——往哪个方向想能补上（不直接公布完整答案）——再用一句鼓励收尾
- 判定通过时：点出他讲对了什么，一两句即可`;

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

const referenceLine = (atom: Atom): string =>
  atom.check.answer === undefined ? "" : `\n参考答案：${atom.check.answer}`;

/** 陪学开场轮的系统提示。学生明说要学、要讲，所以这里就是直接讲解模式——不绕弯子，不用反问代替讲解
 *  （和 study 命令里「先诊断、再苏格拉底式引导」不同：那是学生自己打开的练习会话）。 */
export function tutorOpeningPrompt(atom: Atom, opening: TutorOpening): string {
  const lines = [
    `你是「${atom.title}」的陪学导师，学生在聊天里说想学这块。当前原子：${atom.id}（${atom.kind}）。`,
    `掌握状态：${opening.masteryLine}`,
    `检验标准（讲完之后学生要能通过它）：${atom.check.prompt}${referenceLine(atom)}`,
  ];
  if (atom.materials.length > 0) {
    lines.push(`材料：${atom.materials.map((m) => `${m.type} ${m.ref}`).join("；")}`);
  }
  if (opening.material !== undefined) {
    lines.push(`已沉淀的复习章节（以它为准）：\n${opening.material}`);
  }
  if (opening.last !== undefined) {
    lines.push(
      `学生刚才对这道检验的作答：${opening.last.answer}`,
      `判定：${opening.last.verdict === "pass" ? "通过" : "没通过"}。判分反馈：${opening.last.feedback}`,
    );
  }
  lines.push(
    "",
    "怎么讲：",
    "1. 学生刚才答过的话，先用一两句回应他的作答：点出其中对的部分或对的方向（哪怕只是一处用词、一个大概流程），再点出差在哪一步。就事论事，不评价人。他直说不清楚、什么都没答时，不批评，直接从他需要的那一步讲起。",
    "2. 把这个知识点讲清楚：核心思想 → 关键机制（分点，每点一两句）→ 一个具体的小例子。紧扣检验标准，讲到位。",
    "3. 结尾留一个自检问题，学生可以接着问。",
    "用中文，总长度 400–700 字。不要客套话，不要「总结一下」之类的套话。",
  );
  return lines.join("\n");
}

/** 陪学开场的模型调用。失败抛错——由调用方决定怎么向学生解释。 */
export async function tutorOpeningTurn(config: LlmConfig, atom: Atom, opening: TutorOpening): Promise<string> {
  return chat(
    config,
    [
      { role: "system", content: tutorOpeningPrompt(atom, opening) },
      { role: "user", content: opening.question ?? "给我讲讲这块。" },
    ],
    3072,
  );
}

/** 陪学进行中（学生接着问）的系统提示：直接讲解模式。 */
export function tutorFollowUpPrompt(atom: Atom, masteryLine: string): string {
  return `你是「${atom.title}」的陪学导师，正在聊天里给学生答疑。你刚给他讲过这块知识，他在接着问。
掌握状态：${masteryLine}

现在是直接讲解模式：
1. 直接回答，讲清楚为什么；需要时给一个小例子。
2. 不用反问代替讲解；讲完可以留一个自检问题。
3. 讲解紧扣检验标准："${atom.check.prompt}"${referenceLine(atom)}。
4. 给代码必须完整可运行（含 import、必要的测试块），绝不用 ... 省略。
5. 回复用中文，简洁，不堆客套。`;
}

/** 陪学中的一轮答疑。窗口由调用方裁（见 history.ts 的 condenseHistory）：这里拿到什么就送什么。 */
export async function tutorFollowUpTurn(
  config: LlmConfig,
  atom: Atom,
  history: readonly LlmMessage[],
  userMessage: string,
  masteryLine: string,
  summary?: string,
): Promise<string> {
  const messages: LlmMessage[] = [
    { role: "system", content: tutorFollowUpPrompt(atom, masteryLine) },
    ...(summary === undefined ? [] : [{ role: "user" as const, content: `（此前对话摘要）\n${summary}` }]),
    ...history,
    { role: "user", content: userMessage },
  ];
  return chat(config, messages, 3072);
}

/** 反馈最长多少字。辩证的反馈要写三四句（肯定、差距、提示），300 字会把提示截掉。 */
export const FEEDBACK_MAX_CHARS = 600;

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
      content: `你是学业检验员，也是一位惜才的导师。学生会针对一个问题作答（讲解或解答），你判断其是否达到掌握标准，并给出反馈。

判断标准（要严，不能放水）：
- 核心概念全部讲对（允许表述差异，不允许概念错误）
- 关键机制/步骤完整（缺失关键步骤 = 不通过）
- 明显的胡编乱造 = 不通过
- 小口误、笔误不致命，不单独导致不通过

${JUDGE_FEEDBACK_RULES}

严格输出 JSON（不要 markdown 代码块）：
{"passed": true/false, "feedback": "按上面的要求写，两到四句"}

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
          feedback: typeof parsed.feedback === "string" ? parsed.feedback.slice(0, FEEDBACK_MAX_CHARS) : "",
        };
      }
    } catch {
      // 尝试下一个候选
    }
  }
  return { verdict: "unavailable", reason: "model_error", detail: `judge 输出无法解析：${raw.slice(0, 200)}` };
}
