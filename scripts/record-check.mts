#!/usr/bin/env node
// 把一条外部检验结果写进 durable 证据链（cron / 会话外评分场景用），经单写者入口转发并受 observe/auto 门禁与三态约束。
// 用法:
//   node --experimental-strip-types scripts/record-check.mts <slug> <pass|fail|unavailable> [note...]
//     [--mode observe|auto] [--reason no_model|model_error|nothing_to_answer|faulted] [--db <sqlite>] [--atoms <dir>]
// 默认 --mode observe（只打印本将写入的内容，不落库）；确认无误后加 --mode auto 真正写入。
// unavailable 不会污染证据链，只记入 UnjudgedDoc；pass/fail 走 recordEvidence（跨天连续 2 次同类型通过 → done）。

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Atom, UnavailableReason, Verdict } from "@learnloop/core";
import { openWritableWorkspace, type ProactiveMode, type WorkspaceClient } from "@learnloop/durable";
import { loadAtoms } from "../packages/cli/src/loader.ts";

export const UNAVAILABLE_REASONS: readonly UnavailableReason[] = [
  "no_model",
  "model_error",
  "nothing_to_answer",
  "faulted",
];

export type RecordCheckArgs = {
  readonly slug: string;
  readonly verdict: Verdict;
  readonly note?: string;
  readonly mode: ProactiveMode;
  readonly reason: UnavailableReason;
  readonly db: string;
  readonly atomsDir: string;
};

const USAGE =
  "用法: node --experimental-strip-types scripts/record-check.mts <slug> <pass|fail|unavailable> [note...] [--mode observe|auto] [--reason no_model|model_error|nothing_to_answer|faulted] [--db <sqlite>] [--atoms <dir>]";

export function parseRecordCheckArgs(
  argv: readonly string[],
  defaults?: { readonly db?: string; readonly atomsDir?: string },
): RecordCheckArgs {
  let mode: ProactiveMode = "observe";
  let reason: UnavailableReason = "faulted";
  let db = defaults?.db ?? join(homedir(), ".learnloop", "learnloop.sqlite");
  let atomsDir = defaults?.atomsDir ?? fileURLToPath(new URL("../atoms", import.meta.url));
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      const val = argv[++i];
      if (val !== "observe" && val !== "auto") throw new Error(`--mode 只能是 observe 或 auto（收到: ${val ?? ""}）`);
      mode = val;
      continue;
    }
    if (arg === "--reason") {
      const val = argv[++i];
      if (val === undefined || !(UNAVAILABLE_REASONS as readonly string[]).includes(val)) {
        throw new Error(`--reason 必须是 ${UNAVAILABLE_REASONS.join(" | ")}（收到: ${val ?? ""}）`);
      }
      reason = val as UnavailableReason;
      continue;
    }
    if (arg === "--db") {
      const val = argv[++i];
      if (!val) throw new Error("--db 需要一个路径参数");
      db = val;
      continue;
    }
    if (arg === "--atoms") {
      const val = argv[++i];
      if (!val) throw new Error("--atoms 需要一个目录参数");
      atomsDir = val;
      continue;
    }
    positionals.push(arg);
  }

  const [slug, verdict, ...noteParts] = positionals;
  if (!slug || (verdict !== "pass" && verdict !== "fail" && verdict !== "unavailable")) {
    throw new Error(USAGE);
  }
  const note = noteParts.join(" ").trim() || undefined;
  return {
    slug,
    verdict,
    ...(note === undefined ? {} : { note }),
    mode,
    reason,
    db,
    atomsDir,
  };
}

export async function executeRecordCheck(
  args: RecordCheckArgs,
  atom: Atom,
  openWs: (db: string) => Promise<WorkspaceClient> = openWritableWorkspace,
): Promise<string> {
  if (args.mode === "observe") {
    if (args.verdict === "unavailable") {
      return `👀 [observe] 本将登记未判定 ${atom.id}（${atom.check.type} · reason=${args.reason}${args.note ? ` · ${args.note}` : ""}），未写库；加 --mode auto 执行写入`;
    }
    return `👀 [observe] 本将记录 ${atom.id} ${args.verdict}${args.note ? `（${args.note}）` : ""}（${atom.check.type}），未写库；加 --mode auto 执行写入`;
  }

  const ws = await openWs(args.db);
  try {
    if (args.verdict === "unavailable") {
      const detail = args.note ?? "外部判分不可用";
      await ws.recordUnjudged(atom.id, atom.check.type, args.reason, detail);
      return `⚠️ 已登记未判定 ${atom.id}（${atom.check.type} · reason=${args.reason} · ${detail}）— 证据链未改动`;
    }
    await ws.recordEvidence(atom.id, atom.check.type, args.verdict === "pass", args.note);
    const rec = (await ws.mastery())[atom.id]!;
    return `✅ 已记录 ${atom.id} ${args.verdict}${args.note ? `（${args.note}）` : ""} — 证据 ${rec.evidence.length} 条，当前状态: ${rec.state}`;
  } finally {
    await ws.close();
  }
}

async function main(): Promise<void> {
  const args = parseRecordCheckArgs(process.argv.slice(2));
  const loaded = await loadAtoms(args.atomsDir);
  if (!loaded.ok) {
    console.error(loaded.errors.join("\n"));
    process.exit(1);
  }
  const atomId = args.slug.startsWith("ka/") ? args.slug : `ka/${args.slug}`;
  const atom = loaded.graph.atoms.get(atomId);
  if (!atom) {
    console.error(`未知原子: ${atomId}`);
    process.exit(1);
  }
  console.log(await executeRecordCheck(args, atom));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
