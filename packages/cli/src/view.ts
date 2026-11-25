/** status / plan / history 的纯计算与文本组装：不碰 IO，便于单测。 */

import type { Atom, Graph, MasteryState } from "@learnloop/core";
import type { AtomMastery, DeadLetterValue, UnjudgedEntry, UnjudgedValue } from "@learnloop/durable";
import { LINE_PRIORITY, type PlanInput, lineOf, planDay, scheduleOf } from "@learnloop/agent";
import { id } from "./shared.ts";

export const STATE_ICON: Record<MasteryState, string> = {
  done: "✅",
  learning: "🔥",
  ready: "▶️",
  locked: "🔒",
};

/** learning 多久没有新证据算停滞 */
export const STALL_DAYS = 14;

const DAY_MS = 86_400_000;

/** 一条未判定项：某原子某次检验没判出来（判分故障，没落证据）。 */
export type UnjudgedItem = { readonly atomId: string; readonly entry: UnjudgedEntry };

/** 未判定项按时间倒序（最近的在前）。 */
export function unjudgedItems(unjudged: UnjudgedValue): UnjudgedItem[] {
  return Object.entries(unjudged)
    .flatMap(([atomId, entries]) => entries.map((entry) => ({ atomId, entry })))
    .sort((a, b) => (a.entry.at < b.entry.at ? 1 : a.entry.at > b.entry.at ? -1 : 0));
}

export const unjudgedLine = ({ atomId, entry }: UnjudgedItem): string =>
  `${id({ id: atomId })}  ${entry.check}  ${entry.at}  ${entry.reason}`;

/** 丢信一行（发件箱里被放弃的消息留痕）。没有丢信时返回 undefined，不占版面。 */
export function deadLetterLine(dead: DeadLetterValue): string | undefined {
  const items = dead.items;
  if (items.length === 0) return undefined;
  const latest = items[items.length - 1]!;
  const head = latest.text.split("\n")[0] ?? "";
  return items.length === 1
    ? `1 条：${head}——${latest.reason}`
    : `${items.length} 条（最近：${head}——${latest.reason}）`;
}

/** 「需要我做什么」的三项。 */
export type NeedsMe = {
  /** 今日计划建议的线（≤2 条） */
  readonly planLines: readonly string[];
  /** 到期复习按线计数，四线优先级在前 */
  readonly dueByLine: readonly (readonly [line: string, count: number])[];
  readonly dueCount: number;
  readonly unjudged: readonly UnjudgedItem[];
};

export function needsMe(input: PlanInput & { readonly unjudged: UnjudgedValue }): NeedsMe {
  const plan = planDay(input);
  // 到期复习在 planDay 里已经按「建议线 / 其他线」分好，直接复用
  const due = [...plan.suggested.flatMap((p) => p.due), ...plan.otherDue];
  const counts = new Map<string, number>();
  for (const d of due) counts.set(lineOf(d.atom), (counts.get(lineOf(d.atom)) ?? 0) + 1);
  const priority = LINE_PRIORITY as readonly string[];
  const order = [
    ...priority,
    ...[...counts.keys()].filter((line) => !priority.includes(line)).sort(),
  ];
  return {
    planLines: plan.suggested.map((p) => p.line),
    dueByLine: order.filter((line) => counts.has(line)).map((line) => [line, counts.get(line) ?? 0] as const),
    dueCount: due.length,
    unjudged: unjudgedItems(input.unjudged),
  };
}

/** 「健康概览」：计数一行，加上只在该出现时才占版面的异常。 */
export type Health = {
  readonly counts: Record<MasteryState, number>;
  /** 最近 2 条证据都是未通过的原子 */
  readonly failing: readonly Atom[];
  /** 状态 learning、最后一条证据距今超过 STALL_DAYS 天的原子 */
  readonly stalled: readonly { readonly atom: Atom; readonly days: number }[];
};

export function healthOf(
  state: { readonly graph: Graph; readonly states: ReadonlyMap<string, MasteryState>; readonly mastery: PlanInput["mastery"] },
  now = new Date(),
): Health {
  const counts = { done: 0, learning: 0, ready: 0, locked: 0 } as Record<MasteryState, number>;
  for (const s of state.states.values()) counts[s] += 1;

  const failing: Atom[] = [];
  const stalled: Health["stalled"][number][] = [];
  for (const atomId of state.graph.topoOrder) {
    const atom = state.graph.atoms.get(atomId);
    const record = state.mastery[atomId];
    if (atom === undefined || record === undefined) continue;
    const lastTwo = record.evidence.slice(-2);
    if (lastTwo.length === 2 && lastTwo.every((e) => !e.passed)) failing.push(atom);
    const lastAt = record.evidence.at(-1)?.at;
    if (record.state === "learning" && lastAt !== undefined) {
      const days = Math.floor((now.getTime() - Date.parse(lastAt)) / DAY_MS);
      if (days > STALL_DAYS) stalled.push({ atom, days });
    }
  }
  return { counts, failing, stalled };
}

/** `history <slug>` 的输出行。 */
export function historyLines(atom: Atom, record: AtomMastery | undefined, now = new Date()): string[] {
  const head = `${id(atom)}  ${atom.title}  [${atom.kind} · ${atom.check.type}]`;
  if (record === undefined || record.evidence.length === 0) return [head, "未开始（无证据）"];

  const lines = [head, `状态: ${record.state}`, ""];
  for (const e of record.evidence) {
    // note 可能是多行的原始输出（verify 的尾部），展示时压成一行
    const note = e.note?.replace(/\s+/g, " ");
    lines.push(
      [e.at.padEnd(10), e.check.padEnd(12), e.passed ? "✅ 通过  " : "❌ 未通过", note].filter(Boolean).join("  "),
    );
  }
  const schedule = scheduleOf(record, now);
  if (schedule !== undefined) {
    const when = schedule.dueInDays < 0
      ? `已过期 ${Math.abs(schedule.dueInDays)} 天`
      : `${schedule.dueInDays} 天后到期`;
    lines.push("", `复习: 第${schedule.stage + 1}轮 间隔${schedule.intervalDays}天 ease ${schedule.ease}，${when}`);
  }
  return lines;
}
