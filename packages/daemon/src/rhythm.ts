/** 主动触达的门禁（dsh-superagent 的注意力纪律：尽可能少占人的注意力）。
 *
 * 只有 daemon 主动找人才过这里；学生自己发来的消息永远照办。
 * 规则：有一道题还在等回答就不追加；免打扰时段不推；每天有上限；连续两次没人理就退避。 */

import type { PushRecord, RhythmValue } from "@learnloop/durable";

export type PushGate =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly retryAt: number };

const HOUR_MS = 3_600_000;
/** 上一道题没人理之后，至少隔这么久再找人 */
export const IGNORED_COOLDOWN_MS = 60 * 60_000;
/** 刚超时的题等它的结果结清：记「没理会」或落证据的提交，可能紧跟着超时的那一刻 */
export const SETTLE_GRACE_MS = 60_000;

function inQuiet(quiet: { start: number; end: number }, hour: number): boolean {
  const { start, end } = quiet;
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

/** 免打扰时段结束的时刻（本地时间）。 */
function quietEnd(quiet: { start: number; end: number }, now: Date): number {
  const { start, end } = quiet;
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
  // 最近一条主动触达还没了结：在等回答就等它到时限；刚超时、还没结清的也先等一下——
  // 记「没理会」的提交和调度器的闹钟可能在同一瞬间，不能让调度器抢在它前面再推一道
  let latest: PushRecord | undefined;
  for (let i = rhythm.pushes.length - 1; i >= 0; i--) {
    const p = rhythm.pushes[i];
    if (p !== undefined) {
      latest = p;
      break;
    }
  }
  if (latest !== undefined && latest.outcome === undefined) {
    const deadline = Date.parse(latest.at) + ttlMs;
    return deadline > now.getTime()
      ? { allowed: false, reason: "有一道题还在等回答", retryAt: deadline }
      : { allowed: false, reason: "刚超时的那道题还没结清", retryAt: now.getTime() + SETTLE_GRACE_MS };
  }
  // 刚有一道题没人理：缓一缓。没有人喜欢刚晾了一道题、下一道马上就到。
  let lastIgnored: PushRecord | undefined;
  for (let i = rhythm.pushes.length - 1; i >= 0; i--) {
    const p = rhythm.pushes[i];
    if (p?.outcome === "ignored") {
      lastIgnored = p;
      break;
    }
  }
  if (lastIgnored !== undefined) {
    const until = Date.parse(lastIgnored.at) + ttlMs + IGNORED_COOLDOWN_MS;
    if (until > now.getTime()) {
      return { allowed: false, reason: "上一道题没人理，缓一缓再找", retryAt: until };
    }
  }
  const hour = now.getHours() + now.getMinutes() / 60;
  if (inQuiet(rhythm.quietHours, hour)) {
    return { allowed: false, reason: "免打扰时段", retryAt: quietEnd(rhythm.quietHours, now) };
  }
  const today = now.toISOString().slice(0, 10);
  if (rhythm.pushes.filter((p) => p.at.slice(0, 10) === today).length >= rhythm.dailyCap) {
    return { allowed: false, reason: `今天的 ${rhythm.dailyCap} 次主动触达已用完`, retryAt: nextMidnight(now) };
  }
  const lastTwo = rhythm.pushes.slice(-2);
  if (lastTwo.length === 2 && lastTwo.every((p) => p.outcome === "ignored")) {
    const until = Date.parse(lastTwo[1]!.at) + rhythm.backoffHours * HOUR_MS;
    if (until > now.getTime()) {
      return { allowed: false, reason: `连续两次没理会，退避 ${rhythm.backoffHours} 小时`, retryAt: until };
    }
  }
  return { allowed: true };
}
