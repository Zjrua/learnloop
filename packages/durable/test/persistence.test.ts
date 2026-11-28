import { afterAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace } from "../src/workspace.ts";

const ctx = BACKGROUND_CONTEXT;

/** 本文件建过的临时库：afterAll 统一删掉（连同 -wal / -shm），不在系统临时目录里留垃圾。 */
const made: string[] = [];
const tmpDb = (name: string): string => {
  const path = join(tmpdir(), `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
  made.push(path);
  return path;
};
afterAll(() => {
  for (const path of made) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  }
});


describe("Workspace 持久化（SQLite）", () => {
  it("close 后重新打开，mastery 证据完整恢复", async () => {
    const db = tmpDb("learnloop-persist");
    rmSync(db, { force: true });
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");

    // 第一段：跨天写入两条通过证据 → done
    const storage1 = await openNodeSqliteStorage(db);
    const w1 = await Workspace.open(createSession(storage1), ctx);
    let rootId: typeof w1.rootConversationId;
    try {
      rootId = w1.rootConversationId;
      await w1.recordEvidence("ka/lc0053", "code-problem", true, "12/12", "2026-11-20");
      await w1.recordEvidence("ka/lc0053", "code-problem", true, undefined, "2026-11-21");
      expect((await w1.mastery())["ka/lc0053"]?.state).toBe("done");
    } finally {
      await w1.close();
    }

    // 第二段：新进程式重开，全部状态在
    const storage2 = await openNodeSqliteStorage(db);
    const w2 = await Workspace.open(createSession(storage2), ctx);
    expect(w2.rootConversationId).toBe(rootId);
    const m = await w2.mastery();
    expect(m["ka/lc0053"]?.state).toBe("done");
    expect(m["ka/lc0053"]?.evidence).toHaveLength(2);
    expect(m["ka/lc0053"]?.evidence[0]?.note).toBe("12/12");
    // 还能继续记
    await w2.recordEvidence("ka/lc0146", "feynman", false, "讲不清 LRU 淘汰");
    expect((await w2.mastery())["ka/lc0146"]?.state).toBe("learning");
    await w2.close();
  });

  it("close 后重新打开，未判定项完整恢复（session 级文档也落 SQLite）", async () => {
    const db = tmpDb("learnloop-unjudged");
    rmSync(db, { force: true });
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");

    const w1 = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
    await w1.recordUnjudged("ka/lc0053", "code-problem", "faulted", "无法执行: spawn ENOENT", "2026-11-22");
    await w1.close();

    const w2 = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
    expect(await w2.unjudged()).toEqual({
      "ka/lc0053": [{ at: "2026-11-22", check: "code-problem", reason: "faulted", detail: "无法执行: spawn ENOENT" }],
    });
    // 未判定项不是证据：mastery 里没有它
    expect((await w2.mastery())["ka/lc0053"]).toBeUndefined();
    await w2.close();
  });

  it("MemoryStorage 同 session 行为一致（对照）", async () => {
    const w = await Workspace.open(createSession(new MemoryStorage()), ctx);
    await w.recordEvidence("ka/x", "quiz", true, undefined, "2026-11-20");
    await w.recordEvidence("ka/x", "quiz", true, undefined, "2026-11-21");
    expect((await w.mastery())["ka/x"]?.state).toBe("done");
    await w.close();
  });
});
