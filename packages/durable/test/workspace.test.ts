import { describe, expect, it } from "vitest";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace } from "../src/workspace.ts";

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
