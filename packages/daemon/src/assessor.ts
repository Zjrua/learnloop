/** 意图评估器（Assessor）：门禁判不了的消息，交给模型分四类。
 *  这是 Router 里唯一花 token 的地方。模型不可用时退回普通问答——那是最不会帮倒忙的默认。 */

import { chat, type LlmConfig } from "@learnloop/agent";
import type { Assessment, Assessor } from "./router.ts";

export const ASSESSOR_SYSTEM_PROMPT = [
  "You classify a student's chat message to a personal study assistant into one of four intents.",
  "Output ONLY a single-line JSON object with no extra text or code fences:",
  '{"intent": "learn" | "practice" | "chat" | "ignore"}',
  "",
  "## Intent Definitions",
  '- "learn": The student wants a curriculum concept, algorithm, or mathematical step taught or explained—e.g., asking why a formula/mechanism works, saying they are confused about a study topic, or asking to clarify a step from a recent question. (Goal: conceptual comprehension, NOT being quizzed.)',
  '- "practice": The student wants to be quizzed, tested, or given a practice question to check their mastery (e.g., having spare minutes to practice or wanting to test whether they truly understood a topic).',
  '- "chat": Casual conversation, venting or study reflections (e.g., sharing how they explained a topic to a peer), industry news, or general OS/environment/tooling troubleshooting not requesting a concept lesson or quiz.',
  '- "ignore": Short acknowledgements ("收到", "好的", "👌"), standalone laughter/emojis/stickers ("哈哈哈", "[动画表情]"), or group-chat announcements (@全体成员 ...) clearly not addressed to the assistant.',
  "",
  '## Tie-Breaker (when deciding between "learn" and "practice")',
  '- Cues like "讲 / 解释 / 为什么 / 怎么理解 / 没转过弯 / 困惑 / 不懂" -> choose "learn".',
  '- Cues like "考 / 测 / 练练手 / 做题 / 检验一下 / 试试看" -> choose "practice".',
].join("\n");

export function llmAssessor(llm: LlmConfig): Assessor {
  return async (text) => {
    try {
      // 额度是上限不是目标：给思考型模型留够余量，免得正文被思考挤空、白白退回普通问答
      const raw = await chat(
        llm,
        [
          { role: "system", content: ASSESSOR_SYSTEM_PROMPT },
          { role: "user", content: `Student message:\n${text.slice(0, 500)}` },
        ],
        800,
      );
      const m = /"intent"\s*:\s*"(learn|practice|chat|ignore)"/.exec(raw);
      const intent = m?.[1];
      if (intent === "learn" || intent === "practice" || intent === "ignore") return { intent, reason: "模型评估" };
      return { intent: "chat", reason: intent === "chat" ? "模型评估" : "模型没给出可解析的判断，按普通问答处理" };
    } catch {
      return { intent: "chat", reason: "评估器不可用，按普通问答处理" };
    }
  };
}
