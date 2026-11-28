/** status / plan / history 的纯计算与文本组装：不碰 IO，便于单测。 */

import type { Atom, Graph, MasteryState } from "@learnloop/core";
import type {
  AtomMastery,
  InterestValue,
  MasteryValue,
  RhythmValue,
  UnjudgedEntry,
  UnjudgedValue,
  WeaknessSignal,
} from "@learnloop/durable";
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

/** 「需要我做什么」的三项（可选附带盲区信号与高频标签）。 */
export type NeedsMe = {
  /** 今日计划建议的线（≤2 条） */
  readonly planLines: readonly string[];
  /** 到期复习按线计数，四线优先级在前 */
  readonly dueByLine: readonly (readonly [line: string, count: number])[];
  readonly dueCount: number;
  readonly unjudged: readonly UnjudgedItem[];
  /** 未解决的盲区信号（按时间倒序；未传 interest 时为空数组） */
  readonly weaknesses: readonly WeaknessSignal[];
  /** 权重 > 0 的高频关注/薄弱标签（按权重降序；未传 interest 时为空数组） */
  readonly topWeakTags: readonly (readonly [tag: string, weight: number])[];
};

export type InterestSummary = {
  /** 未解决的盲区信号（按时间倒序，最近的在前） */
  readonly openSignals: readonly WeaknessSignal[];
  /** 权重 > 0 的标签按权重降序 */
  readonly topTags: readonly (readonly [tag: string, weight: number])[];
};

export function interestSummary(interest: InterestValue | undefined, maxTags = 5): InterestSummary {
  if (interest === undefined) return { openSignals: [], topTags: [] };
  const openSignals = interest.weaknessSignals
    .filter((s) => s.status === "open")
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const topTags = Object.entries(interest.tagWeights)
    .filter(([, v]) => v.weight > 0)
    .sort(([, a], [, b]) =>
      b.weight !== a.weight ? b.weight - a.weight : a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
    )
    .slice(0, maxTags)
    .map(([tag, v]) => [tag, v.weight] as const);
  return { openSignals, topTags };
}

export function formatInterestLines(
  interest: InterestValue | undefined,
  options: { readonly maxSignals?: number; readonly maxTags?: number } = {},
): string[] {
  const { openSignals, topTags } = interestSummary(interest, options.maxTags ?? 5);
  const maxSignals = options.maxSignals ?? 5;
  const lines: string[] = [];
  if (topTags.length > 0) {
    lines.push(`  高频薄弱标签:     ${topTags.map(([tag, w]) => `${tag}(${w})`).join(" · ")}`);
  }
  if (openSignals.length > 0) {
    lines.push(`  待巩固盲区 (${openSignals.length}):`);
    for (const sig of openSignals.slice(0, maxSignals)) {
      const target = sig.relatedAtomId === undefined ? "" : `[${id({ id: sig.relatedAtomId })}] `;
      lines.push(`    - ${target}${sig.summary}（${sig.source}）`);
    }
  }
  return lines;
}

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
  const interest = interestSummary(input.interest);
  return {
    planLines: plan.suggested.map((p) => p.line),
    dueByLine: order.filter((line) => counts.has(line)).map((line) => [line, counts.get(line) ?? 0] as const),
    dueCount: due.length,
    unjudged: unjudgedItems(input.unjudged),
    weaknesses: interest.openSignals,
    topWeakTags: interest.topTags,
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

/** `learnloop rhythm` 的转化与运行指标（为 observe → auto 切换提供客观依据）。 */
export type RhythmMetrics = {
  /** 已送达且已结清的主动推送里，学生实际作答的比例（不含 undelivered 与等回答中） */
  readonly pushAnswered: number;
  readonly pushSettled: number;
  readonly pushResponseRate: number | undefined;
  /** 已进入遗忘曲线复习队列的原子里，当前未逾期的比例 */
  readonly reviewOnTime: number;
  readonly reviewScheduled: number;
  readonly reviewDue: number;
  readonly reviewOnTimeRate: number | undefined;
  /** learning → done 平均天数（仅统计经 ≥2 条证据跨天闭环转 done 的原子，排除单条历史导入） */
  readonly avgDaysToDone: number | undefined;
  readonly doneSamples: number;
};

export function rhythmMetrics(mastery: MasteryValue, rhythm: RhythmValue, now = new Date()): RhythmMetrics {
  let pushAnswered = 0;
  let pushSettled = 0;
  for (const p of rhythm.pushes) {
    if (p.outcome === "answered") {
      pushAnswered += 1;
      pushSettled += 1;
    } else if (p.outcome === "ignored" || p.outcome === "stopped") {
      pushSettled += 1;
    }
  }

  let reviewScheduled = 0;
  let reviewDue = 0;
  const daysToDone: number[] = [];

  for (const record of Object.values(mastery)) {
    const s = scheduleOf(record, now);
    if (s !== undefined) {
      reviewScheduled += 1;
      if (s.dueInDays <= 0) reviewDue += 1;
    }

    if (record.state !== "done" || record.evidence.length < 2) continue;
    const firstAt = Date.parse(record.evidence[0]!.at);
    if (!Number.isFinite(firstAt)) continue;
    let doneAtStr: string | undefined;
    for (let i = 1; i < record.evidence.length; i++) {
      const prev = record.evidence[i - 1]!;
      const curr = record.evidence[i]!;
      if (prev.passed && curr.passed && prev.check === curr.check && prev.at !== curr.at) {
        doneAtStr = curr.at;
        break;
      }
    }
    doneAtStr ??= record.lastPassedAt;
    const doneAt = doneAtStr === undefined ? Number.NaN : Date.parse(doneAtStr);
    if (!Number.isFinite(doneAt)) continue;
    daysToDone.push(Math.max(0, Math.round((doneAt - firstAt) / DAY_MS)));
  }

  const reviewOnTime = reviewScheduled - reviewDue;
  const avgDaysToDone =
    daysToDone.length > 0
      ? Math.round((daysToDone.reduce((a, b) => a + b, 0) / daysToDone.length) * 10) / 10
      : undefined;

  return {
    pushAnswered,
    pushSettled,
    pushResponseRate: pushSettled > 0 ? pushAnswered / pushSettled : undefined,
    reviewOnTime,
    reviewScheduled,
    reviewDue,
    reviewOnTimeRate: reviewScheduled > 0 ? reviewOnTime / reviewScheduled : undefined,
    avgDaysToDone,
    doneSamples: daysToDone.length,
  };
}

const pct = (rate: number): string => `${Math.round(rate * 100)}%`;

export function formatRhythmMetrics(m: RhythmMetrics, interest?: InterestValue): string[] {
  const pushLine =
    m.pushResponseRate === undefined
      ? "  推送响应率:       暂无（尚无已送达并结清的主动推送）"
      : `  推送响应率:       ${pct(m.pushResponseRate)}（${m.pushAnswered}/${m.pushSettled} 已答，不含未送达）`;
  const reviewLine =
    m.reviewOnTimeRate === undefined
      ? "  到期复习按时率:   暂无（尚无进入复习计划的原子）"
      : `  到期复习按时率:   ${pct(m.reviewOnTimeRate)}（${m.reviewOnTime}/${m.reviewScheduled} 未逾期，${m.reviewDue} 个到期）`;
  const doneLine =
    m.avgDaysToDone === undefined
      ? "  learning → done:  暂无（尚无经 ≥2 次跨天检验转 done 的原子）"
      : `  learning → done:  平均 ${m.avgDaysToDone} 天（基于 ${m.doneSamples} 个闭环转 done 原子）`;
  return [pushLine, reviewLine, doneLine, ...formatInterestLines(interest)];
}
