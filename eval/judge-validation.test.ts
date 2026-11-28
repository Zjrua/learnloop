import { afterEach, describe, expect, it, vi } from "vitest";
import { buildValidationSet, runJudgeValidation, type ValSample } from "./judge-validation.ts";
import { cohensKappa, judgeMetrics } from "./stats.ts";

const llm = { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" };

/** 桩 LLM 端点：judge 的 user 消息形如「Question: <question>\n\nStudent Answer:\n…」，按问题文本决定回什么 content。 */
function stubJudge(reply: (question: string, system: string) => string): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const question = (user.split("\n")[0] ?? "").replace("Question: ", "");
    return new Response(JSON.stringify({ choices: [{ message: { content: reply(question, system) } }] }), { status: 200 });
  });
}

const json = (passed: boolean, feedback: string): string => JSON.stringify({ passed, feedback });
const goodFailFeedback = "**已掌握部分**\n方向对。\n\n**主要欠缺**\n1. 漏了关键步。\n\n**思考方向**\n想想中间变量。";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildValidationSet（真实中文学习验证集约束）", () => {
  it("包含 30 条无重复中文作答，覆盖多条学习线、推导题与语音口述风格", () => {
    const set = buildValidationSet();
    expect(set).toHaveLength(30);
    expect(set.filter((s) => s.label)).toHaveLength(12);
    expect(set.filter((s) => !s.label)).toHaveLength(18);
    // 严禁正例/负例复制粘贴充数
    expect(new Set(set.map((s) => s.answer)).size).toBe(set.length);
    const topics = new Set(set.map((s) => s.topic));
    expect(topics.size).toBeGreaterThanOrEqual(6);
    expect(set.some((s) => s.checkType === "derivation")).toBe(true);
    expect(set.some((s) => s.style === "voice")).toBe(true);
  });
});

describe("runJudgeValidation（unavailable 不算误判 + 反馈结构合规统计）", () => {
  const samples: ValSample[] = [
    { id: "S1", topic: "t", question: "Q1", reference: "r", answer: "a1", label: true }, // should pass
    { id: "S2", topic: "t", checkType: "derivation", question: "Q2", reference: "r", answer: "a2", label: false, defect: "缺推导" }, // should fail
    { id: "S3", topic: "t", question: "Q3", reference: "r", answer: "a3", label: false, defect: "缺关键要素" }, // unavailable
    { id: "S4", topic: "t", question: "Q4", reference: "r", answer: "a4", label: true }, // fp with bad format
  ];

  it("judge 返回 unavailable 的样本不计入混淆矩阵，且校验 derivation 前缀与中文反馈三段结构", async () => {
    const seenSystems: Record<string, string> = {};
    const replies: Record<string, string> = {
      Q1: json(true, "核心机制讲得很清楚。"), // tn, format ok
      Q2: json(false, goodFailFeedback), // tp, format ok
      Q3: "我不会判", // 两次都解析不了 → unavailable
      Q4: json(false, "直接判错，没按三段写"), // fp, format bad (missing 3 sections)
    };
    stubJudge((q, sys) => {
      seenSystems[q] = sys;
      return replies[q] ?? "";
    });

    const r = await runJudgeValidation(llm, samples);

    expect(seenSystems.Q2).toContain("[Derivation Requirement]");
    expect(seenSystems.Q1).not.toContain("[Derivation Requirement]");
    expect(r.confusion).toEqual({ tp: 1, fp: 1, fn: 0, tn: 1 });
    expect(r.unavailable).toBe(1);
    expect(r.unavailableIds).toEqual(["S3"]);
    expect(r.samples.map((s) => s.id)).toEqual(["S1", "S2", "S4"]);
    expect(r.feedbackCompliance).toEqual({ compliant: 2, total: 3, badIds: ["S4"] });
    expect(r.metrics).toEqual(judgeMetrics({ tp: 1, fp: 1, fn: 0, tn: 1 }));
    expect(r.kappa).toBe(cohensKappa([true, false, true], [true, false, false]));
    expect(r.degenerateBaseline).toEqual(judgeMetrics({ tp: 0, fp: 0, fn: 1, tn: 2 }));
  });

  it("退化基线用实际正负样本数：默认验证集 18 should-fail + 12 should-pass → 永远 pass = 0.40", async () => {
    stubJudge(() => json(true, "核心要点完整。"));

    const r = await runJudgeValidation(llm);

    expect(r.confusion).toEqual({ tp: 0, fp: 0, fn: 18, tn: 12 });
    expect(r.unavailable).toBe(0);
    expect(r.samples).toHaveLength(30);
    expect(r.degenerateBaseline.accuracy).toBeCloseTo(0.4);
  });

  it("全部样本 unavailable → 没有可算的矩阵，抛出说明原因的错", async () => {
    stubJudge(() => "我不会判");
    await expect(runJudgeValidation(llm, samples)).rejects.toThrow(/没有已判定样本/);
  });

  it("productionMode（无参考答案）：不传专家参考答案，复现真实原子库 reference = prompt 路径", async () => {
    const seenSystems: Record<string, string> = {};
    const one: ValSample[] = [
      { id: "P1", topic: "t", checkType: "feynman", question: "讲清原理", reference: "专家参考答案_SECRET", answer: "我的回答", label: true },
      { id: "P2", topic: "t", checkType: "derivation", question: "推导公式", reference: "专家推导_SECRET", answer: "逐步推导", label: true },
    ];
    stubJudge((q, sys) => {
      seenSystems[q] = sys;
      return json(true, "讲清楚了。");
    });

    await runJudgeValidation(llm, one, { productionMode: true });
    expect(seenSystems["讲清原理"]).not.toContain("专家参考答案_SECRET");
    expect(seenSystems["讲清原理"]).toContain("讲清原理");
    expect(seenSystems["推导公式"]).not.toContain("专家推导_SECRET");
    expect(seenSystems["推导公式"]).toContain("[Derivation Requirement]");
  });
});
