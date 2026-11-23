import { afterAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import type { Storage } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Workspace } from "../src/workspace.ts";

const ctx = BACKGROUND_CONTEXT;

/** 临时 SQLite 文件路径（run 之间递增避免复用）。 */
let tmpCounter = 0;
async function openSqlite(): Promise<Storage> {
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  tmpCounter += 1;
  return openNodeSqliteStorage(join(tmpdir(), `learnloop-test-${Date.now()}-${tmpCounter}.sqlite`));
}
const opened: Storage[] = [];
afterAll(async () => {
  for (const s of opened) await s.close(ctx).catch(() => {});
});

describe("Workspace 持久化（SQLite）", () => {
  it("close 后重新打开，mastery 证据完整恢复", async () => {
    const db = join(tmpdir(), `learnloop-persist-${Date.now()}.sqlite`);
    rmSync(db, { force: true });
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");

    // 第一段：写入两条证据 → done
    const storage1 = await openNodeSqliteStorage(db);
    const w1 = await Workspace.open(createSession(storage1), ctx);
    const rootId = w1.rootConversationId;
    await w1.recordEvidence("ka/lc0053", "code-problem", true, "12/12");
    await w1.recordEvidence("ka/lc0053", "code-problem", true);
    expect((await w1.mastery())["ka/lc0053"]?.state).toBe("done");
    await w1.close();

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
    const db = join(tmpdir(), `learnloop-unjudged-${Date.now()}.sqlite`);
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
    await w.recordEvidence("ka/x", "quiz", true);
    await w.recordEvidence("ka/x", "quiz", true);
    expect((await w.mastery())["ka/x"]?.state).toBe("done");
    await w.close();
  });
});
