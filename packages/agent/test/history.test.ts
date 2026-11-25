import { describe, expect, it } from "vitest";
import {
  condenseHistory,
  EMPTY_SUMMARY,
  mergeSummary,
  splitWindow,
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
    const { recent, state } = await condenseHistory(llm, pairs(5), EMPTY_SUMMARY, 0, async () => {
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
    const first = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, 0, summarize);
    expect(seen[0]).toEqual(["undefined", "q1", "a1"]);
    expect(first.state).toEqual({ summary: "画像(2)", summarizedUpTo: 2 });
    expect(first.recent.map((m) => m.content)).toEqual(
      ["q2", "a2", "q3", "a3", "q4", "a4", "q5", "a5", "q6", "a6", "q7", "a7"],
    );
    // 16 条 → 溢出 4 条，但只有新挤出的那一对再进摘要（不是整个前缀）
    const second = await condenseHistory(llm, pairs(8), first.state, 0, summarize);
    expect(seen[1]).toEqual(["画像(2)", "q2", "a2"]);
    expect(second.state).toEqual({ summary: "画像(2)", summarizedUpTo: 4 });
    expect(second.recent).toHaveLength(12);
  });

  it("没有新挤出的对话 → 不重复摘要", async () => {
    let calls = 0;
    const summarize = async () => {
      calls += 1;
      return "画像";
    };
    const first = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, 0, summarize);
    const again = await condenseHistory(llm, pairs(7), first.state, 0, summarize);
    expect(calls).toBe(1);
    expect(again.state).toBe(first.state);
  });

  it("历史被裁剪后摘要不停止吸收：每对被挤出的对话恰好进一次摘要输入", async () => {
    // 照 daemon.ts tutorTurn 的写法走 28 轮：每轮追加一对、超过 24 条就裁掉最老的
    const seen: string[] = [];
    const summarize = async (_llm: LlmConfig, overflow: readonly LlmMessage[]) => {
      seen.push(...overflow.map((m) => m.content));
      return "画像";
    };
    let history: LlmMessage[] = [];
    let state = EMPTY_SUMMARY;
    let baseOffset = 0;
    const evicted: string[] = [];
    for (let i = 1; i <= 28; i++) {
      const r = await condenseHistory(llm, history, state, baseOffset, summarize);
      state = r.state;
      const turns: LlmMessage[] = [
        ...history,
        { role: "user", content: `q${i}` },
        { role: "assistant", content: `a${i}` },
      ];
      if (turns.length > 24) {
        for (const m of turns.slice(0, turns.length - 24)) evicted.push(m.content);
        baseOffset += turns.length - 24;
        history = turns.slice(-24);
      } else {
        history = turns;
      }
    }
    // 被挤出的每一对都恰好出现在摘要输入里一次：不遗漏（旧实现的相对计数在裁剪后停更）、
    // 不重复（同一个前缀不会被反复送进摘要模型）
    expect(evicted.length).toBeGreaterThan(0);
    for (const x of evicted) {
      expect(seen.includes(x), `被挤出的 ${x} 没进摘要`).toBe(true);
      expect(seen.indexOf(x), `${x} 进了不止一次`).toBe(seen.lastIndexOf(x));
    }
    // 摘要一直在吸收新内容，没有停更
    expect(seen.length).toBeGreaterThanOrEqual(evicted.length);
  });

  it("摘要失败 → 退化为溢出原文，窗口不受影响", async () => {
    const { recent, state } = await condenseHistory(llm, pairs(7), EMPTY_SUMMARY, 0, async () => {
      throw new Error("LLM 502");
    });
    expect(state.summary).toBe("q1\na1");
    expect(state.summarizedUpTo).toBe(2);
    expect(recent).toHaveLength(12);
  });
});
