/** study 会话的上下文整理：保留最近一个窗口的原文，更早的对话压成「学生画像」。
 *
 * tutor 的历史窗口原本是裸截断（slice(-16)）：16 轮之后，早期的诊断结论和暴露过的
 * 薄弱点就丢了。这里改成渐进摘要——每挤出一对对话，就把它们压进画像；新画像吸收
 * 旧画像，所以画像长度有界，每轮送进模型的也只有一个窗口 + 一份画像。
 * 摘要只在会话局部变量里：对话全量已在 durable conversation 里，不另存一份。 */

import { chat, type LlmConfig, type LlmMessage } from "./llm.ts";

/** 保留原文的条数（user/assistant 成对，取偶数） */
export const STUDY_WINDOW = 12;

/** 学生画像的会话局部状态。 */
export type SummaryState = {
  /** 当前画像；还没挤压过任何对话时为 undefined */
  readonly summary: string | undefined;
  /** 会话内累计的消息序号：第 0..summarizedUpTo 条已压进画像（**绝对偏移**，含已被裁掉的消息）。
   *  相对计数（「history 里前多少条」）在调用方裁剪历史后会失真——overflow 的起点变了，
   *  摘要就不再吸收新内容（见 condenseHistory 的 baseOffset）。 */
  readonly summarizedUpTo: number;
};

export const EMPTY_SUMMARY: SummaryState = { summary: undefined, summarizedUpTo: 0 };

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

/** 把一段溢出对话压进学生画像（既有画像作为上下文一起送，输出的是吸收后的新画像）。 */
export async function summarizeOverflow(
  llm: LlmConfig,
  overflow: readonly LlmMessage[],
  oldSummary: string | undefined,
): Promise<string> {
  const transcript = overflow.map((m) => `${m.role}: ${m.content}`).join("\n");
  return chat(llm, [
    { role: "system", content: SUMMARY_SYSTEM_PROMPT },
    { role: "user", content: `既有画像：\n${oldSummary ?? "（无）"}\n\n新溢出对话：\n${transcript}` },
  ], 800);
}

/** 一轮对话前调用：返回这一轮该带的历史，以及推进后的画像状态。
 * 只摘要「还没压过」的溢出——同一个前缀不会被反复送进摘要模型。
 * baseOffset：history 开头已经被调用方裁掉的总条数（裁了不告的话，绝对偏移就换算不回当前
 * history 的下标）。不裁剪的调用方（study 命令）用默认值 0。 */
export async function condenseHistory(
  llm: LlmConfig,
  history: readonly LlmMessage[],
  state: SummaryState,
  baseOffset = 0,
  summarize: typeof summarizeOverflow = summarizeOverflow,
): Promise<{ recent: LlmMessage[]; state: SummaryState }> {
  const { recent, overflow } = splitWindow(history, STUDY_WINDOW);
  // 绝对偏移换算回当前 history 的下标：裁剪之后 overflow 的起点不再是 0
  const fresh = overflow.slice(Math.max(0, state.summarizedUpTo - baseOffset));
  if (fresh.length === 0) return { recent, state };
  try {
    const summary = await summarize(llm, fresh, state.summary);
    return { recent, state: { summary, summarizedUpTo: baseOffset + overflow.length } };
  } catch {
    // 摘要模型不可用：降级为拼接溢出原文的头部，窗口照常
    const raw = fresh.map((m) => m.content).join("\n").slice(0, 500);
    return { recent, state: { summary: mergeSummary(state.summary, raw), summarizedUpTo: baseOffset + overflow.length } };
  }
}
