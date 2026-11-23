/** learnloop review [--all]：遗忘曲线到期复习列表。 */

import { scheduleOf } from "@learnloop/agent";
import { id, readState, type CliContext } from "../shared.ts";

export async function reviewCommand(ctx: CliContext): Promise<void> {
  const { mastery, graph } = await readState(ctx);
  const dueList: string[] = [];
  const upcomingList: string[] = [];
  for (const [atomId, record] of Object.entries(mastery)) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined) continue;
    const s = scheduleOf(record);
    if (s === undefined) continue;
    const line = `⏰ ${id(atom)}  ${atom.title} — 第${s.stage + 1}轮 间隔${s.intervalDays}天 ease ${s.ease}${s.dueInDays < 0 ? `，已过期 ${Math.abs(s.dueInDays)} 天` : `，${s.dueInDays} 天后到期`}`;
    if (s.dueInDays <= 0) dueList.push(line);
    else upcomingList.push(line);
  }

  if (ctx.rest.includes("--all")) {
    console.log(`复习计划（${dueList.length} 到期 / ${upcomingList.length} 未到期）：\n`);
    for (const l of dueList) console.log(l);
    console.log();
    for (const l of upcomingList) console.log(l);
    return;
  }
  if (dueList.length === 0) {
    console.log("没有到期的复习。learnloop review --all 看全部计划。");
    return;
  }
  console.log(`到期复习（${dueList.length} 个，learnloop check <slug> 复检）：\n`);
  for (const l of dueList) console.log(l);
}
