/** learnloop candidates <list|show|check|promote>：候选原子策展 CLI（M11b）。
 *
 * 用法：
 *   learnloop candidates list
 *   learnloop candidates show <file>
 *   learnloop candidates check <file>
 *   learnloop candidates promote <file> [--atom <slug>] [--to-rows] [--dry-run] */

import { join } from "node:path";
import type { Atom } from "@learnloop/core";
import {
  listCandidateFiles,
  loadCandidateFile,
  promoteCandidates,
  resolveCandidateFilePath,
  validateCandidateBatch,
} from "@learnloop/agent";
import { fail, optionValue, type CliContext } from "../shared.ts";

const CANDIDATES_VALUE_FLAGS = new Set(["--atoms", "--db", "--atom"]);

function positionals(rest: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (CANDIDATES_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("--")) out.push(arg);
  }
  return out;
}

export type CandidatesCliResult = {
  readonly ok: boolean;
  readonly output: string;
};

const USAGE = [
  "用法:",
  "  learnloop candidates list",
  "  learnloop candidates show <file>",
  "  learnloop candidates check <file>",
  "  learnloop candidates promote <file> [--atom <slug>] [--to-rows] [--dry-run]",
].join("\n");

/** 纯逻辑执行器（供 CLI 与测试共用，不直接 process.exit）。 */
export async function runCandidatesCli(
  rest: readonly string[],
  options: {
    readonly atomsDir: string;
    readonly liveAtoms: readonly Atom[];
    readonly genAtomsPath?: string;
  },
): Promise<CandidatesCliResult> {
  const candidatesDir = join(options.atomsDir, ".candidates");
  const pos = positionals(rest);
  const sub = pos[0] ?? "list";

  if (sub === "list") {
    const files = await listCandidateFiles(candidatesDir);
    if (files.length === 0) {
      return { ok: true, output: `候选目录 ${candidatesDir} 暂无候选文件。` };
    }
    const lines = [`候选文件（${files.length} 个，目录：${candidatesDir}）：`];
    for (const f of files) {
      if (f.error !== undefined) {
        lines.push(`  ⚠️ ${f.filename} — 读取失败: ${f.error}`);
      } else {
        const src = f.source === "" ? "" : ` · 来源: ${f.source}`;
        lines.push(`  📄 ${f.filename} (${f.count} 个原子${src})`);
      }
    }
    return { ok: true, output: lines.join("\n") };
  }

  if (sub === "show") {
    const file = pos[1];
    if (file === undefined) return { ok: false, output: `缺少候选文件名。\n${USAGE}` };
    const path = resolveCandidateFilePath(candidatesDir, file);
    let batch;
    try {
      batch = await loadCandidateFile(path);
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e) };
    }
    const lines = [
      `📄 ${batch.filename}（${batch.rawAtoms.length} 个候选原子）`,
      ...(batch.source === "" ? [] : [`   来源: ${batch.source}`]),
      ...(batch.generatedAt === "" ? [] : [`   生成时间: ${batch.generatedAt}`]),
      "",
    ];
    for (let i = 0; i < batch.rawAtoms.length; i++) {
      const a = batch.rawAtoms[i] as Record<string, unknown>;
      const id = typeof a.id === "string" ? a.id : "(missing id)";
      const title = typeof a.title === "string" ? a.title : "(missing title)";
      const kind = typeof a.kind === "string" ? a.kind : "?";
      const deps = Array.isArray(a.deps) ? (a.deps as string[]).join(", ") : "";
      const tags = Array.isArray(a.tags) ? (a.tags as string[]).join(", ") : "";
      const check = typeof a.check === "object" && a.check !== null ? (a.check as Record<string, unknown>) : {};
      lines.push(`${i + 1}. ${id} — ${title} [${kind}]`);
      lines.push(`   deps: ${deps === "" ? "无" : deps} · tags: ${tags === "" ? "无" : tags}`);
      lines.push(`   check [${String(check.type ?? "?")}]: ${String(check.prompt ?? "")}`);
      if (typeof check.answer === "string" && check.answer !== "") {
        lines.push(`   answer: ${check.answer}`);
      }
    }
    return { ok: true, output: lines.join("\n") };
  }

  if (sub === "check") {
    const file = pos[1];
    if (file === undefined) return { ok: false, output: `缺少候选文件名。\n${USAGE}` };
    const path = resolveCandidateFilePath(candidatesDir, file);
    let batch;
    try {
      batch = await loadCandidateFile(path);
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e) };
    }
    const result = validateCandidateBatch(batch.rawAtoms, options.liveAtoms);
    const liveIds = new Set(options.liveAtoms.map((a) => a.id));
    const lines: string[] = [];
    if (result.ok) {
      const linkedExisting = new Set<string>();
      for (const a of result.atoms) {
        for (const d of a.deps) {
          if (liveIds.has(d)) linkedExisting.add(d);
        }
      }
      lines.push(`✅ 校验通过：${batch.filename}（${result.atoms.length} 个候选原子，全图无环）`);
      if (linkedExisting.size > 0) {
        lines.push(`   已挂接既有图谱前置：${[...linkedExisting].join(", ")}`);
      }
    } else {
      lines.push(`❌ 校验未通过：${batch.filename}`);
      for (const err of result.errors) lines.push(`   - ${err}`);
    }
    if (result.warnings.length > 0) {
      lines.push("警告：");
      for (const w of result.warnings) lines.push(`   ⚠️ ${w}`);
    }
    return { ok: result.ok, output: lines.join("\n") };
  }

  if (sub === "promote") {
    const file = pos[1];
    if (file === undefined) return { ok: false, output: `缺少候选文件名。\n${USAGE}` };
    const slug = optionValue(rest, "--atom");
    const toRows = rest.includes("--to-rows");
    const dryRun = rest.includes("--dry-run");
    const res = await promoteCandidates({
      candidatesDir,
      atomsDir: options.atomsDir,
      file,
      ...(slug === undefined ? {} : { slug }),
      toRows,
      dryRun,
      ...(options.genAtomsPath === undefined ? {} : { genAtomsPath: options.genAtomsPath }),
      liveAtoms: options.liveAtoms,
    });
    const lines: string[] = [];
    if (!res.ok) {
      lines.push("❌ 提升失败：");
      for (const err of res.errors) lines.push(`   - ${err}`);
      if (res.warnings.length > 0) {
        lines.push("警告：");
        for (const w of res.warnings) lines.push(`   ⚠️ ${w}`);
      }
      return { ok: false, output: lines.join("\n") };
    }
    if (res.warnings.length > 0) {
      for (const w of res.warnings) lines.push(`⚠️ ${w}`);
    }
    if (res.rowsSnippet !== undefined) {
      lines.push("以下片段可直接粘贴进 scripts/gen-atoms.ts 的 ROWS，然后运行 `node --experimental-strip-types scripts/gen-atoms.ts`：");
      lines.push("");
      lines.push(res.rowsSnippet);
      return { ok: true, output: lines.join("\n") };
    }
    if (res.dryRun) {
      lines.push(`🔍 [dry-run] 校验通过，将写入 ${res.written.length} 个正式原子文件：`);
      for (const p of res.written) lines.push(`   + ${p}`);
      return { ok: true, output: lines.join("\n") };
    }
    lines.push(`✅ 已写入 ${res.written.length} 个正式原子文件：`);
    for (const p of res.written) lines.push(`   + ${p}`);
    lines.push("运行 `learnloop status` 确认新原子已进入依赖图。");
    return { ok: true, output: lines.join("\n") };
  }

  return { ok: false, output: `未知子命令: ${sub}\n${USAGE}` };
}

export async function candidatesCommand(ctx: CliContext): Promise<void> {
  const res = await runCandidatesCli(ctx.rest, {
    atomsDir: ctx.atomsDir,
    liveAtoms: [...ctx.graph.atoms.values()],
  });
  if (!res.ok) fail(res.output);
  console.log(res.output);
}

export const cmdCandidates = candidatesCommand;
