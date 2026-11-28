#!/usr/bin/env node
// 修正脚本：删除误写证据（如空白作答测试留下的假记录）。
// 用法: node scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done]
// 状态默认保持不变（历史导入是「单次通过即 done」语义，重放连续2次规则会错误降级）；
// 确需重算时用 --state 显式指定。
import { homedir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace, MasteryDoc } from "@learnloop/durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const args = process.argv.slice(2);
const [slug, at] = args;
const stateIdx = args.indexOf("--state");
const forcedState = stateIdx >= 0 ? args[stateIdx + 1] : undefined;
if (!slug || !at || (forcedState && forcedState !== "learning" && forcedState !== "done")) {
  console.error("用法: node scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done]");
  process.exit(1);
}
const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
const db = join(homedir(), ".learnloop", "learnloop.sqlite");
const session = createSession(await openNodeSqliteStorage(db));
const ws = await Workspace.open(session, BACKGROUND_CONTEXT);
const rec = (await ws.mastery())[atomId];
if (!rec) { console.error(`无 ${atomId} 记录`); process.exit(1); }
const kept = rec.evidence.filter((e) => e.at !== at);
if (kept.length === rec.evidence.length) {
  console.log("无匹配日期证据，未改动");
  process.exit(0);
}
const state = forcedState === "learning" || forcedState === "done" ? forcedState : rec.state;
// lastPassedAt 重算：取剩余证据里最后一条通过日期
const lastPass = [...kept].reverse().find((e) => e.passed);
await session.commit(async (tx) => {
  const m = await tx.doc(MasteryDoc, ws.rootConversationId);
  m[atomId] = {
    state,
    evidence: kept,
    ...(lastPass ? { lastPassedAt: lastPass.at } : {}),
  };
}, BACKGROUND_CONTEXT);
console.log(`✅ ${atomId}: 删除 ${at} 证据（${rec.evidence.length}→${kept.length} 条），状态保持 ${state}`);
await ws.close();
