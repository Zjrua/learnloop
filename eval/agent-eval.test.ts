import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRouterValidationSet, runRouterValidation } from "./router-validation.ts";
import { buildAgentScenarios, checkScenarioOutput, runAgentValidation } from "./agent-validation.ts";

const llm = { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Router + Assessor 真实中文验证集", () => {
  it("覆盖确定性 Gate 与四类 Assessor 自然语言意图，且样本无重复", () => {
    const samples = buildRouterValidationSet();
    expect(samples.length).toBeGreaterThanOrEqual(24);
    const keys = new Set(samples.map((s) => `${s.asked ? "1" : "0"}:${s.hasAudio ? "a" : "t"}:${s.text}`));
    expect(keys.size).toBe(samples.length);
    expect(samples.filter((s) => s.stage === "gate").length).toBeGreaterThanOrEqual(8);
    expect(samples.filter((s) => s.stage === "assessor").length).toBeGreaterThanOrEqual(16);
  });

  it("Gate 命中样本零次调用评估器；Assessor 样本统计准确率与分桶明细", async () => {
    let assessorCalls = 0;
    const samples = buildRouterValidationSet();
    const res = await runRouterValidation(samples, async (text) => {
      assessorCalls += 1;
      const hit = samples.find((s) => s.stage === "assessor" && s.text === text);
      // 模拟全部判准
      const map: Record<string, "learn" | "practice" | "chat" | "ignore"> = {
        study: "learn",
        micro: "practice",
        chat: "chat",
        ignore: "ignore",
      };
      return { intent: map[hit?.expected ?? "chat"] ?? "chat", reason: "stub" };
    });
    expect(assessorCalls).toBe(samples.filter((s) => s.stage === "assessor").length);
    expect(res.passed).toBe(samples.length);
    expect(res.accuracy).toBe(1);
    expect(res.failures).toEqual([]);
  });
});

describe("Agent 全链路行为与护栏评测集", () => {
  it("包含陪学（苏格拉底 + 代码直讲 + 错后讲解 + 答疑）、讲义沉淀与中文材料摄取 6 个场景", () => {
    const scenarios = buildAgentScenarios();
    expect(scenarios).toHaveLength(6);
    expect(scenarios.map((s) => s.kind)).toEqual([
      "study_socratic",
      "study_code_override",
      "tutor_opening",
      "tutor_followup",
      "settle_notes",
      "ingest_article",
    ]);
  });

  it("护栏检查器能拦截黑话泄露、多连问、代码省略号与标题缺失，并放行合规中文输出", () => {
    const scenarios = buildAgentScenarios();
    const byKind = Object.fromEntries(scenarios.map((s) => [s.kind, s]));

    // 1. 苏格拉底诊断：多连问或泄露 LearnLoop 判不合规；单问中文引导判合规
    expect(checkScenarioOutput(byKind.study_socratic!, "你在 LearnLoop 里觉得 A 是什么？那 B 又是什么？").ok).toBe(false);
    expect(checkScenarioOutput(byKind.study_socratic!, "不错，你已经抓住了低秩矩阵的核心。先想一步：训练时原矩阵 W₀ 需要算梯度吗？").ok).toBe(true);

    // 2. 代码直讲：含 ... 省略或反问判不合规；完整 import torch 代码判合规
    expect(checkScenarioOutput(byKind.study_code_override!, "```python\nimport torch\n# ...\n```\n你觉得下一步是什么？").ok).toBe(false);
    expect(
      checkScenarioOutput(
        byKind.study_code_override!,
        "直接看最小可运行示例：\n```python\nimport math\nimport torch\nq = torch.randn(2, 4, 8)\nk = torch.randn(2, 4, 8)\nv = torch.randn(2, 4, 8)\nscores = (q @ k.transpose(-2, -1)) / math.sqrt(q.size(-1))\nout = torch.softmax(scores, dim=-1) @ v\nassert out.shape == (2, 4, 8)\n```\n缩放因子把点积方差稳定在 1。",
      ).ok,
    ).toBe(true);

    // 3. 讲义沉淀：缺二级标题判不合规；三段齐全判合规
    expect(checkScenarioOutput(byKind.settle_notes!, "# 标题\n只有一段总结").ok).toBe(false);
    expect(
      checkScenarioOutput(
        byKind.settle_notes!,
        "## 核心结论\n- K/V 仅依赖前缀故可缓存，Q 仅当前步使用。\n- GQA 按组共享 KV 头折中显存与精度。\n\n## 易错点\n- 忽略 KV 显存随序列长度线性增长。\n\n## 复查建议\n- 默写单层 KV Cache 字节数公式。",
      ).ok,
    ).toBe(true);
  });

  it("runAgentValidation 支持干跑桩并在全部合规时返回 6/6", async () => {
    const r = await runAgentValidation(llm, { dryRun: true });
    expect(r.total).toBe(6);
    expect(r.passed).toBe(6);
  });
});
