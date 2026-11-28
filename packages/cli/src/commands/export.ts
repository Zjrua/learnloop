/** learnloop export --vault <dir> [--folder LearnLoop] [--today YYYY-MM-DD] [--dry-run] [--prune]
 *
 * 将原子库与 durable 掌握状态单向只读投影到 Obsidian vault。 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { EMPTY_READER, openSnapshot } from "@learnloop/durable";
import { exportObsidian } from "@learnloop/agent";
import { fail, type CliContext } from "../shared.ts";

function requireFlagValue(rest: readonly string[], flag: string): string | undefined {
  const idx = rest.indexOf(flag);
  if (idx < 0) return undefined;
  const val = rest[idx + 1];
  if (val === undefined || val.startsWith("--")) fail(`${flag} 需要一个参数`);
  return val;
}

export async function cmdExport(ctx: CliContext): Promise<void> {
  const vaultArg = requireFlagValue(ctx.rest, "--vault");
  if (vaultArg === undefined) {
    fail("缺少 --vault <dir>（示例：learnloop export --vault C:/Users/me/Documents/learnloop-vault）");
  }
  const folder = requireFlagValue(ctx.rest, "--folder");
  const today = requireFlagValue(ctx.rest, "--today");
  const dryRun = ctx.rest.includes("--dry-run");
  const prune = ctx.rest.includes("--prune");

  // 只读快照：库不存在则使用 EMPTY_READER，存在则经 openSnapshot 只读打开，真库绝不被写
  const reader = existsSync(ctx.db) ? await openSnapshot(ctx.db) : EMPTY_READER;
  try {
    const result = await exportObsidian({
      graph: ctx.graph,
      reader,
      vaultDir: resolve(vaultArg),
      contentDir: join(ctx.atomsDir, "..", "content"),
      dryRun,
      prune,
      ...(folder !== undefined ? { folder } : {}),
      ...(today !== undefined ? { today } : {}),
    });

    const prefix = result.dryRun ? "[dry-run] " : "";
    console.log(`${prefix}Obsidian 投影完成 → ${result.rootDir}`);
    console.log(
      `  状态：${result.stats.atoms} 原子（✅${result.stats.done} 🔥${result.stats.learning} ▶️${result.stats.ready} 🔒${result.stats.locked} · ⏰到期 ${result.stats.due}）`,
    );
    console.log(
      `  文件：写入 ${result.written.length} · 未变 ${result.unchanged.length} · 跳过 ${result.skipped.length}${prune || result.pruned.length > 0 ? ` · 清理 ${result.pruned.length}` : ""}`,
    );
    console.log(
      `  地图：学习地图.canvas（${result.stats.canvasNodes} 节点 / ${result.stats.canvasEdges} 边） · 面板：学习面板.base（4 视图）`,
    );
    if (result.pruned.length > 0) {
      console.log(`  已${result.dryRun ? "计划" : ""}清理孤立原子笔记：${result.pruned.join(", ")}`);
    }
    if (!result.dryRun) {
      console.log(`\n打开方式：Obsidian → Open folder as vault → ${resolve(vaultArg)}`);
    }
  } finally {
    await reader.close();
  }
}

export const exportCommand = cmdExport;
