#!/usr/bin/env node
/** eval CLI 入口：judge 验证 / stats 单元自检。
 *
 * 用法（仓库根目录）:
 *   node --experimental-strip-types eval/run.ts judge     # 真实 LLM（.env.omlx）
 *   node --experimental-strip-types eval/run.ts judge --dry-run   # 桩，不调 LLM
 */

import { buildArchiveDoc, buildValidationSet, runJudgeValidation, stubVerdict } from "./judge-validation.ts";
import { cohensKappa, degenerateBaseline, judgeMetrics, mcnemarExact, wilsonCi } from "./stats.ts";
import { loadEnvFile, loadLlmConfig } from "@learnloop/agent";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const cmd = process.argv[2] ?? "help";

function selfCheck(): void {
  // stats 自检：Wilson 对已知值、κ 完全一致 = 1、McNemar 全同 = 1
  const [lo, hi] = wilsonCi(8, 10);
  if (Math.abs(lo - 0.4901) > 0.01 || Math.abs(hi - 0.9432) > 0.01) throw new Error(`wilson(8,10) = ${lo},${hi}`);
  if (cohensKappa([true, true, false], [true, true, false]) !== 1) throw new Error("kappa identical != 1");
  if (mcnemarExact([true, false, true], [true, false, true]) !== 1) throw new Error("mcnemar identical != 1");
  const m = judgeMetrics({ tp: 8, fp: 2, fn: 4, tn: 6 });
  if (Math.abs(m.precision - 0.8) > 1e-9 || Math.abs(m.recall - 2 / 3) > 1e-9) throw new Error("metrics wrong");
  console.log("stats self-check: OK");
  console.log(`  wilson(8/10)  = [${lo.toFixed(4)}, ${hi.toFixed(4)}]`);
  console.log(`  judgeMetrics(p/r/f1) = ${m.precision.toFixed(2)} / ${m.recall.toFixed(2)} / ${m.f1.toFixed(2)}`);
}

async function judgeCmd(dryRun: boolean): Promise<void> {
  const samples = buildValidationSet();
  const pos = samples.filter((s) => !s.label).length;
  console.log(`验证集: ${samples.length} 样本（${samples.length - pos} ok + ${pos} not_ok），正类 = fail\n`);

  if (dryRun) {
    // 桩：启发式假 judge（stubVerdict），验证管道与统计代码
    let tp = 0; let fp = 0; let fn = 0; let tn = 0;
    for (const s of samples) {
      const p = stubVerdict(s);
      if (!s.label && !p) tp += 1;
      else if (s.label && !p) fp += 1;
      else if (!s.label && p) fn += 1;
      else tn += 1;
    }
    const m = judgeMetrics({ tp, fp, fn, tn });
    const baseline = degenerateBaseline(samples.map((s) => s.label));
    console.log("[dry-run 桩 judge 混淆矩阵]");
    console.log(`  tp=${tp} fp=${fp} fn=${fn} tn=${tn}`);
    console.log(`  accuracy=${m.accuracy.toFixed(2)} ci=[${m.accuracyCi[0].toFixed(2)}, ${m.accuracyCi[1].toFixed(2)}]`);
    console.log(`  precision=${m.precision.toFixed(2)} recall=${m.recall.toFixed(2)} f1=${m.f1.toFixed(2)}`);
    console.log(`  退化基线(永远-pass): accuracy=${baseline.accuracy.toFixed(2)}（对照）`);
    return;
  }

  // 本地 oMLX 优先（不覆盖已存在 key），.env 为远端 fallback
  await loadEnvFile(join(process.cwd(), ".env.omlx"));
  await loadEnvFile(join(process.cwd(), ".env"));
  await loadEnvFile(join(process.cwd(), ".env.local"));
  const llm = loadLlmConfig();
  console.log(`LLM: ${llm.model} @ ${llm.baseUrl}\n`);
  const t0 = Date.now();
  const r = await runJudgeValidation(llm, samples);
  const dt = Math.round((Date.now() - t0) / 1000);

  console.log(`混淆矩阵（${dt}s）: tp=${r.confusion.tp} fp=${r.confusion.fp} fn=${r.confusion.fn} tn=${r.confusion.tn}`);
  console.log(`  accuracy = ${r.metrics.accuracy.toFixed(2)}  Wilson 95% CI [${r.metrics.accuracyCi[0].toFixed(2)}, ${r.metrics.accuracyCi[1].toFixed(2)}]`);
  console.log(`  precision(fail) = ${r.metrics.precision.toFixed(2)}   recall = ${r.metrics.recall.toFixed(2)}   f1 = ${r.metrics.f1.toFixed(2)}`);
  console.log(`  Cohen's kappa = ${r.kappa.toFixed(2)}`);
  console.log(`  退化基线(永远-pass): accuracy = ${r.degenerateBaseline.accuracy.toFixed(2)}`);
  const unavailableIds = r.unavailable > 0 ? `：${r.unavailableIds.join(", ")}` : "";
  console.log(`  unavailable: ${r.unavailable}（未计入）${unavailableIds}\n`);

  const bad = r.samples.filter((s) => !s.ok);
  if (bad.length > 0) {
    console.log(`误判 ${bad.length} 条:`);
    for (const b of bad) {
      console.log(`  ${b.id} ${b.label ? "(真:ok)" : "(真:not_ok " + (b.defect ?? "") + ")"} → 判 ${b.predicted ? "pass" : "fail"}`);
      console.log(`    feedback: ${b.feedback.slice(0, 120)}`);
    }
  } else {
    console.log("全部判定正确。");
  }
  console.log(`\n局限: 人工构造非盲标; S- 为明显缺陷, 结论限"明显缺陷检出"; prevalence 50% 不可外推 PPV。`);

  // 归档：--archive <path> 或默认 eval/archives/judge-<日期>.md，逐样本判定留仓内可查的记录
  const archiveIdx = process.argv.indexOf("--archive");
  const date = new Date().toISOString().slice(0, 10);
  const archivePath =
    archiveIdx >= 0 && process.argv[archiveIdx + 1] !== undefined
      ? process.argv[archiveIdx + 1]!
      : join("eval/archives", `judge-${date}.md`);
  const doc = buildArchiveDoc({ date, model: llm.model, result: r, samples });
  await mkdir(dirname(archivePath), { recursive: true });
  await writeFile(archivePath, doc, "utf8");
  console.log(`归档: ${archivePath}`);
}

if (cmd === "self-check") {
  selfCheck();
} else if (cmd === "judge") {
  await judgeCmd(process.argv.includes("--dry-run"));
} else {
  console.log("用法: node --experimental-strip-types eval/run.ts <self-check|judge [--dry-run]>");
}
