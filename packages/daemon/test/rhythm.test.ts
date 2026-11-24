import { describe, expect, it } from "vitest";
import { defaultRhythm } from "@learnloop/durable";
import { IGNORED_COOLDOWN_MS, canPush, openPush } from "../src/rhythm.ts";

const MIN = 60_000;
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
