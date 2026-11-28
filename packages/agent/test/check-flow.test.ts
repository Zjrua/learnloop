import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace } from "@learnloop/durable";
import { parseAtom } from "@learnloop/core";
import { applyOutcome } from "../src/study.ts";

const ctx = BACKGROUND_CONTEXT;
const atom = parseAtom({ id: "ka/flow", title: "t", kind: "concept", check: { type: "feynman", prompt: "讲清楚" } });

async function openWorkspace(): Promise<Workspace> {
  return Workspace.open(createSession(new MemoryStorage()), ctx);
}

/** 静音并收集 console.log：applyOutcome 靠它向用户报告结果。 */
function captureLog(): { text: () => string } {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  return { text: () => lines.join("\n") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("applyOutcome（拿到判定结果之后做什么）", () => {
  it("unavailable：不写证据、不清连续通过计数，登记为未判定项", async () => {
    const w = await openWorkspace();
    const log = captureLog();
    const settle = vi.fn(async () => {});
    await w.recordEvidence(atom.id, "feynman", true, undefined, "2026-11-20"); // 已有 1 次通过

    const v = await applyOutcome(
      atom,
      w,
      { verdict: "unavailable", reason: "model_error", detail: "LLM 502: bad gateway" },
      settle,
      "2026-11-21",
    );

    expect(v).toBe("unavailable");
    const record = (await w.mastery())[atom.id];
    expect(record?.evidence).toHaveLength(1);
    expect(record?.state).toBe("learning");
    expect((await w.unjudged())[atom.id]).toEqual([
      { at: "2026-11-21", check: "feynman", reason: "model_error", detail: "LLM 502: bad gateway" },
    ]);
    expect(log.text()).toContain("⚠️ 判分故障（未记证据，不影响连续通过计数）· 原因: model_error");
    expect(log.text()).toContain("LLM 502: bad gateway");
    expect(log.text()).not.toMatch(/✅|❌|证据已记录/);
    expect(settle).not.toHaveBeenCalled();

    // 故障没有清计数：次日通过接得上 → done（当初若落成 fail，这里会停在 learning）
    await w.recordEvidence(atom.id, "feynman", true, undefined, "2026-11-21");
    expect((await w.mastery())[atom.id]?.state).toBe("done");
    await w.close();
  });

  it("pass：追加一条通过证据，清掉同 check 的未判定项，不走 settle", async () => {
    const w = await openWorkspace();
    const log = captureLog();
    const settle = vi.fn(async () => {});
    await w.recordUnjudged(atom.id, "feynman", "nothing_to_answer", "未提供作答内容");

    const v = await applyOutcome(atom, w, { verdict: "pass", detail: "讲清楚了" }, settle);

    expect(v).toBe("pass");
    const record = (await w.mastery())[atom.id];
    expect(record?.state).toBe("learning");
    expect(record?.evidence).toHaveLength(1);
    expect(record?.evidence[0]).toEqual({ at: expect.any(String), check: "feynman", passed: true, note: "讲清楚了" });
    expect(await w.unjudged()).toEqual({});
    expect(log.text()).toContain("✅ 答对了");
    expect(log.text()).toContain("证据已记录");
    expect(settle).not.toHaveBeenCalled();
    await w.close();
  });

  it("fail：同样追加证据（真实判定），note 截到 200 字；标题不写成判官宣判", async () => {
    const w = await openWorkspace();
    const log = captureLog();
    const settle = vi.fn(async () => {});
    await w.recordUnjudged(atom.id, "feynman", "model_error", "judge 输出无法解析");

    const v = await applyOutcome(atom, w, { verdict: "fail", detail: "错".repeat(250) }, settle);

    expect(v).toBe("fail");
    const record = (await w.mastery())[atom.id];
    expect(record?.state).toBe("learning");
    expect(record?.evidence[0]?.passed).toBe(false);
    expect(record?.evidence[0]?.note).toHaveLength(200);
    expect(await w.unjudged()).toEqual({});
    expect(settle).not.toHaveBeenCalled();
    expect(log.text()).toContain("这次没答对");
    expect(log.text()).not.toContain("未通过");
    await w.close();
  });

  it("跨天连续两次通过推进到 done → 才调 settle 收尾，且同日连过两次不推进", async () => {
    const w = await openWorkspace();
    captureLog();
    const settle = vi.fn(async () => {});

    await applyOutcome(atom, w, { verdict: "pass", detail: "第一次" }, settle, "2026-11-20");
    expect((await w.mastery())[atom.id]?.state).toBe("learning");
    expect(settle).not.toHaveBeenCalled();

    // 同日第二次通过：仍为 learning，不触发 settle
    await applyOutcome(atom, w, { verdict: "pass", detail: "同日复述" }, settle, "2026-11-20");
    expect((await w.mastery())[atom.id]?.state).toBe("learning");
    expect(settle).not.toHaveBeenCalled();

    // 跨天通过：推进到 done，触发 settle 一次
    await applyOutcome(atom, w, { verdict: "pass", detail: "次日复测" }, settle, "2026-11-21");
    expect((await w.mastery())[atom.id]?.state).toBe("done");
    expect(settle).toHaveBeenCalledTimes(1);
    await w.close();
  });
});
