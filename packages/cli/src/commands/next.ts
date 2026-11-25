/** learnloop next [--limit N] [--line a,b] [--minutes M]：推荐下一个可学原子。
 *  给了 --minutes 就按碎片时间挑：只列几分钟里答得完的检验（到期复习优先）。 */

import { MINUTES_PER_ITEM, planFragment, type FragmentItem } from "@learnloop/agent";
import { readyAtoms, unlocks } from "@learnloop/core";
import { fail, id, optionValue, readState, type CliContext } from "../shared.ts";

/** 「3」可以，「0」「1.5」「abc」不行。 */
const isPositiveInteger = (raw: string): boolean => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0;
};

const fragmentLine = (item: FragmentItem): readonly [string, string] => {
  if (item.why === "due") return ["⏰", `到期复习，已逾期 ${Math.abs(item.dueInDays)} 天`];
  if (item.why === "learning") return ["🔥", "学过，还差一次通过"];
  return ["▶️", `新原子，约 ${item.atom.estimateMin} 分钟能学完`];
};

export async function nextCommand(ctx: CliContext): Promise<void> {
  // 选项全部先解析、先校验：参数不对就不去开库（以前先 readState 再看 --limit，next --limit --all 打印「拓扑序前 NaN 个」）
  const { graph } = ctx;
  const limitArg = optionValue(ctx.rest, "--limit");
  if (limitArg !== undefined && !isPositiveInteger(limitArg)) fail("--limit 需要一个正整数（如 3）");
  const limit = limitArg === undefined ? 5 : Number(limitArg);

  const minutesArg = optionValue(ctx.rest, "--minutes");
  if (minutesArg !== undefined && (!Number.isFinite(Number(minutesArg)) || Number(minutesArg) <= 0)) {
    fail("--minutes 需要一个正数（如 5）");
  }
  const minutes = minutesArg === undefined ? undefined : Number(minutesArg);

  let lineFilter: string[] | undefined;
  if (ctx.rest.includes("--line")) {
    const v = optionValue(ctx.rest, "--line") ?? fail("--line 需要线名（如 ml 或 ml,eval）");
    lineFilter = v.split(",").map((s) => s.trim()).filter(Boolean);
  }

  const { states, mastery } = await readState(ctx);
  if (minutes !== undefined) {
    const plan = planFragment({ graph, states, mastery, minutes });
    console.log(`⏱️ 碎片 ${minutes} 分钟，能做 ${plan.items.length} 道：\n`);
    for (const item of plan.items) {
      const [icon, why] = fragmentLine(item);
      console.log(`${icon} ${id(item.atom)}  ${item.atom.title}  （${why}）`);
      console.log(`   检验: ${item.atom.check.type} — ${item.atom.check.prompt.slice(0, 80)}…`);
      console.log();
    }
    if (plan.items.length === 0) {
      if (minutes < MINUTES_PER_ITEM) {
        console.log(`⏱️ ${minutes} 分钟不够答一题（一题约 ${MINUTES_PER_ITEM} 分钟），至少留 ${MINUTES_PER_ITEM} 分钟。\n`);
      } else {
        console.log("眼下没有适合碎片时间做的检验。在电脑前用 learnloop plan 看今天的计划。\n");
      }
    } else {
      console.log("答完一题就记一条证据：learnloop check <slug>，或在 daemon 的通道里回「来一题」。");
    }
    return;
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
