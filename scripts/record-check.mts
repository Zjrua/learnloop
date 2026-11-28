#!/usr/bin/env node
// 把一条外部检验结果写进 durable 证据链（cron / 会话外评分场景用）。
// 用法: node scripts/record-check.mts <slug> <pass|fail> [note]
// 行为: recordEvidence（按原子自身 check 类型）→ 打印新状态与证据数。
//   通过不影响 done 判定语义：连续 2 次同类型通过仍由 recordEvidence 自动推进。
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace } from "@learnloop/durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadAtoms } from "../packages/cli/src/loader.ts";

const [slug, verdict, ...noteParts] = process.argv.slice(2);
if (!slug || (verdict !== "pass" && verdict !== "fail")) {
  console.error("用法: node scripts/record-check.mts <slug> <pass|fail> [note]");
  process.exit(1);
}
const passed = verdict === "pass";
const note = noteParts.join(" ") || undefined;

const loaded = await loadAtoms(fileURLToPath(new URL("../atoms", import.meta.url)));
if (!loaded.ok) {
  console.error(loaded.errors.join("\n"));
  process.exit(1);
}
const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
const atom = loaded.graph.atoms.get(atomId);
if (!atom) {
  console.error(`未知原子: ${atomId}`);
  process.exit(1);
}

const db = join(homedir(), ".learnloop", "learnloop.sqlite");
const session = createSession(await openNodeSqliteStorage(db));
const ws = await Workspace.open(session, BACKGROUND_CONTEXT);
await ws.recordEvidence(atom.id, atom.check.type, passed, note);
const rec = (await ws.mastery())[atom.id]!;
console.log(
  `✅ 已记录 ${atom.id} ${verdict}${note ? `（${note}）` : ""} — 证据 ${rec.evidence.length} 条，当前状态: ${rec.state}`,
);
await ws.close();
