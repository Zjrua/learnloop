#!/usr/bin/env node
// 修正脚本：删除误写证据（如空白作答测试留下的假记录），经单写者入口转发。
// 用法: node --experimental-strip-types scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done] [--db <sqlite>]
// 状态默认保持不变（历史导入是「单次通过即 done」语义，重放连续2次规则会错误降级）；
// 确需重算时用 --state 显式指定。
import { homedir } from "node:os";
import { join } from "node:path";
import { openWritableWorkspace } from "@learnloop/durable";

const rawArgs = process.argv.slice(2);
let forcedState: "learning" | "done" | undefined;
let db = join(homedir(), ".learnloop", "learnloop.sqlite");
const positionals: string[] = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]!;
  if (arg === "--state") {
    const val = rawArgs[++i];
    if (val !== "learning" && val !== "done") {
      console.error("用法: node --experimental-strip-types scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done] [--db <sqlite>]");
      process.exit(1);
    }
    forcedState = val;
    continue;
  }
  if (arg === "--db") {
    const val = rawArgs[++i];
    if (!val) {
      console.error("--db 需要一个路径参数");
      process.exit(1);
    }
    db = val;
    continue;
  }
  positionals.push(arg);
}

const [slug, at] = positionals;
if (!slug || !at) {
  console.error("用法: node --experimental-strip-types scripts/remove-evidence.mts <slug> <ISO日期> [--state learning|done] [--db <sqlite>]");
  process.exit(1);
}
const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
const ws = await openWritableWorkspace(db);
try {
  const result = await ws.removeEvidence(atomId, at, forcedState);
  if (result === undefined) {
    console.error(`无 ${atomId} 记录`);
    process.exit(1);
  }
  if (result.before === result.after) {
    console.log("无匹配日期证据，未改动");
    process.exit(0);
  }
  console.log(`✅ ${atomId}: 删除 ${at} 证据（${result.before}→${result.after} 条），状态保持 ${result.state}`);
} finally {
  await ws.close();
}
