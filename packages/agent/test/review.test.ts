import { describe, expect, it } from "vitest";
import { isDue, scheduleOf } from "../src/review.ts";
import type { AtomMastery } from "@learnloop/durable";

function mastery(passes: number, fails = 0, lastAt = "2026-10-07"): AtomMastery {
  const evidence = [
    ...Array.from({ length: fails }, () => ({ at: "2026-10-01", check: "feynman", passed: false })),
    ...Array.from({ length: passes }, (_, i) => ({ at: `2026-10-0${i + 1}`, check: "feynman", passed: true })),
  ];
  return { state: passes >= 2 ? "done" : "learning", evidence, lastPassedAt: lastAt };
}

const date = (s: string) => new Date(s);

describe("scheduleOf", () => {
  it("首过 → 间隔 1 天", () => {
    const s = scheduleOf(mastery(1), date("2026-10-07"));
    expect(s?.intervalDays).toBe(1);
    expect(s?.stage).toBe(0);
  });

  it("两连过 → 间隔 3 天", () => {
    const s = scheduleOf(mastery(2), date("2026-10-07"));
    expect(s?.intervalDays).toBe(3);
    expect(s?.stage).toBe(1);
  });

  it("三连过 → 3 × ease（≈7-8 天）", () => {
    const s = scheduleOf(mastery(3), date("2026-10-07"));
    expect(s?.intervalDays).toBeGreaterThanOrEqual(7);
    expect(s?.intervalDays).toBeLessThanOrEqual(8);
  });

  it("fail 后 ease 下降 → 间隔变短", () => {
    const clean = scheduleOf(mastery(4), date("2026-10-07"));
    const withFails = scheduleOf(mastery(4, 2), date("2026-10-07"));
    expect(withFails?.ease).toBeLessThan(clean?.ease ?? 3);
    expect(withFails?.intervalDays).toBeLessThan(clean?.intervalDays ?? 999);
  });

  it("无 lastPassedAt → undefined", () => {
    const m: AtomMastery = { state: "learning", evidence: [] };
    expect(scheduleOf(m)).toBeUndefined();
  });
});

describe("isDue", () => {
  it("过期 → due", () => {
    const s = mastery(1, 0, "2026-10-05"); // 间隔 1 天，现在 10-07
    expect(isDue(s, date("2026-10-07"))).toBe(true);
  });

  it("未到期 → not due", () => {
    const s = mastery(2, 0, "2026-10-06"); // 间隔 3 天
    expect(isDue(s, date("2026-10-07"))).toBe(false);
  });
});
