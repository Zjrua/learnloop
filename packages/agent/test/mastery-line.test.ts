import { describe, expect, it } from "vitest";
import { buildMasteryLine } from "../src/study.ts";

describe("buildMasteryLine（fail 反馈注入）", () => {
  it("无证据 → 含「未开始」", () => {
    expect(buildMasteryLine(undefined)).toContain("未开始");
  });

  it("有带 note 的 fail → note 出现在状态行里", () => {
    const record = {
      state: "learning" as const,
      evidence: [
        { at: "2026-10-10", check: "feynman", passed: false, note: "缺了 ease factor 的漂移规则" },
        { at: "2026-10-12", check: "feynman", passed: true },
        { at: "2026-10-13", check: "feynman", passed: false, note: "间隔序列第3档之后记不清" },
      ],
    };
    expect(buildMasteryLine(record)).toContain("间隔序列第3档之后记不清");
  });

  it("note 缺失的 fail → 正常返回，不含空反馈段", () => {
    const record = { state: "learning" as const, evidence: [{ at: "2026-10-10", check: "quiz", passed: false }] };
    expect(buildMasteryLine(record)).not.toContain("弱项");
  });
});
