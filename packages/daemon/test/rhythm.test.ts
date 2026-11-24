import { describe, expect, it } from "vitest";
import { defaultRhythm } from "@learnloop/durable";
import { IGNORED_COOLDOWN_MS, SETTLE_GRACE_MS, canPush, openPush } from "../src/rhythm.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (h: number, m = 0) => new Date(2026, 10, 23, h, m, 0, 0); // 本地时间 2026-11-23

describe("canPush（主动触达的门禁）", () => {
  it("默认设置下，白天没有在等的题 → 可以", () => {
    // 免打扰时段挪到离 now 很远的小时，测试不依赖机器时区
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 } };
    expect(canPush(rhythm, at(15), 60_000)).toEqual({ allowed: true });
  });

  it("免打扰时段不推，并给出时段结束的时刻", () => {
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 } };
    const gate = canPush(rhythm, at(3, 30), 60_000);
    expect(gate).toMatchObject({ allowed: false, reason: "免打扰时段" });
    expect(new Date((gate as { retryAt: number }).retryAt).getHours()).toBe(4);
  });

  it("跨午夜的免打扰：23–8，凌晨 2 点不推，早上 8 点才推", () => {
    const rhythm = defaultRhythm();
    const gate = canPush(rhythm, at(2), 60_000);
    expect(gate).toMatchObject({ allowed: false });
    expect(new Date((gate as { retryAt: number }).retryAt).getHours()).toBe(8);
    const late = canPush(rhythm, at(23, 30), 60_000);
    expect(new Date((late as { retryAt: number }).retryAt).getHours()).toBe(8);
  });

  it("有一道题还在等回答就不追加；等它超时", () => {
    const now = at(15);
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes: [{ at: now.toISOString(), atomId: "ka/a" }] };
    expect(openPush(rhythm, 60_000, now)?.atomId).toBe("ka/a");
    const gate = canPush(rhythm, now, 60_000);
    expect(gate).toMatchObject({ allowed: false, reason: "有一道题还在等回答" });
    expect((gate as { retryAt: number }).retryAt).toBe(now.getTime() + 60_000);
    // 过了时限、仍然没人答：不再算「在等」
    expect(openPush(rhythm, 60_000, new Date(now.getTime() + 61_000))).toBeUndefined();
  });

  it("刚超时、结果还没记下来的那道题：先等它结清，不让调度器抢在前面再推一道", () => {
    const now = at(15);
    // 刚好到时限，它的「没人答」还没记下来
    const asked = new Date(now.getTime() - 60_000);
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes: [{ at: asked.toISOString(), atomId: "ka/a" }] };
    expect(canPush(rhythm, now, 60_000)).toMatchObject({ allowed: false, reason: "刚超时的那道题还没结清", retryAt: now.getTime() + SETTLE_GRACE_MS });
  });

  it("很久都不了结的触达记录（它的任务多半已经死了）：不再挡着后面的推送", () => {
    const now = at(15);
    const pushes = [{ at: new Date(now.getTime() - HOUR).toISOString(), atomId: "ka/dead" }];
    expect(canPush({ ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes }, now, 5 * MIN)).toEqual({ allowed: true });
  });

  it("没送到的题不算「没理会」：同样缓一小时（通道可能有问题），但不累计退避", () => {
    const now = at(15);
    const pushes = [
      { at: new Date(now.getTime() - 5 * HOUR).toISOString(), atomId: "ka/1", outcome: "undelivered" as const },
      { at: new Date(now.getTime() - 2 * HOUR).toISOString(), atomId: "ka/2", outcome: "undelivered" as const },
    ];
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes };
    // 刚没送到不久：缓一缓，别把当天的次数在几分钟里耗光
    const recent = { ...rhythm, pushes: [{ ...pushes[1]!, at: new Date(now.getTime() - 10 * MIN).toISOString() }] };
    expect(canPush(recent, now, 5 * MIN)).toMatchObject({ allowed: false, reason: "上一道题没送到（通道可能有问题），缓一缓再找" });
    // 缓过了就能再试：连续两次没送到不是「连续两次没理会」，不触发退避
    expect(canPush(rhythm, now, 60 * MIN)).toEqual({ allowed: true });
  });

  it("每日上限按本地日期算：昨晚（本地）推过的不算今天的", () => {
    // 本地 11-23 凌晨 0:10；三次都是昨晚本地 11-22 推的。按 UTC 日期算的话，它们和此刻还是同一天（东八区）
    const now = at(0, 10);
    const lastNight = [20, 21, 22].map((h) => ({ at: new Date(2026, 10, 22, h, 30, 0, 0).toISOString(), atomId: `ka/${h}`, outcome: "answered" as const }));
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes: lastNight };
    expect(canPush(rhythm, now, 5 * MIN)).toEqual({ allowed: true });
    // 今天推满三次才停
    const today = [1, 2, 3].map((i) => ({ at: new Date(2026, 10, 23, 0, i, 0, 0).toISOString(), atomId: `ka/t${i}`, outcome: "answered" as const }));
    expect(canPush({ ...rhythm, pushes: [...lastNight, ...today] }, now, 5 * MIN)).toMatchObject({ allowed: false, reason: "今天的 3 次主动触达已用完" });
  });

  it("当天的次数用完就等到第二天", () => {
    const now = at(15);
    const pushes = [0, 1, 2].map((i) => ({ at: new Date(now.getTime() - (i + 1) * 3_600_000).toISOString(), atomId: `ka/${i}`, outcome: "answered" as const }));
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes };
    const gate = canPush(rhythm, now, 60_000);
    expect(gate).toMatchObject({ allowed: false, reason: "今天的 3 次主动触达已用完" });
    const retry = new Date((gate as { retryAt: number }).retryAt);
    expect([retry.getHours(), retry.getDate()]).toEqual([0, 24]);
  });

  it("上一道题没人理：至少隔一小时再找", () => {
    const now = at(15);
    const ignoredAt = new Date(now.getTime() - 10 * MIN);
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes: [{ at: ignoredAt.toISOString(), atomId: "ka/1", outcome: "ignored" as const }] };
    const gate = canPush(rhythm, now, 5 * MIN);
    expect(gate).toMatchObject({ allowed: false, reason: "上一道题没人理，缓一缓再找" });
    expect((gate as { retryAt: number }).retryAt).toBe(ignoredAt.getTime() + 5 * MIN + IGNORED_COOLDOWN_MS);
    // 隔够了就可以；回答过的题不触发这条
    expect(canPush(rhythm, new Date(ignoredAt.getTime() + 5 * MIN + IGNORED_COOLDOWN_MS), 5 * MIN)).toEqual({ allowed: true });
    expect(canPush({ ...rhythm, pushes: [{ ...rhythm.pushes[0]!, outcome: "answered" }] }, now, 5 * MIN)).toEqual({ allowed: true });
  });

  it("连续两次没人理 → 退避 backoffHours", () => {
    const now = at(15);
    const pushes = [
      { at: new Date(now.getTime() - 5 * 3_600_000).toISOString(), atomId: "ka/1", outcome: "ignored" as const },
      { at: new Date(now.getTime() - 2 * 3_600_000).toISOString(), atomId: "ka/2", outcome: "ignored" as const },
    ];
    const rhythm = { ...defaultRhythm(), quietHours: { start: 3, end: 4 }, pushes };
    const gate = canPush(rhythm, now, 60_000);
    expect(gate).toMatchObject({ allowed: false, reason: "连续两次没理会，退避 24 小时" });
    expect((gate as { retryAt: number }).retryAt).toBe(now.getTime() + 22 * 3_600_000);
    // 中间有一次回答过就不算连续
    expect(canPush({ ...rhythm, pushes: [{ ...pushes[0]!, outcome: "answered" }, pushes[1]!] }, now, 60_000)).toEqual({ allowed: true });
  });
});
