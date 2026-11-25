import { describe, expect, it } from "vitest";
import { buildGraph, deriveStates, parseAtom, type Atom } from "@learnloop/core";
import type { AtomMastery, MasteryValue, UnjudgedValue } from "@learnloop/durable";
import { healthOf, historyLines, needsMe, unjudgedItems, unjudgedLine, deadLetterLine } from "../src/view.ts";

const TODAY = "2026-11-23";
const now = new Date(TODAY);

const atom = (slug: string, tags: string[], deps: string[] = []): Atom =>
  parseAtom({
    id: `ka/${slug}`,
    title: slug.toUpperCase(),
    kind: "concept",
    tags,
    deps,
    check: { type: "feynman", prompt: "p" },
  });

const graph = buildGraph([
  atom("ml-a", ["ml"]),
  atom("agent-a", ["agent"], ["ka/ml-a"]),
  atom("arch-a", ["arch"], ["ka/ml-a"]),
  atom("lc-a", ["lc"]),
]);

const mastery: MasteryValue = {
  "ka/ml-a": {
    state: "done",
    evidence: [{ at: "2026-11-22", check: "feynman", passed: true, note: "ok" }],
    lastPassedAt: "2026-11-22",
  },
  "ka/agent-a": {
    state: "learning",
    evidence: [
      { at: "2026-11-20", check: "feynman", passed: false, note: "缺 A" },
      { at: "2026-11-21", check: "feynman", passed: false, note: "缺 B" },
    ],
  },
  "ka/arch-a": {
    state: "learning",
    evidence: [{ at: "2026-10-01", check: "feynman", passed: true }],
    lastPassedAt: "2026-10-01",
  },
};
const unjudged: UnjudgedValue = {
  "ka/agent-a": [{ at: "2026-11-22", check: "feynman", reason: "model_error", detail: "LLM 502" }],
};
const states = deriveStates(
  graph,
  new Map(Object.entries(mastery).map(([atomId, r]) => [atomId, r.state] as const)),
);

describe("needsMe（需要我做什么）", () => {
  const me = needsMe({ graph, states, mastery, unjudged, today: TODAY });

  it("今日计划的线来自 planDay", () => {
    expect(me.planLines).toEqual(["ml", "arch"]);
  });

  it("到期复习按线计数，四线优先级在前", () => {
    expect(me.dueByLine).toEqual([
      ["ml", 1],
      ["arch", 1],
    ]);
    expect(me.dueCount).toBe(2);
  });

  it("未判定项带日期与原因", () => {
    expect(me.unjudged.map(unjudgedLine)).toEqual(["agent-a  feynman  2026-11-22  model_error"]);
  });

  it("库是空的时候：没有到期、没有未判定", () => {
    const empty = needsMe({ graph, states: deriveStates(graph, new Map()), mastery: {}, unjudged: {}, today: TODAY });
    expect(empty.dueByLine).toEqual([]);
    expect(empty.dueCount).toBe(0);
    expect(empty.unjudged).toEqual([]);
  });
});

describe("unjudgedItems", () => {
  it("最近的在前", () => {
    const items = unjudgedItems({
      "ka/a": [{ at: "2026-11-20", check: "quiz", reason: "no_model", detail: "x" }],
      "ka/b": [{ at: "2026-11-22", check: "quiz", reason: "model_error", detail: "y" }],
    });
    expect(items.map((i) => i.atomId)).toEqual(["ka/b", "ka/a"]);
  });
});

describe("deadLetterLine（丢信留痕）", () => {
  const item = (id: string, text: string, reason: string) => ({ id, threadKey: "t", text, reason, at: "2026-11-25T00:00:00.000Z" });

  it("没有丢信不占版面；一条与多条各怎么说", () => {
    expect(deadLetterLine({ items: [] })).toBeUndefined();
    expect(deadLetterLine({ items: [item("say:1", "今日计划……", "此刻是免打扰时段")] })).toBe(
      "1 条：今日计划……——此刻是免打扰时段",
    );
    expect(
      deadLetterLine({
        items: [item("say:1", "旧的", "题目已经过期"), item("ask:9", "📖 到期 A\n\n讲清 A", "连续 8 次送不出去")],
      }),
    ).toBe("2 条（最近：📖 到期 A——连续 8 次送不出去）");
  });
});

describe("healthOf（健康概览）", () => {
  const health = healthOf({ graph, states, mastery }, now);

  it("计数", () => {
    expect(health.counts).toEqual({ done: 1, learning: 2, ready: 1, locked: 0 });
  });

  it("连续两次未通过", () => {
    expect(health.failing.map((a) => a.id)).toEqual(["ka/agent-a"]);
  });

  it("learning 停滞：最后一条证据超过 14 天", () => {
    expect(health.stalled.map((s) => [s.atom.id, s.days])).toEqual([["ka/arch-a", 53]]);
  });

  it("健康态没有异常", () => {
    expect(healthOf({ graph, states, mastery: {} }, now)).toMatchObject({ failing: [], stalled: [] });
  });
});

describe("historyLines（history <slug>）", () => {
  it("没有证据", () => {
    expect(historyLines(atom("lc-a", ["lc"]), undefined, now)).toEqual([
      "lc-a  LC-A  [concept · feynman]",
      "未开始（无证据）",
    ]);
  });

  it("列出证据与复习调度", () => {
    const lines = historyLines(atom("ml-a", ["ml"]), mastery["ka/ml-a"], now);
    expect(lines[0]).toBe("ml-a  ML-A  [concept · feynman]");
    expect(lines[1]).toBe("状态: done");
    expect(lines[3]).toMatch(/^2026-11-22\s+feynman\s+✅ 通过\s+ok$/);
    expect(lines.at(-1)).toBe("复习: 第1轮 间隔1天 ease 2.6，0 天后到期");
  });

  it("没通过过就不显示复习行；多行 note 压成一行", () => {
    const record: AtomMastery = {
      state: "learning",
      evidence: [{ at: "2026-11-20", check: "code-problem", passed: false, note: "exit 1\nassert failed" }],
    };
    const lines = historyLines(atom("lc-a", ["lc"]), record, now);
    expect(lines.some((l) => l.startsWith("复习:"))).toBe(false);
    expect(lines.at(-1)).toMatch(/^2026-11-20\s+code-problem\s+❌ 未通过\s+exit 1 assert failed$/);
  });
});
