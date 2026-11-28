/** learnloop plan [--lines a,b]：节奏感知的今日计划（纯本地规则，不用 LLM）。 */

import { planDay } from "@learnloop/agent";
import { fail, id, optionValue, readState, type CliContext } from "../shared.ts";
import { unjudgedItems, unjudgedLine } from "../view.ts";

export async function planCommand(ctx: CliContext): Promise<void> {
  const state = await readState(ctx);
  let lines: string[] | undefined;
  if (ctx.rest.includes("--lines")) {
    const v = optionValue(ctx.rest, "--lines") ?? fail("--lines 需要线名（如 ml,eval）");
    lines = v.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const plan = planDay({
    graph: state.graph,
    states: state.states,
    mastery: state.mastery,
    interest: state.interest,
    ...(lines === undefined ? {} : { lines }),
  });

  // 判分故障的检验没落证据：排最前面，提醒重检
  const unjudged = unjudgedItems(state.unjudged);
  if (unjudged.length > 0) {
    console.log(`⚠️ 未判定 ${unjudged.length} 项（判分故障，未记证据）：`);
    for (const item of unjudged) {
      console.log(`  ${unjudgedLine(item)}（learnloop check ${id({ id: item.atomId })} 重检）`);
    }
    console.log();
  }

  console.log(`📖 今日计划（${plan.today}）`);
  if (plan.suggested.length > 0) {
    console.log(`建议线（最多 2 条）: ${plan.suggested.map((p) => p.line).join(", ")}`);
  } else {
    console.log("建议线: 无（没有 ready 或到期的四线原子）");
  }
  for (const r of plan.reasons) console.log(`理由: ${r}`);
  console.log();
  for (const p of plan.suggested) {
    console.log(`== ${p.line} ==`);
    if (p.ready.length === 0 && p.due.length === 0) {
      console.log("  （该线暂无可学/到期项）");
    }
    for (const a of p.ready) {
      console.log(`  ▶️ ${id(a)}  ${a.title}  [${a.kind}, ~${a.estimateMin}min]`);
      console.log(`     检验: ${a.check.type} — ${a.check.prompt.slice(0, 60)}…`);
    }
    for (const d of p.due) {
      console.log(`  ⏰ 复习 ${id(d.atom)}  ${d.atom.title}（已过期 ${Math.abs(d.schedule.dueInDays)} 天）`);
    }
    console.log();
  }
  if (plan.otherDue.length > 0) {
    console.log(`⏰ 其他线到期复习（不占今日线额）:`);
    for (const d of plan.otherDue) {
      console.log(`  ${id(d.atom)}  ${d.atom.title}（已过期 ${Math.abs(d.schedule.dueInDays)} 天）`);
    }
    console.log();
  }
  console.log("📌 项目仓: learnloop / llm-eval-workbench 每天至少一段真实推进");
  console.log("\n四线记录表一行（粘贴进 Interview_prep/docs/progress.md）:");
  console.log(plan.progressRow);
}
