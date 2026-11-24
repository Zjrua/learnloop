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

import type { Atom, Graph, MasteryState } from "@learnloop/core";
import { readyAtoms } from "@learnloop/core";
import type { MasteryValue } from "@learnloop/durable";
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
};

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
  const today = input.today ?? new Date().toISOString().slice(0, 10);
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
    if (!(PROGRESS_COLUMNS as readonly string[]).includes(line)) continue;
    const arr = readyByLine.get(line) ?? [];
    arr.push(a);
    readyByLine.set(line, arr);
  }

  // 建议线：显式指定 > 延续昨日活跃 > 按优先级补足 2 条
  let picked: string[] = [];
  if (input.lines !== undefined && input.lines.length > 0) {
    picked = [...input.lines];
    reasons.push(`指定线：${picked.join(", ")}`);
  } else {
    const lastActive = lastActiveByLine(input.mastery, input.graph);
    const active = [...lastActive.entries()]
      .filter(([line, at]) => (PROGRESS_COLUMNS as readonly string[]).includes(line) && dayDiff(today, at) <= 1)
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

  const suggested: LinePlan[] = picked.map((line) => ({
    line,
    ready: (readyByLine.get(line) ?? []).slice(0, 2),
    due: dueByLine.get(line) ?? [],
  }));

  const otherDue = [...dueByLine.entries()]
    .filter(([line]) => !picked.includes(line))
    .flatMap(([, items]) => items);

  // progress.md 四线记录表一行：未建议的线记 —（不补课不追赶）
  const cell = (line: string): string => {
    if (!picked.includes(line)) return "—";
    const tag = line === "llm-arch" ? "arch" : line;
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
  const now = new Date(input.today ?? new Date().toISOString().slice(0, 10));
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
  return { minutes: input.minutes, items: [...due, ...learning, ...ready].slice(0, cap) };
}
