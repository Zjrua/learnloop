import { describe, expect, it } from "vitest";
import { buildGraph, deriveStates, type Atom, type Graph, type MasteryState } from "@learnloop/core";
import type { AtomMastery, InterestValue, MasteryValue } from "@learnloop/durable";
import { defaultInterest } from "@learnloop/durable";
import { planDay } from "../src/plan.ts";

/** 最小原子工厂：首个 tag 即线名（与 gen-atoms 约定一致） */
function atom(slug: string, line: string, deps: string[] = []): Atom {
  return {
    version: 1,
    id: `ka/${slug}`,
    title: slug,
    kind: "concept",
    deps: deps.map((d) => `ka/${d}`),
    materials: [],
    check: { type: "feynman", prompt: `${slug} 讲清` },
    estimateMin: 30,
    tags: [line],
  };
}

function setup(atoms: Atom[], mastery: MasteryValue = {}, evidence: Map<string, "done" | "learning"> = new Map()) {
  const graph: Graph = buildGraph(atoms);
  const states: ReadonlyMap<string, MasteryState> = deriveStates(graph, evidence);
  return { graph, states, mastery };
}

const rec = (at: string, passed = true): AtomMastery => ({
  state: passed ? "done" : "learning",
  evidence: [{ at, check: "feynman", passed }],
  ...(passed ? { lastPassedAt: at } : {}),
});

describe("planDay", () => {
  it("无活跃线时按优先级补足：ml > agent > eval > arch，最多 2 条", () => {
    const { graph, states } = setup([
      atom("ml-a", "ml"), atom("ml-b", "ml", ["ml-a"]),
      atom("agent-a", "agent"), atom("eval-a", "eval"), atom("arch-a", "arch"),
    ]);
    const plan = planDay({ graph, states, mastery: {}, today: "2026-10-15" });
    expect(plan.suggested.map((p) => p.line)).toEqual(["ml", "agent"]);
  });

  it("延续昨日/今日活跃线（同一条线连续推进），再按优先级补足第 2 条", () => {
    const { graph, states } = setup([atom("ml-a", "ml"), atom("agent-a", "agent"), atom("eval-a", "eval")]);
    const mastery: MasteryValue = { "ka/agent-a": rec("2026-10-14") };
    const plan = planDay({ graph, states, mastery, today: "2026-10-15" });
    expect(plan.suggested.map((p) => p.line)).toEqual(["agent", "ml"]); // agent 延续在前，ml 按优先级补
  });

  it("活跃超过 2 条线时只取最近活跃的 2 条", () => {
    const { graph, states } = setup([atom("ml-a", "ml"), atom("agent-a", "agent"), atom("eval-a", "eval")]);
    const mastery: MasteryValue = {
      "ka/ml-a": rec("2026-10-13"),
      "ka/agent-a": rec("2026-10-15"),
      "ka/eval-a": rec("2026-10-14"),
    };
    const plan = planDay({ graph, states, mastery, today: "2026-10-15" });
    expect(plan.suggested.map((p) => p.line)).toEqual(["agent", "eval"]);
  });

  it("--lines 显式指定优先于自动推导（含 arch / llm-arch 别名与 progressRow 映射）", () => {
    const { graph, states } = setup([atom("ml-a", "ml"), atom("arch-a", "arch")]);
    const mastery: MasteryValue = { "ka/ml-a": rec("2026-10-15") };
    const plan = planDay({ graph, states, mastery, today: "2026-10-15", lines: ["arch"] });
    expect(plan.suggested.map((p) => p.line)).toEqual(["arch"]);
    expect(plan.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/arch-a"]);
    expect(plan.progressRow).toBe("| 2026-10-15 | — | arch-a | — | — |");
    expect(plan.reasons.join()).toContain("指定");

    const byColName = planDay({ graph, states, mastery, today: "2026-10-15", lines: ["llm-arch"] });
    expect(byColName.suggested[0]?.line).toBe("arch");
    expect(byColName.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/arch-a"]);
  });

  it("arch 线支持自动按优先级补足、延续昨日活跃并输出 progressRow", () => {
    const { graph, states } = setup([atom("arch-a", "arch"), atom("arch-b", "arch", ["arch-a"]), atom("ml-a", "ml")]);
    // 无活跃线时补足 ml + arch
    const fresh = planDay({ graph, states, mastery: {}, today: "2026-10-15" });
    expect(fresh.suggested.map((p) => p.line)).toEqual(["ml", "arch"]);
    expect(fresh.suggested[1]?.ready.map((a) => a.id)).toEqual(["ka/arch-a"]);
    expect(fresh.progressRow).toBe("| 2026-10-15 | ml-a | arch-a | — | — |");

    // 昨日活跃在 arch：今日优先延续 arch
    const continued = planDay({
      graph,
      states: deriveStates(graph, new Map([["ka/arch-a", "done"]])),
      mastery: { "ka/arch-a": rec("2026-10-14") },
      today: "2026-10-15",
    });
    expect(continued.suggested[0]?.line).toBe("arch");
    expect(continued.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/arch-b"]);
  });

  it("到期复习归属建议线；其他线的到期项进 otherDue（不占线额）", () => {
    const { graph, states } = setup([atom("ml-a", "ml"), atom("lc-x", "lc")]);
    const mastery: MasteryValue = {
      "ka/lc-x": rec("2026-09-22"), // 早已到期
    };
    const plan = planDay({ graph, states, mastery, today: "2026-10-15" });
    expect(plan.suggested.map((p) => p.line)).toEqual(["ml"]);
    expect(plan.otherDue.map((d) => d.atom.id)).toEqual(["ka/lc-x"]);
  });

  it("progressRow：四线列序 ml/llm-arch/agent/eval，未建议线记 —", () => {
    const { graph, states } = setup([atom("ml-a", "ml"), atom("agent-a", "agent"), atom("eval-a", "eval")]);
    const plan = planDay({ graph, states, mastery: {}, today: "2026-10-15" });
    expect(plan.progressRow).toBe("| 2026-10-15 | ml-a | — | agent-a | — |");
  });

  it("建议线的 ready 取拓扑序前 2 个", () => {
    const { graph, states } = setup([
      atom("ml-a", "ml"), atom("ml-b", "ml", ["ml-a"]), atom("ml-c", "ml", ["ml-b"]),
    ]);
    const plan = planDay({ graph, states, mastery: {}, today: "2026-10-15" });
    expect(plan.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/ml-a"]);
  });

  it("到期复习出现在建议线内（该线无 ready 也可靠复习入选）", () => {
    const { graph, states } = setup([atom("arch-a", "arch"), atom("ml-a", "ml")]);
    const mastery: MasteryValue = { "ka/arch-a": rec("2026-10-11") };
    const plan = planDay({ graph, states, mastery, today: "2026-10-15" });
    const archPlan = plan.suggested.find((p) => p.line === "arch");
    // arch 有到期项即可被补线选中
    expect(archPlan?.due.map((d) => d.atom.id)).toEqual(["ka/arch-a"]);
  });

  it("传入空 interest 时与不传保持完全一致；有未解决盲区或高权重标签时优先排前", () => {
    const ml1: Atom = { ...atom("ml-1", "ml"), tags: ["ml", "linear"] };
    const ml2: Atom = { ...atom("ml-2", "ml"), tags: ["ml", "attention"] };
    const ml3: Atom = { ...atom("ml-3", "ml"), tags: ["ml", "loss"] };
    const { graph, states } = setup([ml1, ml2, ml3]);

    const base = planDay({ graph, states, mastery: {}, today: "2026-10-15" });
    const withEmpty = planDay({ graph, states, mastery: {}, today: "2026-10-15", interest: defaultInterest() });
    expect(withEmpty.suggested[0]?.ready.map((a) => a.id)).toEqual(base.suggested[0]?.ready.map((a) => a.id));
    expect(base.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/ml-1", "ka/ml-2"]);

    const interest: InterestValue = {
      tagWeights: { attention: { weight: 3, updatedAt: "2026-10-15T00:00:00Z" } },
      weaknessSignals: [
        {
          id: "sig-1",
          at: "2026-10-15T00:00:00Z",
          source: "check-fail",
          summary: "ml-3 未通过",
          relatedAtomId: "ka/ml-3",
          tags: ["ml", "loss"],
          status: "open",
        },
      ],
    };
    const boosted = planDay({ graph, states, mastery: {}, today: "2026-10-15", interest });
    // ml-3 命中未解决盲区排第一，ml-2 命中高权重 tag attention 排第二
    expect(boosted.suggested[0]?.ready.map((a) => a.id)).toEqual(["ka/ml-3", "ka/ml-2"]);
  });
});
