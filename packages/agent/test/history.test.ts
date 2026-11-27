import { afterEach, describe, expect, it, vi } from "vitest";
import {
  condenseHistory,
  EMPTY_SUMMARY,
  mergeSummary,
  splitWindow,
  SUMMARY_SYSTEM_PROMPT,
  summarizeOverflow,
} from "../src/history.ts";
import type { LlmConfig, LlmMessage } from "../src/llm.ts";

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

const llm: LlmConfig = { baseUrl: "http://unused", apiKey: "unused", model: "unused" };
const pairs = (n: number): LlmMessage[] =>
  Array.from({ length: n }, (_, i) => [
    { role: "user" as const, content: `q${i + 1}` },
    { role: "assistant" as const, content: `a${i + 1}` },
  ]).flat();

describe("condenseHistory", () => {
  it("未超窗 → 全部保留，不触发摘要", async () => {
    let calls = 0;
    const { recent, state } = await condenseHistory(llm, pairs(5), EMPTY_SUMMARY, async () => {
      calls += 1;
      return "x";
    });
    expect(recent).toHaveLength(10);
    expect(calls).toBe(0);
    expect(state).toBe(EMPTY_SUMMARY);
  });

  it("超窗 → 只把新挤出的对话送进摘要，画像取摘要结果", async () => {
    const seen: string[][] = [];
    const summarize = async (
      _llm: LlmConfig,
      overflow: readonly LlmMessage[],
      oldSummary: string | undefined,
    ) => {
      seen.push([String(oldSummary), ...overflow.map((m) => m.content)]);
      return `画像(${overflow.length})`;
    };
    // 14 条 → 溢出最早的一对
    const first = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, summarize);
    expect(seen[0]).toEqual(["undefined", "q1", "a1"]);
    expect(first.state).toEqual({ summary: "画像(2)", summarizedCount: 2 });
    expect(first.recent.map((m) => m.content)).toEqual(
      ["q2", "a2", "q3", "a3", "q4", "a4", "q5", "a5", "q6", "a6", "q7", "a7"],
    );
    // 16 条 → 溢出 4 条，但只有新挤出的那一对再进摘要（不是整个前缀）
    const second = await condenseHistory(llm, pairs(8), first.state, summarize);
    expect(seen[1]).toEqual(["画像(2)", "q2", "a2"]);
    expect(second.state).toEqual({ summary: "画像(2)", summarizedCount: 4 });
    expect(second.recent).toHaveLength(12);
  });

  it("没有新挤出的对话 → 不重复摘要", async () => {
    let calls = 0;
    const summarize = async () => {
      calls += 1;
      return "画像";
    };
    const first = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, summarize);
    const again = await condenseHistory(llm, pairs(7), first.state, summarize);
    expect(calls).toBe(1);
    expect(again.state).toBe(first.state);
  });

  it("摘要失败 → 退化为溢出原文，窗口不受影响", async () => {
    const { recent, state } = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, async () => {
      throw new Error("LLM 502");
    });
    expect(state.summary).toBe("q1\na1");
    expect(state.summarizedCount).toBe(2);
    expect(recent).toHaveLength(12);
  });
});

describe("summarizeOverflow", () => {
  afterEach(() => vi.restoreAllMocks());

  it("使用英文指令并要求中文输出学生画像", async () => {
    let sent: { role: string; content: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent = (JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages;
      return new Response(JSON.stringify({ choices: [{ message: { content: "画像摘要" } }] }), { status: 200 });
    });
    const out = await summarizeOverflow(
      { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" },
      [{ role: "user", content: "什么是闭包？" }],
      "偏好代码示例",
    );
    expect(out).toBe("画像摘要");
    expect(SUMMARY_SYSTEM_PROMPT).toContain("Chinese");
    expect(sent[0]?.content).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(sent[1]?.content).toContain("Existing profile:\n偏好代码示例");
    expect(sent[1]?.content).toContain("Newly archived turns:\nuser: 什么是闭包？");
  });
});
