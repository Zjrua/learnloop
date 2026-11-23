/** learnloop next [--limit N] [--line a,b]：推荐下一个可学原子（拓扑序）。 */

import { readyAtoms, unlocks } from "@learnloop/core";
import { fail, id, optionValue, readState, type CliContext } from "../shared.ts";

export async function nextCommand(ctx: CliContext): Promise<void> {
  const { graph } = ctx;
  const { states } = await readState(ctx);
  const limitArg = optionValue(ctx.rest, "--limit");
  const limit = limitArg === undefined ? 5 : Number(limitArg);
  let lineFilter: string[] | undefined;
  if (ctx.rest.includes("--line")) {
    const v = optionValue(ctx.rest, "--line") ?? fail("--line 需要线名（如 ml 或 ml,eval）");
    lineFilter = v.split(",").map((s) => s.trim()).filter(Boolean);
  }

  let ready = readyAtoms(graph, states);
  const filter = lineFilter;
  if (filter !== undefined) {
    ready = ready.filter((a) => filter.includes(a.tags[0] ?? "misc"));
    if (ready.length === 0) {
      console.log(`线 ${filter.join(",")} 没有 ready 原子（learnloop status 查看全部）。`);
      return;
    }
  }
  if (ready.length === 0) {
    console.log("没有 ready 状态的原子——先完成 learning 中的，或补充原子库。");
    return;
  }
  console.log(`可学（ready，拓扑序前 ${limit} 个${filter !== undefined ? `，线: ${filter.join(",")}` : ""}）：\n`);
  for (const a of ready.slice(0, limit)) {
    console.log(`▶️ ${id(a)}  ${a.title}  [${a.kind}, ~${a.estimateMin}min]`);
    console.log(`   检验: ${a.check.type} — ${a.check.prompt}`);
    const ul = unlocks(graph, a.id);
    if (ul.length > 0) console.log(`   学完解锁: ${ul.map((u) => u.replace("ka/", "")).join(", ")}`);
    console.log();
  }
}
