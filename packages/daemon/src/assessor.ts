/** 意图评估器（Assessor）：门禁判不了的消息，交给模型分四类。
 *  这是 Router 里唯一花 token 的地方。模型不可用时退回普通问答——那是最不会帮倒忙的默认。 */

import { chat, type LlmConfig } from "@learnloop/agent";
import type { Assessment, Assessor } from "./router.ts";
const prompt = (text: string): string => `你是学习助手 LearnLoop 的意图评估器。学生从聊天通道发来一条消息，判断它想要什么。只输出一行 JSON：
{"intent": "learn" | "practice" | "chat" | "ignore", "reason": "一句话"}

- learn：想学、想弄懂一块知识——求讲解、问「为什么 / 怎么理解」、说自己不懂、没答上来想搞明白（重点是想弄懂，不是想被考）
- practice：想做题、被考、自测（重点是想检验自己）
- chat：普通提问、讨论问题、闲聊
- ignore：空话、表情、与学习无关的群消息、明显不是对助手说的

拿不准 learn 和 practice 的时候：出现「讲、解释、为什么、不懂、不明白」之类的词选 learn，出现「考、测、做题、来一题」选 practice。

学生消息：
${text.slice(0, 500)}`;

/** 一次 chat 调用（测试里可注入桩）。 */
export type ChatFn = typeof chat;

export function llmAssessor(llm: LlmConfig, chatFn: ChatFn = chat): Assessor {
  return async (text) => {
    try {
      // 额度是上限不是目标：给思考型模型留够余量，免得正文被思考挤空、白白退回普通问答
      const raw = await chatFn(llm, [{ role: "user", content: prompt(text) }], 800);
      const m = /"intent"\s*:\s*"(learn|practice|chat|ignore)"/.exec(raw);
      const intent = m?.[1];
      if (intent === "learn" || intent === "practice" || intent === "ignore") return { intent, reason: "模型评估" };
      return {
        intent: "chat" as const,
        reason: intent === "chat" ? "模型评估" : "模型没给出可解析的判断，按普通问答处理",
        ...(intent === "chat" ? {} : { degraded: "unparsed" as const }),
      };
    } catch {
      return { intent: "chat" as const, reason: "评估器不可用，按普通问答处理", degraded: "model_error" as const };
    }
  };
}
