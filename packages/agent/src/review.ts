/** 遗忘曲线调度：SM-2 简化版。
 *
 * 规则（全在 lastPassedAt + 证据链上推导，不额外存状态）：
 *  - ease factor 起始 2.5，连续通过 ×1.1（封顶 2.8），未通过 ×0.7（下限 1.3）
 *  - 间隔序列（天）：1 → 3 → 7 → 16 → 35 → …（interval × ease）
 *  - 到期 = lastPassedAt + interval；review --due 列出到期原子
 *
 * 为什么简化 SM-2：完整 SM-2 的 quality 0-5 评分对「同类型 check 二值通过」
 * 的场景是伪精度。二值 + ease 漂移已覆盖「越学越稳 / 挂了重置」的核心行为。
 */

import type { AtomMastery } from "@learnloop/durable";

export type ReviewSchedule = {
  /** 距上次通过天数 → 下次应复习的天数间隔 */
  readonly intervalDays: number;
  readonly ease: number;
  readonly dueInDays: number; // 负数 = 已过期 |天|
  readonly stage: number; // 第几次通过（0 起）
};

const DAY_MS = 86_400_000;

/** 从证据链推导某个原子的复习调度。无证据/未通过过 → undefined。 */
export function scheduleOf(record: AtomMastery, now = new Date()): ReviewSchedule | undefined {
  if (record.lastPassedAt === undefined) return undefined;

  // 连续通过的次数（从最近往前数到第一个 fail 或开头）
  let streak = 0;
  for (let i = record.evidence.length - 1; i >= 0; i--) {
    const e = record.evidence[i];
    if (e !== undefined && e.passed) streak += 1;
    else break;
  }

  // ease：起始 2.5，每次 fail -0.7（在序列中数），每次后续 pass +0.1
  let ease = 2.5;
  for (const e of record.evidence) {
    if (e.passed) ease = Math.min(2.8, ease + 0.1);
    else ease = Math.max(1.3, ease - 0.7);
  }

  // 间隔：1 → 3 → 之后 ×ease
  const stage = streak - 1; // 0 起
  let intervalDays: number;
  if (stage <= 0) intervalDays = 1;
  else if (stage === 1) intervalDays = 3;
  else {
    intervalDays = 3;
    for (let i = 2; i <= stage; i++) intervalDays = Math.round(intervalDays * ease);
  }

  const lastPassedMs = Date.parse(record.lastPassedAt);
  const elapsedDays = (now.getTime() - lastPassedMs) / DAY_MS;
  return {
    intervalDays,
    ease: Math.round(ease * 100) / 100,
    dueInDays: Math.round((intervalDays - elapsedDays) * 10) / 10,
    stage,
  };
}

/** 到期（含当天）需要复习的原子。 */
export function isDue(record: AtomMastery, now = new Date()): boolean {
  const s = scheduleOf(record, now);
  return s !== undefined && s.dueInDays <= 0;
}
