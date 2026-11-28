/** 每日计划：纯本地确定性调度（不依赖 LLM）。
 *
 * 节奏规则来自 Interview_prep docs/learning-plan.md（四线并行基础轮）：
 *  - 每天最多 2 条线；同一条线连续推进，学完当前段再换
 *  - ml 是 llm-arch 的前置，ml 铺够之前 arch 只小步跟进 → 补线优先级 ml > agent > eval > arch
 *  - 当天没碰的线记 —，不补课不追赶（防弃坑优先于推进速度）
 *  - 项目仓（learnloop / llm-eval-workbench）每天至少一段真实推进
 *
 * 线名约定：原子的首个 tag（scripts/gen-atoms.ts 生成时保证；既有原子为 lc）。
 * leetcode（lc 线）与项目仓不在四线内，只提示到期复习。
 */

import { localDate, readyAtoms, type Atom, type Graph, type MasteryState } from "@learnloop/core";
import type { InterestValue, MasteryValue } from "@learnloop/durable";
import { scheduleOf, type ReviewSchedule } from "./review.ts";

/** 四线记录表的列序（progress.md 的表头顺序，与线 tag 名有一处不同：llm-arch vs arch） */
export const PROGRESS_COLUMNS = ["ml", "llm-arch", "agent", "eval"] as const;
/** 补线优先级：ml 是其余线的地基，arch 依赖 ml 铺垫故排最后 */
export const LINE_PRIORITY = ["ml", "agent", "eval", "arch"] as const;

export const lineOf = (atom: Atom): string => atom.tags[0] ?? "misc";

export type DueItem = { readonly atom: Atom; readonly schedule: ReviewSchedule };

export type LinePlan = {
  readonly line: string;
  /** 该线拓扑序前 2 个 ready 原子 */
  readonly ready: readonly Atom[];
  readonly due: readonly DueItem[];
};

export type DailyPlan = {
  readonly today: string;
  /** 建议的 ≤2 条线及其内容 */
  readonly suggested: readonly LinePlan[];
  /** 非建议线的到期复习（lc / 未选线），不占用今日线额 */
  readonly otherDue: readonly DueItem[];
  readonly reasons: readonly string[];
  /** 可直接粘贴进 Interview_prep docs/progress.md 四线记录表的一行 */
  readonly progressRow: string;
};

export type PlanInput = {
  readonly graph: Graph;
  readonly states: ReadonlyMap<string, MasteryState>;
  readonly mastery: MasteryValue;
  /** 覆盖日期（YYYY-MM-DD），测试用；默认今天 */
  readonly today?: string;
  /** 显式指定今日线（--lines），优先于自动推导 */
  readonly lines?: readonly string[];
  /** 兴趣/盲区信号（InterestDoc）：可选；传入时优先推荐未解决盲区及高权重标签对应的原子 */
  readonly interest?: InterestValue;
};

/** 收集未解决盲区信号直接关联的原子的 id 集合。 */
function openWeakAtomIds(interest: InterestValue | undefined): Set<string> {
  const out = new Set<string>();
  if (interest === undefined) return out;
  for (const sig of interest.weaknessSignals) {
    if (sig.status === "open" && sig.relatedAtomId !== undefined) {
      out.add(sig.relatedAtomId);
    }
  }
  return out;
}

/** 原子命中的正向兴趣/盲区标签总权重。 */
function interestTagScore(atom: Atom, interest: InterestValue | undefined): number {
  if (interest === undefined) return 0;
  let score = 0;
  for (const tag of atom.tags) {
    const w = interest.tagWeights[tag]?.weight;
    if (w !== undefined && w > 0) score += w;
  }
  return score;
}

/** interest 是否包含任何有效的盲区或正权重标签（无信号时保持原排序完全不变）。 */
function hasActiveInterest(interest: InterestValue | undefined, openWeak: ReadonlySet<string>): boolean {
  if (interest === undefined) return false;
  if (openWeak.size > 0) return true;
  return Object.values(interest.tagWeights).some((w) => w.weight > 0);
}

const dayDiff = (a: string, b: string): number =>
  Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000);

/** 各线最近一次有证据的日期（通过或失败都算「在推进」）。 */
function lastActiveByLine(mastery: MasteryValue, graph: Graph): Map<string, string> {
  const out = new Map<string, string>();
  for (const [atomId, record] of Object.entries(mastery)) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined) continue;
    const last = record.evidence.at(-1);
    if (last === undefined) continue;
    const line = lineOf(atom);
    const prev = out.get(line);
    if (prev === undefined || last.at > prev) out.set(line, last.at);
  }
  return out;
}

export function planDay(input: PlanInput): DailyPlan {
  const today = input.today ?? localDate();
  const reasons: string[] = [];

  // 到期复习按线分组
  const dueByLine = new Map<string, DueItem[]>();
  for (const [atomId, record] of Object.entries(input.mastery)) {
    const atom = input.graph.atoms.get(atomId);
    if (atom === undefined) continue;
    const s = scheduleOf(record, new Date(today));
    if (s === undefined || s.dueInDays > 0) continue;
    const line = lineOf(atom);
    const arr = dueByLine.get(line) ?? [];
    arr.push({ atom, schedule: s });
    dueByLine.set(line, arr);
  }

  // ready 原子按线分组（只看四线）
  const readyByLine = new Map<string, Atom[]>();
  for (const a of readyAtoms(input.graph, input.states)) {
    const line = lineOf(a);
    if (!(LINE_PRIORITY as readonly string[]).includes(line)) continue;
    const arr = readyByLine.get(line) ?? [];
    arr.push(a);
    readyByLine.set(line, arr);
  }

  // 建议线：显式指定 > 延续昨日活跃 > 按优先级补足 2 条
  let picked: string[] = [];
  if (input.lines !== undefined && input.lines.length > 0) {
    picked = input.lines.map((l) => (l === "llm-arch" ? "arch" : l));
    reasons.push(`指定线：${picked.join(", ")}`);
  } else {
    const lastActive = lastActiveByLine(input.mastery, input.graph);
    const active = [...lastActive.entries()]
      .filter(([line, at]) => (LINE_PRIORITY as readonly string[]).includes(line) && dayDiff(today, at) <= 1)
      .sort(([, a], [, b]) => (a < b ? 1 : -1))
      .map(([line]) => line);
    if (active.length > 0) {
      picked = active.slice(0, 2);
      reasons.push(`延续活跃线（昨日/今日有证据）：${picked.join(", ")}`);
    }
    for (const line of LINE_PRIORITY) {
      if (picked.length >= 2) break;
      if (picked.includes(line)) continue;
      if ((readyByLine.get(line)?.length ?? 0) === 0 && (dueByLine.get(line)?.length ?? 0) === 0) continue;
      picked.push(line);
    }
    if (reasons.length === 0) {
      reasons.push("无近期活跃线，按优先级（ml > agent > eval > arch）补足至 2 条");
    }
  }

  const openWeak = openWeakAtomIds(input.interest);
  const boostInterest = hasActiveInterest(input.interest, openWeak);
  const rankByInterest = (a: Atom, b: Atom): number => {
    const wa = openWeak.has(a.id) ? 1 : 0;
    const wb = openWeak.has(b.id) ? 1 : 0;
    if (wa !== wb) return wb - wa;
    const sa = interestTagScore(a, input.interest);
    const sb = interestTagScore(b, input.interest);
    return sb - sa;
  };

  const suggested: LinePlan[] = picked.map((line) => {
    const lineReady = [...(readyByLine.get(line) ?? [])];
    const lineDue = [...(dueByLine.get(line) ?? [])];
    if (boostInterest) {
      lineReady.sort(rankByInterest);
      lineDue.sort((a, b) => rankByInterest(a.atom, b.atom));
    }
    return {
      line,
      ready: lineReady.slice(0, 2),
      due: lineDue,
    };
  });

  const otherDue = [...dueByLine.entries()]
    .filter(([line]) => !picked.includes(line))
    .flatMap(([, items]) => items);

  // progress.md 四线记录表一行：未建议的线记 —（不补课不追赶）
  const cell = (line: string): string => {
    const tag = line === "llm-arch" ? "arch" : line;
    if (!picked.includes(tag)) return "—";
    const plan = suggested.find((p) => p.line === tag);
    if (plan === undefined) return "—";
    const items = [
      ...plan.ready.map((a) => a.id.replace("ka/", "")),
      ...plan.due.map((d) => `复习 ${d.atom.id.replace("ka/", "")}`),
    ];
    return items.length > 0 ? items.join("；") : "—";
  };
  const progressRow = `| ${today} | ${cell("ml")} | ${cell("llm-arch")} | ${cell("agent")} | ${cell("eval")} |`;

  return { today, suggested, otherDue, reasons, progressRow };
}

/** 一道碎片题大约要几分钟（读题、口头或文字作答、看反馈） */
export const MINUTES_PER_ITEM = 3;

/** 这个原子的检验能不能在碎片里作答：quiz / feynman 几句话就能答；
 *  code-problem 要在电脑前，derivation 要动手推导。 */
export const answerableInFragment = (atom: Atom): boolean =>
  atom.check.type === "quiz" || atom.check.type === "feynman";

export type FragmentItem =
  | { readonly atom: Atom; readonly why: "due"; readonly dueInDays: number }
  | { readonly atom: Atom; readonly why: "learning" }
  | { readonly atom: Atom; readonly why: "ready" };

export type FragmentPlan = {
  readonly minutes: number;
  readonly items: readonly FragmentItem[];
};

/** 碎片时间（几分钟）里做什么：只挑答得完的检验，按「最该做」排序。
 *
 *  候选顺序：到期复习（最逾期的在前）→ 学过但还没通过的 → 窄到能在碎片里学完的新原子（最短的在前）。
 *  条数上限 = 分钟数 / 每题分钟数。宏观上今天学哪条线仍由 planDay 决定，这里只在已到期的
 *  复习和已开始的学习里挑，不打乱四线节奏。 */
export function planFragment(input: PlanInput & { readonly minutes: number }): FragmentPlan {
  const cap = Math.max(1, Math.floor(input.minutes / MINUTES_PER_ITEM));
  const now = new Date(input.today ?? localDate());
  const due: Extract<FragmentItem, { why: "due" }>[] = [];
  const learning: Extract<FragmentItem, { why: "learning" }>[] = [];
  const ready: Extract<FragmentItem, { why: "ready" }>[] = [];

  for (const atomId of input.graph.topoOrder) {
    const atom = input.graph.atoms.get(atomId);
    if (atom === undefined || !answerableInFragment(atom)) continue;
    const record = input.mastery[atomId];
    if (record !== undefined && record.evidence.length > 0) {
      const s = scheduleOf(record, now);
      if (s !== undefined) {
        // 通过过的：按遗忘曲线走，到期才复习
        if (s.dueInDays <= 0) due.push({ atom, why: "due", dueInDays: s.dueInDays });
        continue;
      }
      if (record.state === "learning") learning.push({ atom, why: "learning" });
      continue;
    }
    // 没学过的：只有窄到能在碎片里学完的才算
    if (input.states.get(atomId) === "ready" && atom.estimateMin <= input.minutes) {
      ready.push({ atom, why: "ready" });
    }
  }

  due.sort((a, b) => a.dueInDays - b.dueInDays);
  ready.sort((a, b) => a.atom.estimateMin - b.atom.estimateMin);
  const combined: FragmentItem[] = [...due, ...learning, ...ready];

  const openWeak = openWeakAtomIds(input.interest);
  if (hasActiveInterest(input.interest, openWeak)) {
    const tierOf = (item: FragmentItem): number =>
      item.why === "due" ? 0 : item.why === "learning" ? 1 : 2;
    combined.sort((a, b) => {
      const wa = openWeak.has(a.atom.id) ? 1 : 0;
      const wb = openWeak.has(b.atom.id) ? 1 : 0;
      if (wa !== wb) return wb - wa;
      const ta = tierOf(a);
      const tb = tierOf(b);
      if (ta !== tb) return ta - tb;
      const sa = interestTagScore(a.atom, input.interest);
      const sb = interestTagScore(b.atom, input.interest);
      if (sa !== sb) return sb - sa;
      return 0;
    });
  }

  return { minutes: input.minutes, items: combined.slice(0, cap) };
}
