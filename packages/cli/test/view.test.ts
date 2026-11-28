import { describe, expect, it } from "vitest";
import { buildGraph, deriveStates, parseAtom, type Atom } from "@learnloop/core";
import type { AtomMastery, InterestValue, MasteryValue, UnjudgedValue } from "@learnloop/durable";
import { defaultRhythm } from "@learnloop/durable";
import {
  formatInterestLines,
  formatRhythmMetrics,
  healthOf,
  historyLines,
  interestSummary,
  needsMe,
  rhythmMetrics,
  unjudgedItems,
  unjudgedLine,
} from "../src/view.ts";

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

describe("rhythmMetrics（运行指标）", () => {
  it("空数据：三项均返回 undefined 且格式化友好提示", () => {
    const m = rhythmMetrics({}, defaultRhythm(), now);
    expect(m.pushResponseRate).toBeUndefined();
    expect(m.reviewOnTimeRate).toBeUndefined();
    expect(m.avgDaysToDone).toBeUndefined();
    const lines = formatRhythmMetrics(m).join("\n");
    expect(lines).toContain("推送响应率");
    expect(lines).toContain("到期复习按时率");
    expect(lines).toContain("learning → done");
  });

  it("推送响应率排除 undelivered 与等回答中；按时率与 learning→done 平均天数排除单条导入", () => {
    const mData: MasteryValue = {
      // 单条历史导入（应被排除在 learning→done 天数样本外），且未逾期（间隔 1 天，今天刚过）
      "ka/imported": {
        state: "done",
        evidence: [{ at: "2026-11-23", check: "quiz", passed: true, note: "imported" }],
        lastPassedAt: "2026-11-23",
      },
      // 跨 3 天闭环转 done（11-18 fail → 11-20 pass → 11-21 pass → done），当前 11-23 间隔 3 天未逾期
      "ka/closed-a": {
        state: "done",
        evidence: [
          { at: "2026-11-18", check: "feynman", passed: false },
          { at: "2026-11-20", check: "feynman", passed: true },
          { at: "2026-11-21", check: "feynman", passed: true },
        ],
        lastPassedAt: "2026-11-21",
      },
      // 跨 1 天闭环转 done（11-10 pass → 11-11 pass），当前 11-23 已逾期
      "ka/closed-b": {
        state: "done",
        evidence: [
          { at: "2026-11-10", check: "feynman", passed: true },
          { at: "2026-11-11", check: "feynman", passed: true },
        ],
        lastPassedAt: "2026-11-11",
      },
    };
    const rData = {
      ...defaultRhythm(),
      pushes: [
        { at: "2026-11-20T01:00:00Z", atomId: "ka/a", outcome: "answered" as const },
        { at: "2026-11-21T01:00:00Z", atomId: "ka/b", outcome: "ignored" as const },
        { at: "2026-11-21T05:00:00Z", atomId: "ka/c", outcome: "answered" as const },
        { at: "2026-11-22T01:00:00Z", atomId: "ka/d", outcome: "stopped" as const },
        // 未送达与等回答中不计入响应率分母
        { at: "2026-11-22T02:00:00Z", atomId: "ka/e", outcome: "undelivered" as const },
        { at: "2026-11-23T01:00:00Z", atomId: "ka/f" },
      ],
    };

    const m = rhythmMetrics(mData, rData, now);
    expect(m.pushAnswered).toBe(2);
    expect(m.pushSettled).toBe(4);
    expect(m.pushResponseRate).toBeCloseTo(0.5);

    expect(m.reviewScheduled).toBe(3);
    expect(m.reviewDue).toBe(1);
    expect(m.reviewOnTime).toBe(2);
    expect(m.reviewOnTimeRate).toBeCloseTo(2 / 3);

    // closed-a = 3 天（11-18 → 11-21），closed-b = 1 天（11-10 → 11-11），平均 2 天；imported 不计入
    expect(m.doneSamples).toBe(2);
    expect(m.avgDaysToDone).toBe(2);

    const formatted = formatRhythmMetrics(m).join("\n");
    expect(formatted).toContain("50%（2/4 已答");
    expect(formatted).toContain("67%（2/3 未逾期，1 个到期）");
    expect(formatted).toContain("平均 2 天（基于 2 个闭环转 done 原子）");
  });
});

describe("interestSummary / formatInterestLines（盲区与薄弱标签渲染）", () => {
  const sampleInterest: InterestValue = {
    tagWeights: {
      ml: { weight: 2, updatedAt: "2026-11-22T01:00:00Z" },
      agent: { weight: 5, updatedAt: "2026-11-23T02:00:00Z" },
      zero: { weight: 0, updatedAt: "2026-11-23T03:00:00Z" },
    },
    weaknessSignals: [
      {
        id: "s1",
        at: "2026-11-22T01:00:00Z",
        source: "check-fail",
        summary: "缺少工具协议细节",
        relatedAtomId: "ka/agent-a",
        tags: ["agent"],
        status: "open",
      },
      {
        id: "s2",
        at: "2026-11-23T05:00:00Z",
        source: "tutor",
        summary: "追问反向传播",
        relatedAtomId: "ka/ml-a",
        tags: ["ml"],
        status: "open",
      },
      {
        id: "s3",
        at: "2026-11-23T06:00:00Z",
        source: "check-fail",
        summary: "已掌握的旧盲区",
        relatedAtomId: "ka/arch-a",
        tags: ["arch"],
        status: "resolved",
      },
    ],
  };

  it("未传 interest 时向后兼容：needsMe 返回空数组，formatInterestLines 返回空行", () => {
    const me = needsMe({ graph, states, mastery, unjudged, today: TODAY });
    expect(me.weaknesses).toEqual([]);
    expect(me.topWeakTags).toEqual([]);
    expect(formatInterestLines(undefined)).toEqual([]);
  });

  it("只展示未解决盲区（按时间倒序）与正权重标签（按权重降序），并可选附带到 rhythmMetrics 输出", () => {
    const sum = interestSummary(sampleInterest);
    expect(sum.openSignals.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(sum.topTags).toEqual([
      ["agent", 5],
      ["ml", 2],
    ]);

    const me = needsMe({ graph, states, mastery, unjudged, today: TODAY, interest: sampleInterest });
    expect(me.weaknesses.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(me.topWeakTags).toEqual([
      ["agent", 5],
      ["ml", 2],
    ]);

    const lines = formatInterestLines(sampleInterest).join("\n");
    expect(lines).toContain("agent(5) · ml(2)");
    expect(lines).toContain("待巩固盲区 (2)");
    expect(lines).toContain("[ml-a] 追问反向传播（tutor）");
    expect(lines).toContain("[agent-a] 缺少工具协议细节（check-fail）");
    expect(lines).not.toContain("已掌握的旧盲区");

    const metricsWithInterest = formatRhythmMetrics(rhythmMetrics({}, defaultRhythm(), now), sampleInterest);
    expect(metricsWithInterest.length).toBeGreaterThan(3);
    expect(metricsWithInterest.join("\n")).toContain("agent(5)");
  });
});
