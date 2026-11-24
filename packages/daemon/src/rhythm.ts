/** 主动触达的门禁（dsh-superagent 的注意力纪律：尽可能少占人的注意力）。
 *
 * 只有 daemon 主动找人才过这里；学生自己发来的消息永远照办。
 * 规则：有一道题还在等回答就不追加；免打扰时段不推；每天有上限；上一道没人理先缓一缓；连续两次没人理就退避。
 * observe 模式拿同一套规则在影子记录上走一遍，所以这里的每条规则两种模式都会走到。 */

import type { PushRecord, RhythmValue } from "@learnloop/durable";

export type PushGate =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly retryAt: number };

const HOUR_MS = 3_600_000;
/** 上一道题没人理之后，至少隔这么久再找人 */
export const IGNORED_COOLDOWN_MS = 60 * 60_000;
/** 刚超时的题等它的结果结清：记「没理会」或落证据的提交，可能紧跟着超时的那一刻。过了这个余量还不了结的，就当它的任务已经死了 */
export const SETTLE_GRACE_MS = 60_000;

function inQuiet(quiet: { start: number; end: number }, hour: number): boolean {
  const { start, end } = quiet;
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

/** 现在是不是免打扰时段（本地时间）。投递题目时也要再看一眼：消息可能在发件箱里等过一会儿。 */
export function inQuietHours(rhythm: RhythmValue, now: Date): boolean {
  return inQuiet(rhythm.quietHours, now.getHours() + now.getMinutes() / 60);
}

/** 免打扰时段结束的时刻（本地时间）。 */
export function quietEndAt(rhythm: RhythmValue, now: Date): number {
  const { start, end } = rhythm.quietHours;
  const d = new Date(now);
  if (start <= end || now.getHours() < end) d.setHours(end, 0, 0, 0);
  else {
    d.setDate(d.getDate() + 1);
    d.setHours(end, 0, 0, 0);
  }
  return d.getTime();
}

function nextMidnight(now: Date): number {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 「今天」的键，按本地日期。每日上限的重置点是本地零点，两处必须用同一个日历——
 *  以前这里用 UTC 日期：东八区把上限用满之后，本地零点再看一眼时 UTC 日期还是昨天，于是又睡了一整天。 */
export function dayKey(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 一条触达记录是哪天的（本地日期）。 */
const dayOf = (push: PushRecord): string => dayKey(new Date(push.at));

/** 最近一条还没了结的主动触达：发出不到 ttl 毫秒，学生既没回答也没超时。 */
export function openPush(rhythm: RhythmValue, ttlMs: number, now: Date): PushRecord | undefined {
  for (let i = rhythm.pushes.length - 1; i >= 0; i--) {
    const push = rhythm.pushes[i];
    if (push !== undefined && push.outcome === undefined && Date.parse(push.at) + ttlMs > now.getTime()) {
      return push;
    }
  }
  return undefined;
}

/** 现在能不能主动找人。不能时给出原因和「最早什么时候再看」的时刻。 */
export function canPush(rhythm: RhythmValue, now: Date, ttlMs: number): PushGate {
  const pushes = rhythm.pushes;
  const nowMs = now.getTime();

  const latest = pushes[pushes.length - 1];
  if (latest !== undefined && latest.outcome === undefined) {
    const deadline = Date.parse(latest.at) + ttlMs;
    if (deadline > nowMs) return { allowed: false, reason: "有一道题还在等回答", retryAt: deadline };
    // 刚超时、还没结清的也先等一下：记「没理会」的提交和调度器的闹钟可能在同一瞬间，不能让调度器抢在它前面再推一道
    if (nowMs < deadline + SETTLE_GRACE_MS) {
      return { allowed: false, reason: "刚超时的那道题还没结清", retryAt: nowMs + SETTLE_GRACE_MS };
    }
    // 过了很久还不了结：它的任务多半已经死了。不再挡着后面的推送，也不把它算成「没理会」。
  }

  // 上一道题没人理，或者根本没送到：缓一缓。没有人喜欢刚晾了一道题、下一道马上就到；
  // 通道出了问题时，也别把当天的次数在几分钟里耗光。
  // 只看最近一条就够了：新的一条能在前一条之后发出去，说明前一条的冷却已经过完了。
  const last = pushes[pushes.length - 1];
  if (last !== undefined && (last.outcome === "ignored" || last.outcome === "undelivered")) {
    const until = Date.parse(last.at) + ttlMs + IGNORED_COOLDOWN_MS;
    if (until > nowMs) {
      return {
        allowed: false,
        reason: last.outcome === "ignored" ? "上一道题没人理，缓一缓再找" : "上一道题没送到（通道可能有问题），缓一缓再找",
        retryAt: until,
      };
    }
  }

  const hour = now.getHours() + now.getMinutes() / 60;
  if (inQuiet(rhythm.quietHours, hour)) {
    return { allowed: false, reason: "免打扰时段", retryAt: quietEndAt(rhythm, now) };
  }

  const today = dayKey(now);
  if (pushes.filter((p) => dayOf(p) === today).length >= rhythm.dailyCap) {
    return { allowed: false, reason: `今天的 ${rhythm.dailyCap} 次主动触达已用完`, retryAt: nextMidnight(now) };
  }

  const lastTwo = pushes.slice(-2);
  if (lastTwo.length === 2 && lastTwo.every((p) => p.outcome === "ignored")) {
    const until = Date.parse(lastTwo[1]!.at) + rhythm.backoffHours * HOUR_MS;
    if (until > nowMs) {
      return { allowed: false, reason: `连续两次没理会，退避 ${rhythm.backoffHours} 小时`, retryAt: until };
    }
  }
  return { allowed: true };
}
