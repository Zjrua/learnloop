#!/usr/bin/env node
/** learnloop CLI — status / next / study / check / review / plan / history / settle / import-done / rhythm / daemon。
 *
 * 这里只做全局参数解析（--atoms / --db）、原子库加载和命令分发；各命令实现在 commands/。
 *
 * 用法：
 *   learnloop <cmd> [...] [--atoms <dir>] [--db <sqlite>]
 */

import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { loadAtoms } from "./loader.ts";
import { type CliContext, fail, parseValueOption } from "./shared.ts";
import { nextCommand } from "./commands/next.ts";
import { statusCommand } from "./commands/status.ts";
import { reviewCommand } from "./commands/review.ts";
import { planCommand } from "./commands/plan.ts";
import { historyCommand } from "./commands/history.ts";
import { checkCommand, studyCommand } from "./commands/study.ts";
import { settleCommand } from "./commands/settle.ts";
import { importDoneCommand } from "./commands/import-done.ts";
import { rhythmCommand } from "./commands/rhythm.ts";
import { daemonCommand } from "./commands/daemon.ts";

function defaultWorkspace(): { atomsDir: string; db: string } {
  const root = join(homedir(), ".learnloop");
  // cwd 下有 atoms/ 就优先（仓内免 --atoms），否则回退全局目录
  const localAtoms = join(process.cwd(), "atoms");
  const atomsDir = existsSync(localAtoms) ? localAtoms : join(root, "atoms");
  return { atomsDir, db: join(root, "learnloop.sqlite") };
}

const HELP = `learnloop — 非线性学习闭环 Agent

用法:
  learnloop status [--all]      需要我做什么 → 健康概览（只列要人管的事；--all 追加全部原子）
  learnloop next [--limit N] [--line a,b] [--minutes M]
                                推荐下一个可学原子；给了 --minutes 就按碎片时间挑几道答得完的题
  learnloop history <slug>      单个原子的证据链与复习调度
  learnloop study <slug>        进入陪学对话（/hint 要提示 · /check 检验 · /quit 退出）
  learnloop check <slug> [--voice <音频文件>]
                                直接执行该原子的检验；--voice 用一段语音作答（需要 DEEPSEEK_API_KEY）
  learnloop review [--all]      遗忘曲线到期复习列表
  learnloop plan [--lines a,b]  今日计划（节奏感知：≤2 线 + 到期复习 + 未判定项 + 记录表行）
  learnloop rhythm [--mode observe|auto] [--quiet 23-8] [--cap N]
                                主动触达的节奏与影子决策日志（默认 observe：按 auto 的规则推演并记录，不真推）
  learnloop daemon [--channel cli|feishu] [--mode observe|auto]
                                常驻的 Router-Worker：聊天通道里做题、陪学讲解、问答、丢链接；到期时主动找人
  learnloop settle [slug]       把 done 原子沉淀为教材（无 slug = 全部）
  learnloop import-done [--manifest <file>]  按 imports.yaml 把历史进度导入为 done 证据
  learnloop help

选项:
  --atoms <dir>   原子目录（默认：cwd 下的 ./atoms，不存在则 ~/.learnloop/atoms）
  --db <sqlite>   durable 数据库（默认 ~/.learnloop/learnloop.sqlite；纯读命令只读不改）

环境:
  .env.omlx / .env / .env.local  LEARNLOOP_BASE_URL / LEARNLOOP_API_KEY /
                                 LEARNLOOP_MODEL（study/check/settle/daemon 需要）
  DEEPSEEK_API_KEY               语音作答与联网问答（可选；没有就不开）`;

const COMMANDS: Record<string, (ctx: CliContext) => Promise<void>> = {
  status: statusCommand,
  next: nextCommand,
  history: historyCommand,
  study: studyCommand,
  check: checkCommand,
  review: reviewCommand,
  plan: planCommand,
  rhythm: rhythmCommand,
  daemon: daemonCommand,
  settle: settleCommand,
  "import-done": importDoneCommand,
};

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === undefined || cmd === "help" || cmd === "--help") {
    console.log(HELP);
    return;
  }
  const run = COMMANDS[cmd];
  if (run === undefined) fail(`未知命令: ${cmd}（可用: ${Object.keys(COMMANDS).join(" / ")} / help）`);

  const ws = defaultWorkspace();
  let atomsDir = ws.atomsDir;
  let db = ws.db;
  const atomsOpt = parseValueOption(rest, "--atoms");
  if (atomsOpt.kind === "empty") fail("--atoms 需要一个目录参数");
  if (atomsOpt.kind === "value") atomsDir = atomsOpt.value;
  const dbOpt = parseValueOption(rest, "--db");
  if (dbOpt.kind === "empty") fail("--db 需要一个路径参数");
  if (dbOpt.kind === "value") db = dbOpt.value;

  const loaded = await loadAtoms(atomsDir);
  if (!loaded.ok) fail(loaded.errors.join("\n  "));

  await run({ rest, atomsDir, db, graph: loaded.graph });
}

main().catch((e) => fail((e as Error).message));
