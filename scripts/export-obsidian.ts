#!/usr/bin/env node
/** Obsidian 投影脚本（thin wrapper）：委托给 @learnloop/agent 的 exportObsidian。
 *
 * 用法：
 *   node --experimental-strip-types scripts/export-obsidian.ts --vault <dir>
 *        [--folder LearnLoop] [--atoms atoms] [--db ~/.learnloop/learnloop.sqlite]
 *        [--today YYYY-MM-DD] [--dry-run] [--prune]
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EMPTY_READER, openSnapshot } from "@learnloop/durable";
import { exportObsidian } from "@learnloop/agent";
import { loadAtoms } from "../packages/cli/src/loader.ts";

const USAGE = `把 learnloop 原子库投影成 Obsidian vault。

用法:
  node --experimental-strip-types scripts/export-obsidian.ts --vault <dir>
       [--folder LearnLoop] [--atoms atoms] [--db ~/.learnloop/learnloop.sqlite]
       [--today YYYY-MM-DD] [--dry-run] [--prune]

产物（<vault>/<folder>/ 下，默认 LearnLoop）:
  Atoms/<slug>.md      原子笔记（属性 + 前置/后继链接 + 讲义 + 证据）
  Journal/<today>.md   今日计划（已存在则跳过）
  学习面板.base        Bases 仪表盘（到期复习 / 四线总览 / 已掌握 / 待检验）
  学习地图.canvas      JSON Canvas 1.0 依赖图
  <folder>.md          索引页

说明:
  - 单向只读投影：YAML 是原子真相，SQLite 是状态真相，vault 只读生成。
  - %% ll:user:start %% 与 %% ll:user:end %% 之间的用户笔记会保留。
  - --dry-run 只计算计划不落盘；--prune 清理 Atoms/ 下已不在原子库中的孤立笔记。`;

const VALUE_FLAGS = new Set(["--vault", "--folder", "--atoms", "--db", "--today"]);

function parseArgs(argv: readonly string[]): {
  readonly vault: string;
  readonly folder: string | undefined;
  readonly atomsDir: string;
  readonly db: string;
  readonly today: string | undefined;
  readonly dryRun: boolean;
  readonly prune: boolean;
} {
  const values = new Map<string, string>();
  let dryRun = false;
  let prune = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === undefined) continue;
    if (key === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (key === "--prune") {
      prune = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} 需要一个参数`);
    values.set(key, value);
    i += 1;
  }

  const vault = values.get("--vault");
  if (vault === undefined) {
    throw new Error(
      "缺少 --vault <dir>。示例：node --experimental-strip-types scripts/export-obsidian.ts --vault C:/Users/me/Documents/learnloop-vault",
    );
  }
  const atomsArg = values.get("--atoms");
  const atomsDir =
    atomsArg !== undefined
      ? resolve(atomsArg)
      : existsSync(join(process.cwd(), "atoms"))
        ? join(process.cwd(), "atoms")
        : join(homedir(), ".learnloop", "atoms");
  const db = values.get("--db") ?? join(homedir(), ".learnloop", "learnloop.sqlite");

  return {
    vault: resolve(vault),
    folder: values.get("--folder"),
    atomsDir,
    db: resolve(db),
    today: values.get("--today"),
    dryRun,
    prune,
  };
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const opts = parseArgs(process.argv.slice(2));
  const loaded = await loadAtoms(opts.atomsDir);
  if (!loaded.ok) throw new Error(loaded.errors.join("\n"));

  const reader = existsSync(opts.db) ? await openSnapshot(opts.db) : EMPTY_READER;
  try {
    const result = await exportObsidian({
      graph: loaded.graph,
      reader,
      vaultDir: opts.vault,
      contentDir: join(opts.atomsDir, "..", "content"),
      dryRun: opts.dryRun,
      prune: opts.prune,
      ...(opts.folder !== undefined ? { folder: opts.folder } : {}),
      ...(opts.today !== undefined ? { today: opts.today } : {}),
    });

    const prefix = result.dryRun ? "[dry-run] " : "";
    console.log(`${prefix}📚 原子 ${result.stats.atoms} 篇 → ${join(result.rootDir, "Atoms")}`);
    console.log(
      `${prefix}🗺️  学习地图.canvas（${result.stats.canvasNodes} 节点 / ${result.stats.canvasEdges} 边）`,
    );
    console.log(`${prefix}📊 学习面板.base（4 视图）`);
    console.log(
      `${prefix}📅 Journal/${result.today}.md${result.skipped.includes(`Journal/${result.today}.md`) ? "（已存在，跳过）" : "（新建）"}`,
    );
    console.log(
      `${prefix}📦 写入 ${result.written.length} · 未变 ${result.unchanged.length} · 跳过 ${result.skipped.length} · 清理 ${result.pruned.length}`,
    );
    if (!result.dryRun) {
      console.log(`\n打开方式：Obsidian → Open folder as vault → ${opts.vault}`);
    }
  } finally {
    await reader.close();
  }
}

main().catch((error: unknown) => {
  console.error(`错误: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
