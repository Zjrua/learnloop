import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ALL_DOCS,
  INBOUND_REPLIES_LIMIT,
  INBOUND_SEEN_LIMIT,
  AssessorFailDoc,
  DeadLetterDoc,
  InboundSeenDoc,
  MasteryDoc,
  OutboxDoc,
  RhythmDoc,
  ThreadRouteDoc,
  TutorDoc,
  UnjudgedDoc,
  Workspace,
  commitInboundDone,
  commitInboundReply,
  commitInboundSeen,
  commitInboundTaskId,
  inboundSeenDone,
  type SeenEntry,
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

  it("recordEvidence：连续两次同类型通过 → done", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "code-problem", true, "tests 12/12");
    let m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("learning");

    await w.recordEvidence("ka/a", "code-problem", true);
    m = await w.mastery();
    expect(m["ka/a"]?.state).toBe("done");
    expect(m["ka/a"]?.lastPassedAt).toBeTruthy();
    expect(m["ka/a"]?.evidence).toHaveLength(2);
    await w.close();
  });

  it("失败证据不推进状态，且中断连过计数", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "quiz", true);
    await w.recordEvidence("ka/a", "quiz", false, "答错了");
    await w.recordEvidence("ka/a", "quiz", true);
    const m = await w.mastery();
    // 通过-失败-通过：第二次 true 时最近两条是 [false, true]，不满足连续 2 次
    expect(m["ka/a"]?.state).toBe("learning");
    expect(m["ka/a"]?.evidence).toHaveLength(3);
    await w.close();
  });

  it("setState 显式回退 done→learning", async () => {
    const w = await openWorkspace();
    await w.recordEvidence("ka/a", "feynman", true);
    await w.recordEvidence("ka/a", "feynman", true);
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
    await w.recordEvidence("ka/a", "code-problem", true);
    const e2 = await w.appendEntry(w.rootConversationId, "assistant", [{ role: "assistant", content: "ok" }]);
    await w.recordEvidence("ka/a", "code-problem", true);

    const asOf1 = await w.masteryAsOf(e1);
    expect(asOf1["ka/a"]).toBeUndefined(); // 证据在 e1 之后
    const asOf2 = await w.masteryAsOf(e2);
    expect(asOf2["ka/a"]?.state).toBe("learning");
    expect((await w.mastery())["ka/a"]?.state).toBe("done");
    await w.close();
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
  const today = new Date().toISOString().slice(0, 10);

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
      (await w.session.snapshot(InboundSeenDoc, ctx)) !== undefined,
      (await w.session.snapshot(DeadLetterDoc, ctx)) !== undefined,
      (await w.session.snapshot(AssessorFailDoc, ctx)) !== undefined,
    ];
    expect(await defined()).toEqual(ALL_DOCS.map(() => true));
    expect((await w.mastery())["ka/a"]?.evidence).toHaveLength(1);
    await w.close();
  });
});

describe("入站去重记录（InboundSeenDoc，两段式）", () => {
  const AT = "2026-11-25T00:00:00.000Z";
  const seen = async (w: Workspace): Promise<SeenEntry[]> =>
    ((await w.session.snapshot(InboundSeenDoc, ctx)) ?? { items: [] }).items;
  /** 登记这条事件。true = 要处理，false = 处理过了（丢弃）。 */
  const register = async (w: Workspace, id: string): Promise<boolean> =>
    (await w.session.commit((tx) => commitInboundSeen(tx, id, AT), ctx)) !== undefined;
  const done = (w: Workspace, id: string): Promise<void> =>
    w.session.commit((tx) => commitInboundDone(tx, id), ctx);

  it("新事件登记成 pending；还没处理完的重投进来还要处理，处理完（done）的丢弃", async () => {
    const w = await openWorkspace();
    expect(await register(w, "e1")).toBe(true);
    expect(await seen(w)).toEqual([{ id: "e1", at: AT, status: "pending" }]);
    // 处理到一半（没标 done）时重投：记录还是那一条，仍然要处理
    expect(await register(w, "e1")).toBe(true);
    expect(await seen(w)).toHaveLength(1);
    await done(w, "e1");
    expect(await seen(w)).toEqual([{ id: "e1", at: AT, status: "done" }]);
    expect(await register(w, "e1")).toBe(false);
    await w.close();
  });

  it("旧格式（只有 id、没有状态字段）读进来当作处理完：不重放，也不报错", async () => {
    const w = await openWorkspace();
    // 升级之前的版本写下的记录：只有 id 和时刻
    await w.session.commit(async (tx) => {
      (await tx.doc(InboundSeenDoc)).items.push({ id: "old1", at: "2026-11-01T00:00:00.000Z" });
    }, ctx);
    expect(inboundSeenDone((await seen(w))[0]!)).toBe(true);
    expect(await register(w, "old1")).toBe(false);
    expect(await seen(w)).toHaveLength(1);
    // 新事件照常登记
    expect(await register(w, "new1")).toBe(true);
    expect((await seen(w)).map((e) => e.id)).toEqual(["old1", "new1"]);
    await w.close();
  });

  it("这次处理发过的回复记在记录上：没处理完的那次发过的，重投进来时交还给处理的一方", async () => {
    const w = await openWorkspace();
    expect(await w.session.commit((tx) => commitInboundSeen(tx, "e1", AT), ctx)).toEqual({ replies: [] });
    for (const key of ["k1", "k2"]) await w.session.commit((tx) => commitInboundReply(tx, "e1", key), ctx);
    expect((await seen(w))[0]?.replies).toEqual(["k1", "k2"]);
    // 上一次没走完就重投：登记时把上次发过的键交还回去（重新处理时这几条不再发）
    expect(await w.session.commit((tx) => commitInboundSeen(tx, "e1", AT), ctx)).toEqual({ replies: ["k1", "k2"] });
    // 有界：只留最近的一些（k1、k2 被挤出去）
    for (let i = 0; i < INBOUND_REPLIES_LIMIT; i++) await w.session.commit((tx) => commitInboundReply(tx, "e1", `n${i}`), ctx);
    const replies = (await seen(w))[0]?.replies ?? [];
    expect(replies).toHaveLength(INBOUND_REPLIES_LIMIT);
    expect(replies[0]).toBe(`n0`);
    expect(replies.at(-1)).toBe(`n${INBOUND_REPLIES_LIMIT - 1}`);
    // 记录不在了（被上限挤出去）：什么都不做
    await expect(w.session.commit((tx) => commitInboundReply(tx, "gone", "k"), ctx)).resolves.toBeUndefined();
    await w.close();
  });

  it("有界：超过上限时最旧的被挤出去", async () => {
    const w = await openWorkspace();
    for (let i = 0; i < INBOUND_SEEN_LIMIT + 5; i++) await register(w, `e${i}`);
    const items = await seen(w);
    expect(items).toHaveLength(INBOUND_SEEN_LIMIT);
    expect(items[0]?.id).toBe("e5");
    expect(items.at(-1)?.id).toBe(`e${INBOUND_SEEN_LIMIT + 4}`);
    await w.close();
  });

  it("commitInboundTaskId 把记录绑到那道题上：pending 重投时读得回来，done 的照旧丢弃", async () => {
    const w = await openWorkspace();
    expect(await w.session.commit((tx) => commitInboundSeen(tx, "e1", AT), ctx)).toEqual({ replies: [] });
    // 记录不在了（被上限挤出去）：什么都不做，同 commitInboundReply 的写法
    await expect(w.session.commit((tx) => commitInboundTaskId(tx, "gone", 1), ctx)).resolves.toBeUndefined();
    await w.session.commit((tx) => commitInboundTaskId(tx, "e1", 42), ctx);
    expect((await seen(w))[0]?.taskId).toBe(42);
    // 上一次没走完（信号提交之前崩了）的重投：taskId 交还给处理的一方——只投那道题，不再走路由
    expect(await w.session.commit((tx) => commitInboundSeen(tx, "e1", AT), ctx)).toEqual({ replies: [], taskId: 42 });
    // 处理完（done）的重投照旧丢弃，taskId 不改变这一点
    await done(w, "e1");
    expect(await w.session.commit((tx) => commitInboundSeen(tx, "e1", AT), ctx)).toBeUndefined();
    await w.close();
  });
});
