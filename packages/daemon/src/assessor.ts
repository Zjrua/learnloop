/** 意图评估器（Assessor）：门禁判不了的消息，交给模型分三类。
 *  这是 Router 里唯一花 token 的地方。模型不可用时退回普通问答——那是最不会帮倒忙的默认。 */

import { chat, type LlmConfig } from "@learnloop/agent";
import type { Assessment, Assessor } from "./router.ts";

const prompt = (text: string): string => `你是学习助手 LearnLoop 的意图评估器。学生从聊天通道发来一条消息，判断它想要什么。只输出一行 JSON：
{"intent": "learn" | "chat" | "ignore", "reason": "一句话"}

- learn：想学某个知识点、想做题或复习（但没有用显式命令）
- chat：普通提问、讨论问题、闲聊
- ignore：空话、表情、与学习无关的群消息、明显不是对助手说的

学生消息：
${text.slice(0, 500)}`;

export function llmAssessor(llm: LlmConfig): Assessor {
  return async (text) => {
    try {
      // 额度是上限不是目标：给思考型模型留够余量，免得正文被思考挤空、白白退回普通问答
      const raw = await chat(llm, [{ role: "user", content: prompt(text) }], 800);
      const m = /"intent"\s*:\s*"(learn|chat|ignore)"/.exec(raw);
      if (m?.[1] === "learn" || m?.[1] === "ignore") return { intent: m[1], reason: "模型评估" };
      return { intent: "chat", reason: m?.[1] === "chat" ? "模型评估" : "模型没给出可解析的判断，按普通问答处理" };
    } catch {
      return { intent: "chat", reason: "评估器不可用，按普通问答处理" };
    }
  };
}
