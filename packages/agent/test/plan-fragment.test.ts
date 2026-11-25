import { describe, expect, it } from "vitest";
import { buildGraph, deriveStates, parseAtom, type Atom } from "@learnloop/core";
import type { MasteryValue } from "@learnloop/durable";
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

  it("预算不足一题不再强出一题：2 分钟 → 空，3 分钟 → 至多 1 道，7 分钟 → 至多 2 道", () => {
    expect(ids(2)).toEqual([]);
    expect(ids(3).length).toBeLessThanOrEqual(1);
    expect(ids(7).length).toBeLessThanOrEqual(2);
  });
});
