import { describe, expect, it } from "vitest";
import type { LlmConfig, LlmMessage } from "@learnloop/agent";
import { llmAssessor, type ChatFn } from "../src/assessor.ts";

const LLM: LlmConfig = { baseUrl: "http://unused", apiKey: "unused", model: "unused" };

/** 桩 chat：不看配置，直接返回给定的正文。 */
const stubChat = (raw: string): ChatFn => async (_llm: LlmConfig, _messages: readonly LlmMessage[], _maxTokens?: number) => raw;

describe("llmAssessor（意图评估器）", () => {
  it("解析出意图：learn / practice / ignore / chat 原样返回，不带 degraded", async () => {
    expect(await llmAssessor(LLM, stubChat('{"intent": "learn", "reason": "x"}'))("我想弄懂 X")).toEqual({
      intent: "learn",
      reason: "模型评估",
    });
    expect(await llmAssessor(LLM, stubChat('{"intent": "practice", "reason": "x"}'))("考考我吧")).toEqual({
      intent: "practice",
      reason: "模型评估",
    });
    expect(await llmAssessor(LLM, stubChat('{"intent": "ignore", "reason": "x"}'))("……")).toEqual({
      intent: "ignore",
      reason: "模型评估",
    });
    expect(await llmAssessor(LLM, stubChat('{"intent": "chat", "reason": "x"}'))("随便聊聊")).toEqual({
      intent: "chat",
      reason: "模型评估",
    });
  });

  it("模型没给出可解析的判断：降级 chat + degraded unparsed", async () => {
    const a = llmAssessor(LLM, stubChat("我觉得这条是闲聊"));
    expect(await a("随便说点什么")).toEqual({
      intent: "chat",
      reason: "模型没给出可解析的判断，按普通问答处理",
      degraded: "unparsed",
    });
  });

  it("调用异常（比如模型 502）：降级 chat + degraded model_error", async () => {
    const failing: ChatFn = async () => {
      throw new Error("LLM 502");
    };
    const a = llmAssessor(LLM, failing);
    expect(await a("随便说点什么")).toEqual({
      intent: "chat",
      reason: "评估器不可用，按普通问答处理",
      degraded: "model_error",
    });
  });

  it("不注入桩时用真的 chat：连不上也降级 model_error（连 127.0.0.1:1 的口）", async () => {
    const a = llmAssessor({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", model: "m" });
    expect(await a("随便说点什么")).toEqual({
      intent: "chat",
      reason: "评估器不可用，按普通问答处理",
      degraded: "model_error",
    });
  });
});
