/** learnloop status [--all]：默认按「需要我做什么 → 健康概览」两段，只列要人管的事；--all 追加全部原子。 */

import { unlocks } from "@learnloop/core";
import { id, readState, type CliContext, type ReadState } from "../shared.ts";
import { STATE_ICON, deadLetterLine, healthOf, needsMe, unjudgedLine } from "../view.ts";

/** 全部原子清单（依赖图推导），依赖与「学完解锁」关系一并标出。 */
function printAllAtoms(state: ReadState): void {
  const { graph, states } = state;
  for (const atomId of graph.topoOrder) {
    const atom = graph.atoms.get(atomId);
    const st = states.get(atomId);
    if (atom === undefined || st === undefined) continue;
    const deps = atom.deps.length > 0 ? `  ⟵ ${atom.deps.map((d) => d.replace("ka/", "")).join(", ")}` : "";
    const unlock = unlocks(graph, atomId);
    const unlockNote = unlock.length > 0 && st !== "done" ? `  → 解锁 ${unlock.map((u) => u.replace("ka/", "")).join(",")}` : "";
    console.log(`${STATE_ICON[st]} ${id(atom)}  ${atom.title}${deps}${unlockNote}`);
  }
}

export async function statusCommand(ctx: CliContext): Promise<void> {
  const state = await readState(ctx);
  const me = needsMe({ graph: state.graph, states: state.states, mastery: state.mastery, unjudged: state.unjudged });
  const health = healthOf(state);
  const row = (label: string, text: string) => `  ${label}  ${text}`;

  console.log("需要我做什么");
  console.log(row("今日计划", me.planLines.length > 0 ? `${me.planLines.join(", ")}（learnloop plan 看明细）` : "无"));
  console.log(
    row(
      "到期复习",
      me.dueByLine.length > 0
        ? `${me.dueCount} 个：${me.dueByLine.map(([line, n]) => `${line} ${n}`).join(" · ")}（learnloop review）`
        : "无",
    ),
  );
  if (me.unjudged.length === 0) {
    console.log(row("未判定  ", "无"));
  } else if (me.unjudged.length === 1) {
    const item = me.unjudged[0]!;
    console.log(row("未判定  ", `${unjudgedLine(item)}（learnloop check ${id({ id: item.atomId })} 重检）`));
  } else {
    console.log(row("未判定  ", `${me.unjudged.length} 项（learnloop check <slug> 重检）：`));
    for (const item of me.unjudged) console.log(`      ${unjudgedLine(item)}`);
  }
  // 丢信（发件箱里放弃投递的消息留痕）：daemon 送不出去 / 撤回的题在这里看得到
  const dead = deadLetterLine(state.deadLetters);
  if (dead !== undefined) console.log(row("丢信    ", dead));

  console.log("健康概览");
  const c = health.counts;
  console.log(`  ${state.graph.atoms.size} 原子 — ✅${c.done} 🔥${c.learning} ▶️${c.ready} 🔒${c.locked}`);
  if (health.failing.length > 0) {
    console.log(`  ⚠ 连续未通过 ${health.failing.length} 个：${health.failing.map(id).join("、")}`);
  }
  if (health.stalled.length > 0) {
    console.log(
      `  ⚠ learning 停滞 ${health.stalled.length} 个：${health.stalled.map((s) => `${id(s.atom)}（${s.days} 天无新证据）`).join("、")}`,
    );
  }

  if (ctx.rest.includes("--all")) {
    console.log();
    printAllAtoms(state);
  }
}
