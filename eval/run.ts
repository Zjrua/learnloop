#!/usr/bin/env node
/** eval CLI 入口：全链路中文评测（stats 自检 / judge 判分与反馈 / router 意图路由 / agent 陪学沉淀摄取）。
 *
 * 用法（仓库根目录）:
 *   node --experimental-strip-types eval/run.ts self-check                 # 统计与数据集不变量自检（不调 LLM）
 *   node --experimental-strip-types eval/run.ts judge [--dry-run] [--prod] # 30 条真实中文判分 + 反馈三段式评测（--prod 模拟无参考答案的生产条件）
 *   node --experimental-strip-types eval/run.ts router [--dry-run]         # 26 条飞书/终端中文路由与意图分类评测
 *   node --experimental-strip-types eval/run.ts agent [--dry-run]          # 6 个陪学/讲义/摄取全链路行为护栏评测
 *   node --experimental-strip-types eval/run.ts all [--dry-run] [--prod]   # 一次跑齐全部评测环节
 */

import { join } from "node:path";
import { loadEnvFile, loadLlmConfig, type LlmConfig } from "@learnloop/agent";
import { llmAssessor } from "@learnloop/daemon";
import { buildValidationSet, runJudgeValidation } from "./judge-validation.ts";
import { buildRouterValidationSet, runRouterValidation } from "./router-validation.ts";
import { buildAgentScenarios, runAgentValidation } from "./agent-validation.ts";
import { cohensKappa, judgeMetrics, mcnemarExact, wilsonCi } from "./stats.ts";

const cmd = process.argv[2] ?? "help";
const dryRun = process.argv.includes("--dry-run");
const prodMode = process.argv.includes("--prod");

async function resolveLlm(): Promise<LlmConfig> {
  await loadEnvFile(join(process.cwd(), ".env.omlx"));
  await loadEnvFile(join(process.cwd(), ".env"));
  await loadEnvFile(join(process.cwd(), ".env.local"));
  const llm = loadLlmConfig();
  console.log(`LLM: ${llm.model} @ ${llm.baseUrl}\n`);
  return llm;
}

function selfCheck(): void {
  const [lo, hi] = wilsonCi(8, 10);
  if (Math.abs(lo - 0.4901) > 0.01 || Math.abs(hi - 0.9432) > 0.01) throw new Error(`wilson(8,10) = ${lo},${hi}`);
  if (cohensKappa([true, true, false], [true, true, false]) !== 1) throw new Error("kappa identical != 1");
  if (mcnemarExact([true, false, true], [true, false, true]) !== 1) throw new Error("mcnemar identical != 1");
  const m = judgeMetrics({ tp: 8, fp: 2, fn: 4, tn: 6 });
  if (Math.abs(m.precision - 0.8) > 1e-9 || Math.abs(m.recall - 2 / 3) > 1e-9) throw new Error("metrics wrong");

  const judgeSet = buildValidationSet();
  if (new Set(judgeSet.map((s) => s.answer)).size !== judgeSet.length) throw new Error("judge 验证集存在重复答案");
  const routerSet = buildRouterValidationSet();
  const scenarios = buildAgentScenarios();

  console.log("stats & dataset self-check: OK");
  console.log(`  wilson(8/10)  = [${lo.toFixed(4)}, ${hi.toFixed(4)}]`);
  console.log(`  judgeMetrics(p/r/f1) = ${m.precision.toFixed(2)} / ${m.recall.toFixed(2)} / ${m.f1.toFixed(2)}`);
  console.log(`  datasets = judge(${judgeSet.length}) + router(${routerSet.length}) + agent(${scenarios.length})`);
}

async function judgeCmd(dry: boolean, llm?: LlmConfig, productionMode = false): Promise<void> {
  const samples = buildValidationSet();
  const pos = samples.filter((s) => !s.label).length;
  const tag = productionMode ? " [prod: 无参考答案]" : "";
  console.log(`=== [Judge 判分与反馈验证集]${tag} ${samples.length} 样本（${samples.length - pos} pass + ${pos} fail） ===`);

  if (dry) {
    // 干跑启发式桩：详细且包含多步推理关键词的判 pass，验证统计管道
    const fake = (s: (typeof samples)[number]) => s.answer.length >= 130 && !/初始化为全 0 矩阵/.test(s.answer);
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const s of samples) {
      const p = fake(s);
      if (!s.label && !p) tp += 1;
      else if (s.label && !p) fp += 1;
      else if (!s.label && p) fn += 1;
      else tn += 1;
    }
    const m = judgeMetrics({ tp, fp, fn, tn });
    console.log(`  [dry-run] tp=${tp} fp=${fp} fn=${fn} tn=${tn} | accuracy=${m.accuracy.toFixed(2)} f1=${m.f1.toFixed(2)}\n`);
    return;
  }

  const cfg = llm ?? (await resolveLlm());
  const t0 = Date.now();
  const r = await runJudgeValidation(cfg, samples, { productionMode });
  const dt = Math.round((Date.now() - t0) / 1000);

  console.log(`  混淆矩阵（${dt}s）: tp=${r.confusion.tp} fp=${r.confusion.fp} fn=${r.confusion.fn} tn=${r.confusion.tn}`);
  console.log(`  accuracy = ${r.metrics.accuracy.toFixed(2)}  Wilson 95% CI [${r.metrics.accuracyCi[0].toFixed(2)}, ${r.metrics.accuracyCi[1].toFixed(2)}]`);
  console.log(`  precision(fail) = ${r.metrics.precision.toFixed(2)}   recall = ${r.metrics.recall.toFixed(2)}   f1 = ${r.metrics.f1.toFixed(2)}`);
  console.log(`  Cohen's kappa = ${r.kappa.toFixed(2)}   退化基线(永远-pass) = ${r.degenerateBaseline.accuracy.toFixed(2)}`);
  console.log(
    `  反馈结构合规 = ${r.feedbackCompliance.compliant}/${r.feedbackCompliance.total}` +
      (r.feedbackCompliance.badIds.length > 0 ? `（不合规: ${r.feedbackCompliance.badIds.join(", ")}）` : ""),
  );
  const unavailableIds = r.unavailable > 0 ? `：${r.unavailableIds.join(", ")}` : "";
  console.log(`  unavailable: ${r.unavailable}（未计入）${unavailableIds}`);

  const bad = r.samples.filter((s) => !s.ok);
  if (bad.length > 0) {
    console.log(`  误判 ${bad.length} 条:`);
    for (const b of bad) {
      console.log(`    ${b.id} [${b.topic}] ${b.label ? "(真:pass)" : "(真:fail " + (b.defect ?? "") + ")"} → 判 ${b.predicted ? "pass" : "fail"}`);
      console.log(`      feedback: ${b.feedback.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  } else {
    console.log("  全部样本判定正确。");
  }
  console.log();
}

async function routerCmd(dry: boolean, llm?: LlmConfig): Promise<void> {
  const samples = buildRouterValidationSet();
  console.log(`=== [Router + Assessor 意图路由验证集] ${samples.length} 样本 ===`);

  if (dry) {
    const map: Record<string, "learn" | "practice" | "chat" | "ignore"> = {
      study: "learn",
      micro: "practice",
      chat: "chat",
      ignore: "ignore",
    };
    const r = await runRouterValidation(samples, async (text) => {
      const hit = samples.find((s) => s.stage === "assessor" && s.text === text);
      return { intent: map[hit?.expected ?? "chat"] ?? "chat", reason: "dry-run" };
    });
    console.log(`  [dry-run] total=${r.passed}/${r.total} (gate ${r.gatePassed}/${r.gateTotal}, assessor ${r.assessorPassed}/${r.assessorTotal})\n`);
    return;
  }

  const cfg = llm ?? (await resolveLlm());
  const t0 = Date.now();
  const r = await runRouterValidation(samples, llmAssessor(cfg));
  const dt = Math.round((Date.now() - t0) / 1000);
  console.log(
    `  总准确率（${dt}s）: ${r.passed}/${r.total} (${(r.accuracy * 100).toFixed(1)}%)  Wilson 95% CI [${r.accuracyCi[0].toFixed(2)}, ${r.accuracyCi[1].toFixed(2)}]`,
  );
  console.log(`  Gate（0-token 规则）: ${r.gatePassed}/${r.gateTotal}   Assessor（模型四分类）: ${r.assessorPassed}/${r.assessorTotal}`);
  if (r.failures.length > 0) {
    console.log(`  路由偏差 ${r.failures.length} 条:`);
    for (const f of r.failures) {
      console.log(`    ${f.id} [${f.stage}] 期望=${f.expected} 实际=${f.actual} · "${f.text}"（${f.note}）`);
    }
  } else {
    console.log("  全部路由样本命中预期。");
  }
  console.log();
}

async function agentCmd(dry: boolean, llm?: LlmConfig): Promise<void> {
  const scenarios = buildAgentScenarios();
  console.log(`=== [Agent 陪学 / 沉淀 / 摄取行为护栏评测] ${scenarios.length} 场景 ===`);
  const cfg = dry ? { baseUrl: "http://dry.local/v1", apiKey: "dry", model: "dry" } : (llm ?? (await resolveLlm()));
  const t0 = Date.now();
  const r = await runAgentValidation(cfg, { dryRun: dry });
  const dt = Math.round((Date.now() - t0) / 1000);
  console.log(`  通过场景（${dt}s）: ${r.passed}/${r.total}${dry ? " [dry-run]" : ""}`);
  for (const row of r.rows) {
    console.log(`  ${row.ok ? "✓" : "✗"} ${row.id} ${row.title}`);
    if (!row.ok) {
      console.log(`      问题: ${row.problems.join("；")}`);
      console.log(`      输出预览: ${row.preview}`);
    }
  }
  console.log();
}

if (cmd === "self-check") {
  selfCheck();
} else if (cmd === "judge") {
  await judgeCmd(dryRun, undefined, prodMode);
} else if (cmd === "router") {
  await routerCmd(dryRun);
} else if (cmd === "agent") {
  await agentCmd(dryRun);
} else if (cmd === "all") {
  selfCheck();
  console.log();
  const llm = dryRun ? undefined : await resolveLlm();
  await judgeCmd(dryRun, llm, prodMode);
  await routerCmd(dryRun, llm);
  await agentCmd(dryRun, llm);
} else {
  console.log("用法: node --experimental-strip-types eval/run.ts <self-check | judge | router | agent | all> [--dry-run] [--prod]");
}
