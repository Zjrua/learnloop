import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { localDate } from "@learnloop/core";
import {
  ALL_DOCS,
  INTEREST_SIGNAL_LIMIT,
  InterestDoc,
  MasteryDoc,
  OutboxDoc,
  RhythmDoc,
  TUTOR_HISTORY_LIMIT,
  ThreadRouteDoc,
  TutorDoc,
  UnjudgedDoc,
  Workspace,
  commitAsked,
  commitSettled,
  commitTutorSession,
} from "../src/workspace.ts";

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
      (await w.session.snapshot(InterestDoc, ctx)) !== undefined,
    ];
    expect(await defined()).toEqual(ALL_DOCS.map(() => true));
    expect((await w.mastery())["ka/a"]?.evidence).toHaveLength(1);
    await w.close();
  });
});

describe("TutorDoc 多轮陪学会话持久化（保持 v1 兼容）", () => {
  it("无既有记录时创建 { atomId, askedAt: '' } 并保留 active；history 截断至 TUTOR_HISTORY_LIMIT", async () => {
    const w = await openWorkspace();
    expect(TutorDoc.definition.version).toBe(1);

    const turns = Array.from({ length: TUTOR_HISTORY_LIMIT + 5 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `turn-${i}`,
    }));
    await w.setTutorSession("thread:study-only", {
      atomId: "ka/a",
      startedAt: 1_700_000_000_000,
      history: turns,
      summary: "前几轮摘要",
      summarizedCount: 4,
    });

    const mem = (await w.tutorMemory())["thread:study-only"];
    expect(mem).toMatchObject({
      atomId: "ka/a",
      askedAt: "",
      active: {
        atomId: "ka/a",
        startedAt: 1_700_000_000_000,
        summary: "前几轮摘要",
        summarizedCount: 4,
      },
    });
    expect(mem?.active?.history).toHaveLength(TUTOR_HISTORY_LIMIT);
    expect(mem?.active?.history[0]?.content).toBe("turn-5");
    expect(mem?.active?.history.at(-1)?.content).toBe(`turn-${TUTOR_HISTORY_LIMIT + 4}`);
    await w.close();
  });

  it("已有出题/作答/判分记录时，setTutorSession 保留原字段，传 undefined 仅清 active；新出题自然清掉 active", async () => {
    const w = await openWorkspace();
    await w.session.commit(async (tx) => {
      await commitAsked(tx, "thread:1", "ka/a", "2026-11-28T01:00:00.000Z");
      await commitSettled(
        tx,
        "thread:1",
        { answer: "我的答案", verdict: "fail", feedback: "缺关键步骤" },
        "2026-11-28T01:05:00.000Z",
      );
      await commitTutorSession(tx, "thread:1", {
        atomId: "ka/a",
        startedAt: 1000,
        history: [{ role: "assistant", content: "我们拆一下" }],
        summarizedCount: 0,
      });
    }, ctx);

    let mem = (await w.tutorMemory())["thread:1"];
    expect(mem?.askedAt).toBe("2026-11-28T01:00:00.000Z");
    expect(mem?.answer).toBe("我的答案");
    expect(mem?.verdict).toBe("fail");
    expect(mem?.feedback).toBe("缺关键步骤");
    expect(mem?.settledAt).toBe("2026-11-28T01:05:00.000Z");
    expect(mem?.active?.history).toEqual([{ role: "assistant", content: "我们拆一下" }]);

    // 清除 active：原出题/判分记录完整保留
    await w.setTutorSession("thread:1", undefined);
    mem = (await w.tutorMemory())["thread:1"];
    expect(mem?.active).toBeUndefined();
    expect(mem?.answer).toBe("我的答案");
    expect(mem?.feedback).toBe("缺关键步骤");

    // 清除不存在的话题不报错、不造空记录
    await w.setTutorSession("thread:missing", undefined);
    expect((await w.tutorMemory())["thread:missing"]).toBeUndefined();

    // 再次写入 active 后出新题：commitAsked 覆盖整条，自然清掉 active
    await w.setTutorSession("thread:1", {
      atomId: "ka/a",
      startedAt: 2000,
      history: [{ role: "user", content: "再讲讲" }],
      summarizedCount: 0,
    });
    await w.session.commit((tx) => commitAsked(tx, "thread:1", "ka/b", "2026-11-28T02:00:00.000Z"), ctx);
    mem = (await w.tutorMemory())["thread:1"];
    expect(mem).toEqual({ atomId: "ka/b", askedAt: "2026-11-28T02:00:00.000Z" });
    await w.close();
  });
});

describe("InterestDoc 盲区信号与标签权重", () => {
  it("记录信号会累加 tagWeights，同 relatedAtomId 或同归一化 summary 的 open 信号原地去重刷新", async () => {
    const w = await openWorkspace();
    expect(await w.interest()).toEqual({ tagWeights: {}, weaknessSignals: [] });

    await w.recordInterestSignal({
      id: "sig-1",
      at: "2026-11-28T01:00:00.000Z",
      source: "tutor",
      summary: "  Softmax 数值稳定性  ",
      relatedAtomId: "ka/ml-softmax",
      tags: ["ml", "math", "ml"],
    });
    await w.recordInterestSignal({
      id: "sig-2",
      at: "2026-11-28T02:00:00.000Z",
      source: "check-fail",
      summary: "减去最大值后仍漏了 log-sum-exp",
      relatedAtomId: "ka/ml-softmax",
      tags: ["ml", "numerical"],
    });

    let interest = await w.interest();
    expect(interest.weaknessSignals).toHaveLength(1);
    expect(interest.weaknessSignals[0]).toEqual({
      id: "sig-1",
      at: "2026-11-28T02:00:00.000Z",
      source: "check-fail",
      summary: "减去最大值后仍漏了 log-sum-exp",
      relatedAtomId: "ka/ml-softmax",
      tags: ["ml", "math", "numerical"],
      status: "open",
    });
    expect(interest.tagWeights).toEqual({
      ml: { weight: 2, updatedAt: "2026-11-28T02:00:00.000Z" },
      math: { weight: 1, updatedAt: "2026-11-28T01:00:00.000Z" },
      numerical: { weight: 1, updatedAt: "2026-11-28T02:00:00.000Z" },
    });

    // 无 relatedAtomId 时按归一化 summary 去重刷新
    await w.recordInterestSignal({
      id: "sig-chat-1",
      at: "2026-11-28T03:00:00.000Z",
      source: "chat",
      summary: "KV   Cache  显存估算",
      tags: ["arch"],
    });
    await w.recordInterestSignal({
      id: "sig-chat-2",
      at: "2026-11-28T04:00:00.000Z",
      source: "chat",
      summary: "kv cache 显存估算",
      relatedAtomId: "ka/arch-kv-cache",
      tags: ["inference"],
    });

    interest = await w.interest();
    expect(interest.weaknessSignals).toHaveLength(2);
    expect(interest.weaknessSignals[1]).toEqual({
      id: "sig-chat-1",
      at: "2026-11-28T04:00:00.000Z",
      source: "chat",
      summary: "kv cache 显存估算",
      relatedAtomId: "ka/arch-kv-cache",
      tags: ["arch", "inference"],
      status: "open",
    });
    await w.close();
  });

  it("recordEvidence(pass) 自动消解对应原子的 open 盲区信号；fail 不消解；resolved 后同原子新信号另起一条", async () => {
    const w = await openWorkspace();
    await w.recordInterestSignal({
      id: "s-a",
      at: "2026-11-28T01:00:00.000Z",
      source: "check-fail",
      summary: "a 没讲清",
      relatedAtomId: "ka/a",
      tags: ["ml"],
    });
    await w.recordInterestSignal({
      id: "s-b",
      at: "2026-11-28T01:00:00.000Z",
      source: "tutor",
      summary: "b 没讲清",
      relatedAtomId: "ka/b",
      tags: ["eval"],
    });

    // fail 不消解
    await w.recordEvidence("ka/a", "feynman", false, "还是不对", "2026-11-28");
    expect((await w.interest()).weaknessSignals.find((s) => s.id === "s-a")?.status).toBe("open");

    // pass 自动消解 ka/a，不影响 ka/b
    await w.recordEvidence("ka/a", "feynman", true, "讲清楚了", "2026-11-29");
    let signals = (await w.interest()).weaknessSignals;
    expect(signals.find((s) => s.id === "s-a")?.status).toBe("resolved");
    expect(signals.find((s) => s.id === "s-b")?.status).toBe("open");

    // 显式 resolveInterest 消解 ka/b
    await w.resolveInterest("ka/b");
    expect((await w.interest()).weaknessSignals.find((s) => s.id === "s-b")?.status).toBe("resolved");

    // resolved 后同原子再次出现问题，新增 open 信号而不复活旧 resolved 记录
    await w.recordInterestSignal({
      id: "s-a-2",
      at: "2026-11-30T01:00:00.000Z",
      source: "tutor",
      summary: "a 新盲区",
      relatedAtomId: "ka/a",
      tags: ["ml"],
    });
    signals = (await w.interest()).weaknessSignals;
    expect(signals.filter((s) => s.relatedAtomId === "ka/a")).toHaveLength(2);
    expect(signals.find((s) => s.id === "s-a")?.status).toBe("resolved");
    expect(signals.find((s) => s.id === "s-a-2")?.status).toBe("open");
    await w.close();
  });

  it("盲区信号受 INTEREST_SIGNAL_LIMIT 封顶，超限时优先淘汰最旧的 resolved 条目", async () => {
    const w = await openWorkspace();
    // 先写入 1 条 open 和 1 条 resolved，再灌满超过上限的 open 信号
    await w.recordInterestSignal({
      id: "early-open",
      at: "2026-11-01T00:00:00.000Z",
      source: "chat",
      summary: "early-open",
    });
    await w.recordInterestSignal({
      id: "early-resolved",
      at: "2026-11-01T00:01:00.000Z",
      source: "check-fail",
      summary: "early-resolved",
      relatedAtomId: "ka/resolved",
    });
    await w.resolveInterest("ka/resolved");

    for (let i = 0; i < INTEREST_SIGNAL_LIMIT; i++) {
      await w.recordInterestSignal({
        id: `bulk-${i}`,
        at: `2026-11-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        source: "chat",
        summary: `bulk-summary-${i}`,
      });
    }

    const signals = (await w.interest()).weaknessSignals;
    expect(signals).toHaveLength(INTEREST_SIGNAL_LIMIT);
    // resolved 先被淘汰，接着才淘汰最旧的 open（early-open），全部保留最新的 INTEREST_SIGNAL_LIMIT 条
    expect(signals.some((s) => s.id === "early-resolved")).toBe(false);
    expect(signals.some((s) => s.id === "early-open")).toBe(false);
    expect(signals[0]?.id).toBe("bulk-0");
    expect(signals.at(-1)?.id).toBe(`bulk-${INTEREST_SIGNAL_LIMIT - 1}`);
    await w.close();
  });
});
