import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { localDate } from "@learnloop/core";
import { ALL_DOCS, MasteryDoc, OutboxDoc, RhythmDoc, ThreadRouteDoc, TutorDoc, UnjudgedDoc, Workspace } from "../src/workspace.ts";

const ctx = BACKGROUND_CONTEXT;

async function openWorkspace(): Promise<Workspace> {
  const storage = new MemoryStorage();
  const session = createSession(storage);
  return Workspace.open(session, ctx);
}

describe("Workspace", () => {
  it("首次打开创建根会话，同 session 重开复用", async () => {
    const storage = new MemoryStorage();
    const session = createSession(storage);
    const w1 = await Workspace.open(session, ctx);
    const rootId = w1.rootConversationId;
    const w2 = await Workspace.open(session, ctx);
    expect(w2.rootConversationId).toBe(rootId);
    await w2.close();
  });

  it("recordEvidence：跨天连续两次同类型通过 → done，同日连过两次仍为 learning（防复述注水）", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "code-problem", true, "tests 12/12", "2026-11-20");
    let m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("learning");

    // 同日再过一次不推进到 done
    await w.recordEvidence("ka/a", "code-problem", true, "same day", "2026-11-20");
    m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("learning");
    expect(m["ka/a"]?.evidence).toHaveLength(2);

    // 次日再过一次 → done
    await w.recordEvidence("ka/a", "code-problem", true, "next day", "2026-11-21");
    m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("done");
    expect(m["ka/a"]?.lastPassedAt).toBe("2026-11-21");
    expect(m["ka/a"]?.evidence).toHaveLength(3);
    await w.close();
  });

  it("失败证据不推进状态，且中断连过计数；但已是 done 时复习失败保持 done 且 lastPassedAt 不变", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "quiz", true, undefined, "2026-11-20");
    await w.recordEvidence("ka/a", "quiz", false, "答错了", "2026-11-21");
    await w.recordEvidence("ka/a", "quiz", true, undefined, "2026-11-22");
    let m = await w.mastery();
    // 通过-失败-通过：最近两条是 [false, true]，不满足连续 2 次
    expect(m["ka/a"]?.state).toBe("learning");
    expect(m["ka/a"]?.evidence).toHaveLength(3);

    // 跨天再过一次 → done
    await w.recordEvidence("ka/a", "quiz", true, undefined, "2026-11-23");
    expect((await w.mastery())["ka/a"]?.state).toBe("done");

    // done 之后复习失败：保持 done（不重锁下游），lastPassedAt 仍为上次通过日（继续到期提醒）
    await w.recordEvidence("ka/a", "quiz", false, "复习忘了", "2026-11-26");
    m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("done");
    expect(m["ka/a"]?.lastPassedAt).toBe("2026-11-23");
    await w.close();
  });

  it("setState 显式回退 done→learning", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "feynman", true, undefined, "2026-11-20");
    await w.recordEvidence("ka/a", "feynman", true, undefined, "2026-11-21");
    expect((await w.mastery())["ka/a"]?.state).toBe("done");
    await w.setState("ka/a", "learning");
    expect((await w.mastery())["ka/a"]?.state).toBe("learning");
    // 证据链保留
    expect((await w.mastery())["ka/a"]?.evidence).toHaveLength(2);
    await w.close();
  });

  it("masteryAsOf 回读历史时点", async () => {
    const w = await openWorkspace();
    const e1 = await w.appendEntry(w.rootConversationId, "user", [{ role: "user", content: "hi" }]);
    await w.recordEvidence("ka/a", "code-problem", true, undefined, "2026-11-20");
    const e2 = await w.appendEntry(w.rootConversationId, "assistant", [{ role: "assistant", content: "ok" }]);
    await w.recordEvidence("ka/a", "code-problem", true, undefined, "2026-11-21");

    const asOf1 = await w.masteryAsOf(e1);
    expect(asOf1["ka/a"]).toBeUndefined(); // 证据在 e1 之后
    const asOf2 = await w.masteryAsOf(e2);
    expect(asOf2["ka/a"]?.state).toBe("learning");
    expect((await w.mastery())["ka/a"]?.state).toBe("done");
    await w.close();
  });

  it("localDate 在东八区凌晨 01:00（UTC 前一日 17:00）返回本地次日而非 UTC 前一日", () => {
    // vitest.config.ts 固定 TZ=Asia/Shanghai
    expect(localDate(new Date("2026-11-28T17:00:00.000Z"))).toBe("2026-11-29");
    expect(localDate(new Date("2026-11-28T15:59:59.000Z"))).toBe("2026-11-28");
  });

  it("recordEvidence 指定历史日期 at：证据与 lastPassedAt 用传入日期", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "feynman", true, "imported from progress.md", "2026-09-22");
    await w.setState("ka/a", "done");
    const m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("done");
    expect(m["ka/a"]?.lastPassedAt).toBe("2026-09-22");
    expect(m["ka/a"]?.evidence[0]?.at).toBe("2026-09-22");
    expect(m["ka/a"]?.evidence[0]?.note).toContain("imported");
    await w.close();
  });

  it("newConversation + appendEntry", async () => {
    const w = await openWorkspace();
    const conv = await w.newConversation();
    const id = await w.appendEntry(conv, "user", [{ role: "user", content: "学 lc0053" }]);
    expect(typeof id).toBe("number");
    await w.close();
  });
});

describe("Workspace 未判定项（判分故障 ≠ 证据）", () => {
  const today = localDate();

  it("recordUnjudged 后 unjudged() 可见，且不进证据链", async () => {
    const w = await openWorkspace();
    expect(await w.unjudged()).toEqual({});
    await w.recordUnjudged("ka/a", "feynman", "model_error", "LLM 502");
    expect(await w.unjudged()).toEqual({
      "ka/a": [{ at: today, check: "feynman", reason: "model_error", detail: "LLM 502" }],
    });
    expect(await w.mastery()).toEqual({});
    await w.close();
  });

  it("同原子同 check 重复记录只留最新一条，不同 check 并存", async () => {
    const w = await openWorkspace();
    await w.recordUnjudged("ka/a", "feynman", "model_error", "第一次故障", "2026-11-20");
    await w.recordUnjudged("ka/a", "feynman", "nothing_to_answer", "交白卷", "2026-11-21");
    await w.recordUnjudged("ka/a", "quiz", "no_model", "没配 judge", "2026-11-21");
    expect((await w.unjudged())["ka/a"]).toEqual([
      { at: "2026-11-21", check: "feynman", reason: "nothing_to_answer", detail: "交白卷" },
      { at: "2026-11-21", check: "quiz", reason: "no_model", detail: "没配 judge" },
    ]);
    await w.close();
  });

  it("recordEvidence(pass) 清掉同 atom 同 check 的未判定条目；其他 atom / 其他 check 保留", async () => {
    const w = await openWorkspace();
    await w.recordUnjudged("ka/a", "quiz", "model_error", "a quiz");
    await w.recordUnjudged("ka/a", "feynman", "no_model", "a feynman");
    await w.recordUnjudged("ka/b", "quiz", "model_error", "b quiz");
    await w.recordEvidence("ka/a", "quiz", true);
    const u = await w.unjudged();
    expect(u["ka/a"]).toEqual([{ at: today, check: "feynman", reason: "no_model", detail: "a feynman" }]);
    expect(u["ka/b"]).toEqual([{ at: today, check: "quiz", reason: "model_error", detail: "b quiz" }]);
    await w.close();
  });

  it("recordEvidence(fail) 同样清掉——有了真实判定就不再「未判定」", async () => {
    const w = await openWorkspace();
    await w.recordUnjudged("ka/a", "quiz", "model_error", "a quiz");
    await w.recordEvidence("ka/a", "quiz", false, "答错了");
    expect(await w.unjudged()).toEqual({});
    await w.close();
  });

  it("某原子的最后一条未判定被清掉后不留空数组", async () => {
    const w = await openWorkspace();
    await w.recordUnjudged("ka/a", "quiz", "faulted", "verify 没跑起来");
    await w.recordEvidence("ka/a", "quiz", true);
    expect(await w.unjudged()).toEqual({});
    expect(Object.keys(await w.unjudged())).toHaveLength(0);
    await w.close();
  });
});

describe("ALL_DOCS 与 ensureDocs", () => {
  it("workspace.ts 里每定义一种文档都登记在 ALL_DOCS 里", () => {
    const source = readFileSync(new URL("../src/workspace.ts", import.meta.url), "utf8");
    expect(source.match(/defineDoc</g)).toHaveLength(ALL_DOCS.length);
  });

  it("ensureDocs 把每一种都建起来，已有的内容不动", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "quiz", true, "先记一条");
    await w.ensureDocs();
    const defined = async (): Promise<boolean[]> => [
      (await w.session.snapshot(MasteryDoc, w.rootConversationId, ctx)) !== undefined,
      (await w.session.snapshot(UnjudgedDoc, ctx)) !== undefined,
      (await w.session.snapshot(RhythmDoc, ctx)) !== undefined,
      (await w.session.snapshot(ThreadRouteDoc, ctx)) !== undefined,
      (await w.session.snapshot(OutboxDoc, ctx)) !== undefined,
      (await w.session.snapshot(TutorDoc, ctx)) !== undefined,
    ];
    expect(await defined()).toEqual(ALL_DOCS.map(() => true));
    expect((await w.mastery())["ka/a"]?.evidence).toHaveLength(1);
    await w.close();
  });
});
