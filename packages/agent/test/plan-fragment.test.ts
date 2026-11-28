import { describe, expect, it } from "vitest";
import { buildGraph, deriveStates, parseAtom, type Atom } from "@learnloop/core";
import { defaultInterest, type InterestValue, type MasteryValue } from "@learnloop/durable";
import { planFragment } from "../src/plan.ts";

const TODAY = "2026-11-23";

const atom = (slug: string, type: "quiz" | "feynman" | "code-problem", estimateMin = 30): Atom =>
  parseAtom({
    id: `ka/${slug}`,
    title: slug,
    kind: "concept",
    estimateMin,
    check:
      type === "quiz"
        ? { type, prompt: "q", answer: "a" }
        : type === "code-problem"
          ? { type, prompt: "q", verify: "true" }
          : { type, prompt: "q" },
  });

const graph = buildGraph([
  atom("due-old", "feynman"),
  atom("due-new", "quiz"),
  atom("learning", "feynman"),
  atom("fresh", "quiz", 5),
  atom("big", "feynman", 90),
  atom("code", "code-problem"),
]);

const pass = (at: string) => ({ at, check: "feynman", passed: true });
const mastery: MasteryValue = {
  "ka/due-old": { state: "done", evidence: [pass("2026-10-01")], lastPassedAt: "2026-10-01" },
  "ka/due-new": { state: "done", evidence: [{ at: "2026-11-22", check: "quiz", passed: true }], lastPassedAt: "2026-11-22" },
  "ka/learning": { state: "learning", evidence: [{ at: "2026-11-10", check: "feynman", passed: false, note: "没讲清" }] },
  "ka/code": { state: "done", evidence: [{ at: "2026-10-01", check: "code-problem", passed: true }], lastPassedAt: "2026-10-01" },
};
const states = deriveStates(
  graph,
  new Map(Object.entries(mastery).map(([id, r]) => [id, r.state] as const)),
);
const plan = (minutes: number) => planFragment({ graph, states, mastery, minutes, today: TODAY });
const ids = (minutes: number) => plan(minutes).items.map((i) => i.atom.id);

describe("planFragment（碎片时间做什么）", () => {
  it("5 分钟只装得下一道：最逾期的复习", () => {
    expect(ids(5)).toEqual(["ka/due-old"]);
    expect(plan(5).items[0]).toMatchObject({ why: "due" });
  });

  it("到期复习在前（最逾期的先），然后是学过但还没通过的", () => {
    expect(ids(10)).toEqual(["ka/due-old", "ka/due-new", "ka/learning"]);
  });

  it("code-problem 要在电脑前，不进碎片", () => {
    expect(ids(60)).not.toContain("ka/code");
  });

  it("新原子只有窄到能在碎片里学完的才算，最短的在前", () => {
    const items = ids(60);
    expect(items).toContain("ka/fresh");
    expect(items).not.toContain("ka/big");
  });

  it("没有任何可做的检验时为空", () => {
    expect(planFragment({ graph, states: deriveStates(graph, new Map()), mastery: {}, minutes: 3, today: TODAY }).items).toEqual([]);
  });

  it("interest 为空时排序不变；未解决盲区优先于到期复习，消解后恢复原序", () => {
    expect(planFragment({ graph, states, mastery, minutes: 10, today: TODAY, interest: defaultInterest() }).items.map((i) => i.atom.id)).toEqual([
      "ka/due-old",
      "ka/due-new",
      "ka/learning",
    ]);

    const openInterest: InterestValue = {
      tagWeights: {},
      weaknessSignals: [
        {
          id: "w1",
          at: "2026-11-23T01:00:00Z",
          source: "tutor",
          summary: "学习中卡壳",
          relatedAtomId: "ka/learning",
          tags: [],
          status: "open",
        },
      ],
    };
    expect(planFragment({ graph, states, mastery, minutes: 10, today: TODAY, interest: openInterest }).items.map((i) => i.atom.id)).toEqual([
      "ka/learning",
      "ka/due-old",
      "ka/due-new",
    ]);

    const resolvedInterest: InterestValue = {
      tagWeights: {},
      weaknessSignals: [{ ...openInterest.weaknessSignals[0]!, status: "resolved" }],
    };
    expect(planFragment({ graph, states, mastery, minutes: 10, today: TODAY, interest: resolvedInterest }).items.map((i) => i.atom.id)).toEqual([
      "ka/due-old",
      "ka/due-new",
      "ka/learning",
    ]);
  });

  it("同档候选按 tagWeights 加权排序，且未解决盲区优先级高于纯标签权重", () => {
    const tagged = buildGraph([
      parseAtom({ id: "ka/r-ml", title: "r-ml", kind: "concept", estimateMin: 3, tags: ["ml"], check: { type: "quiz", prompt: "q", answer: "a" } }),
      parseAtom({ id: "ka/r-agent", title: "r-agent", kind: "concept", estimateMin: 5, tags: ["agent", "tool"], check: { type: "quiz", prompt: "q", answer: "a" } }),
      parseAtom({ id: "ka/r-eval", title: "r-eval", kind: "concept", estimateMin: 5, tags: ["eval"], check: { type: "quiz", prompt: "q", answer: "a" } }),
    ]);
    const st = deriveStates(tagged, new Map());

    const byTag: InterestValue = {
      tagWeights: {
        agent: { weight: 3, updatedAt: "2026-11-23T00:00:00Z" },
        tool: { weight: 2, updatedAt: "2026-11-23T00:00:00Z" },
      },
      weaknessSignals: [],
    };
    expect(planFragment({ graph: tagged, states: st, mastery: {}, minutes: 15, today: TODAY, interest: byTag }).items.map((i) => i.atom.id)).toEqual([
      "ka/r-agent",
      "ka/r-ml",
      "ka/r-eval",
    ]);

    const withWeak: InterestValue = {
      ...byTag,
      weaknessSignals: [
        {
          id: "w-eval",
          at: "2026-11-23T01:00:00Z",
          source: "chat",
          summary: "eval 问题",
          relatedAtomId: "ka/r-eval",
          tags: ["eval"],
          status: "open",
        },
      ],
    };
    expect(planFragment({ graph: tagged, states: st, mastery: {}, minutes: 15, today: TODAY, interest: withWeak }).items.map((i) => i.atom.id)).toEqual([
      "ka/r-eval",
      "ka/r-agent",
      "ka/r-ml",
    ]);
  });
});
