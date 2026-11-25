import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildArchiveDoc, buildValidationSet, prevalence, runJudgeValidation, stubVerdict, type ValSample } from "./judge-validation.ts";
import { cohensKappa, degenerateBaseline, judgeMetrics } from "./stats.ts";

const llm = { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" };

/** 桩 LLM 端点：judge 的 user 消息形如「问题：<question>\n\n学生作答：\n…」，按问题文本决定回什么 content。 */
function stubJudge(reply: (question: string) => string): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const question = (user.split("\n")[0] ?? "").replace("问题：", "");
    return new Response(JSON.stringify({ choices: [{ message: { content: reply(question) } }] }), { status: 200 });
  });
}

const json = (passed: boolean, feedback: string): string => JSON.stringify({ passed, feedback });

const validation = buildValidationSet();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runJudgeValidation（unavailable 不算误判）", () => {
  const samples: ValSample[] = [
    { id: "S1", question: "Q1", reference: "r", answer: "a", label: true }, // should pass
    { id: "S2", question: "Q2", reference: "r", answer: "a", label: false, defect: "概念错误" }, // should fail
    { id: "S3", question: "Q3", reference: "r", answer: "a", label: false, defect: "缺关键要素" }, // should fail
    { id: "S4", question: "Q4", reference: "r", answer: "a", label: true }, // should pass
  ];

  it("judge 返回 unavailable 的样本不计入混淆矩阵 / κ / 退化基线，单独计数", async () => {
    const replies: Record<string, string> = {
      Q1: json(true, "讲对了"), // tn
      Q2: json(false, "概念错误"), // tp
      Q3: "我不会判", // 两次都解析不了 → unavailable
      Q4: json(false, "误判"), // fp
    };
    stubJudge((q) => replies[q] ?? "");

    const r = await runJudgeValidation(llm, samples);

    expect(r.confusion).toEqual({ tp: 1, fp: 1, fn: 0, tn: 1 });
    expect(r.unavailable).toBe(1);
    expect(r.unavailableIds).toEqual(["S3"]);
    // 误判清单里只有已判定的样本
    expect(r.samples.map((s) => s.id)).toEqual(["S1", "S2", "S4"]);
    expect(r.metrics).toEqual(judgeMetrics({ tp: 1, fp: 1, fn: 0, tn: 1 }));
    expect(r.kappa).toBe(cohensKappa([true, false, true], [true, false, false]));
    // 退化基线「永远 pass」按已判定样本的实际正负数：1 个 should-fail → fn，2 个 should-pass → tn
    expect(r.degenerateBaseline).toEqual(judgeMetrics({ tp: 0, fp: 0, fn: 1, tn: 2 }));
    expect(r.degenerateBaseline.accuracy).toBeCloseTo(2 / 3);
  });

  it("退化基线用实际正负样本数：默认验证集 12 should-fail + 8 should-pass → 永远 pass = 0.40", async () => {
    stubJudge(() => json(true, "ok"));

    const r = await runJudgeValidation(llm);

    expect(r.confusion).toEqual({ tp: 0, fp: 0, fn: 12, tn: 8 });
    expect(r.unavailable).toBe(0);
    expect(r.unavailableIds).toEqual([]);
    expect(r.samples).toHaveLength(20);
    expect(r.degenerateBaseline.accuracy).toBeCloseTo(0.4);
  });

  it("全部样本 unavailable → 没有可算的矩阵，抛出说明原因的错", async () => {
    stubJudge(() => "我不会判");
    await expect(runJudgeValidation(llm, samples)).rejects.toThrow(/没有已判定样本/);
  });
});

describe("degenerateBaseline 与 dry-run 桩（两个数必须来自不同计算）", () => {

  it("默认验证集上永远-pass 的 accuracy = ok 样本占比（8/20 = 0.40）", () => {
    const okRatio = validation.filter((s) => s.label).length / validation.length;
    expect(okRatio).toBeCloseTo(0.4);
    expect(degenerateBaseline(validation.map((s) => s.label)).accuracy).toBeCloseTo(okRatio);
  });

  it("dry-run 桩的混淆矩阵不是全 pass，accuracy ≠ 退化基线", () => {
    let tp = 0; let fp = 0; let fn = 0; let tn = 0;
    for (const s of validation) {
      const p = stubVerdict(s);
      if (!s.label && !p) tp += 1;
      else if (s.label && !p) fp += 1;
      else if (!s.label && p) fn += 1;
      else tn += 1;
    }
    const stubAccuracy = judgeMetrics({ tp, fp, fn, tn }).accuracy;
    const baseline = degenerateBaseline(validation.map((s) => s.label)).accuracy;
    expect(stubAccuracy).not.toBeCloseTo(baseline);
  });
});

describe("buildArchiveDoc（judge 回归归档）", () => {
  it("默认验证集全部判定 → 归档里逐样本行数 = 样本数（20）", async () => {
    stubJudge(() => json(true, "ok"));
    const r = await runJudgeValidation(llm);
    const doc = buildArchiveDoc({ date: "2026-11-25", model: "m", result: r, samples: validation });
    expect(doc.split("\n").filter((l) => /^\| S\d+ /.test(l))).toHaveLength(validation.length);
    expect(doc).toContain("judge 回归 2026-11-25");
    expect(doc).toContain("模型：m");
  });

  it("unavailable 的样本单独标出，不混进逐样本表", async () => {
    const replies: Record<string, string> = {
      Q1: json(true, "讲对了"),
      Q2: json(false, "概念错误"),
      Q3: "我不会判",
      Q4: json(false, "误判"),
    };
    stubJudge((q) => replies[q] ?? "");
    const four: ValSample[] = [
      { id: "S1", question: "Q1", reference: "r", answer: "a", label: true },
      { id: "S2", question: "Q2", reference: "r", answer: "a", label: false, defect: "概念错误" },
      { id: "S3", question: "Q3", reference: "r", answer: "a", label: false, defect: "缺关键要素" },
      { id: "S4", question: "Q4", reference: "r", answer: "a", label: true },
    ];
    const r = await runJudgeValidation(llm, four);
    const doc = buildArchiveDoc({ date: "2026-11-25", model: "m", result: r, samples: four });
    expect(doc.split("\n").filter((l) => /^\| S\d+ /.test(l))).toHaveLength(3);
    expect(doc).toContain("unavailable 样本");
    expect(doc).toContain("- S3（标注 not_ok，无判定与 feedback）");
  });
});

describe("prevalence（正类占比，按样本实际算，不写死）", () => {
  it("默认验证集 20 个样本里 12 个 not_ok → 0.6", () => {
    expect(validation).toHaveLength(20);
    expect(validation.filter((s) => s.label === false)).toHaveLength(12);
    expect(prevalence(validation)).toBeCloseTo(0.6);
  });

  it("归档里的局限说明用计算值：默认验证集是 60%；换一组样本就跟着变", async () => {
    stubJudge(() => json(true, "ok"));
    const doc = buildArchiveDoc({ date: "2026-11-25", model: "m", result: await runJudgeValidation(llm), samples: validation });
    expect(doc).toContain("prevalence 60% 不可外推 PPV");
    expect(doc).not.toContain("prevalence 50%");

    const half: ValSample[] = [
      { id: "S1", question: "Q1", reference: "r", answer: "a", label: true },
      { id: "S2", question: "Q2", reference: "r", answer: "a", label: false, defect: "概念错误" },
      { id: "S3", question: "Q3", reference: "r", answer: "a", label: true },
      { id: "S4", question: "Q4", reference: "r", answer: "a", label: false, defect: "缺关键要素" },
    ];
    expect(buildArchiveDoc({ date: "2026-11-25", model: "m", result: await runJudgeValidation(llm, half), samples: half })).toContain(
      "prevalence 50% 不可外推 PPV",
    );
  });

  it("仓内那份归档写的是实际值：prevalence 60%，并保留「不可外推 PPV」", () => {
    const text = readFileSync(new URL("./archives/judge-2026-11-25.md", import.meta.url), "utf8");
    expect(text).toContain("prevalence 60% 不可外推 PPV");
    expect(text).not.toContain("prevalence 50%");
  });
});
