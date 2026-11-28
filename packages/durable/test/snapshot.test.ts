import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Workspace, type MasteryValue } from "../src/workspace.ts";
import { EMPTY_READER, openSnapshot, replayMasteryAsOfDate } from "../src/snapshot.ts";

const ctx = BACKGROUND_CONTEXT;
const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sidecars = (db: string) => [`${db}-wal`, `${db}-shm`].filter(existsSync);

/** 本文件独占的临时目录：库、快照都放这里，断言目录内容时不受并行测试影响。 */
const dir = mkdtempSync(join(tmpdir(), "learnloop-snapshot-test-"));
const made: string[] = [];
afterAll(() => {
  for (const p of made) rmSync(p, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

/** 建一个临时库并写入 `evidence` 条证据（ka/a0、ka/a1…），正常关闭后返回路径。 */
async function makeDb(name: string, evidence: number): Promise<string> {
  const db = join(dir, `${name}.sqlite`);
  const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
  for (let i = 0; i < evidence; i++) await ws.recordEvidence(`ka/a${i}`, "quiz", true, `n${i}`);
  await ws.close();
  return db;
}

describe("openSnapshot（只读快照）", () => {
  it("读到一致内容；原库字节不变、目录里不新增旁文件；close 后快照消失", async () => {
    const db = await makeDb("plain", 2);
    const before = sha256(db);
    const filesBefore = readdirSync(dir).sort();
    expect(sidecars(db)).toEqual([]);

    const reader = await openSnapshot(db, { dir });
    const mastery = await reader.mastery();
    expect(Object.keys(mastery).sort()).toEqual(["ka/a0", "ka/a1"]);
    expect(mastery["ka/a1"]?.evidence[0]?.note).toBe("n1");
    expect(await reader.unjudged()).toEqual({});
    expect(readdirSync(dir).some((f) => f.startsWith("learnloop-snapshot-"))).toBe(true);
    await reader.close();

    expect(readdirSync(dir).sort()).toEqual(filesBefore);
    expect(sha256(db)).toBe(before);
  });

  it("原库有未落盘的 WAL 内容时，也读得到已提交的最新状态", async () => {
    const db = await makeDb("wal", 1);
    // 另一个可写连接保持打开：它之后的写入可能还在 -wal 里
    const writer = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
    await writer.recordEvidence("ka/late", "quiz", true, "late");
    expect(sidecars(db).length).toBeGreaterThan(0);

    const reader = await openSnapshot(db, { dir });
    expect(Object.keys(await reader.mastery()).sort()).toEqual(["ka/a0", "ka/late"]);
    await reader.close();
    await writer.close();
  });

  it("库文件不存在 → 抛错；EMPTY_READER 读出来都是空", async () => {
    await expect(openSnapshot(join(dir, "absent.sqlite"), { dir })).rejects.toThrow(/不存在/);
    const empty = EMPTY_READER;
    expect(await empty.mastery()).toEqual({});
    expect(await empty.unjudged()).toEqual({});
    expect(await empty.interest()).toEqual({ tagWeights: {}, weaknessSignals: [] });
    expect(await empty.rootEntryIds()).toEqual([]);
    expect(await empty.masteryAsOf(1 as never)).toEqual({});
    await empty.close();
  });

  it("读到 interest()、rootEntryIds() 与 masteryAsOf(entryId) 历史快照", async () => {
    const db = join(dir, "history-interest.sqlite");
    const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
    const e1 = await ws.appendEntry(ws.rootConversationId, "user", [{ role: "user", content: "day1" }]);
    await ws.recordEvidence("ka/h1", "quiz", true, "p1", "2026-11-20");
    const e2 = await ws.appendEntry(ws.rootConversationId, "assistant", [{ role: "assistant", content: "day2" }]);
    await ws.recordEvidence("ka/h1", "quiz", true, "p2", "2026-11-21");
    await ws.recordInterestSignal({
      id: "snap-sig",
      at: "2026-11-21T10:00:00.000Z",
      source: "chat",
      summary: "注意力缩放因子",
      relatedAtomId: "ka/ml-attn",
      tags: ["ml"],
    });
    await ws.close();

    const reader = await openSnapshot(db, { dir });
    try {
      const entryIds = await reader.rootEntryIds();
      expect(entryIds).toEqual([e1, e2]);
      expect((await reader.masteryAsOf(e1))["ka/h1"]).toBeUndefined();
      expect((await reader.masteryAsOf(e2))["ka/h1"]?.state).toBe("learning");
      expect((await reader.mastery())["ka/h1"]?.state).toBe("done");
      expect(await reader.interest()).toEqual({
        tagWeights: { ml: { weight: 1, updatedAt: "2026-11-21T10:00:00.000Z" } },
        weaknessSignals: [
          {
            id: "snap-sig",
            at: "2026-11-21T10:00:00.000Z",
            source: "chat",
            summary: "注意力缩放因子",
            relatedAtomId: "ka/ml-attn",
            tags: ["ml"],
            status: "open",
          },
        ],
      });
    } finally {
      await reader.close();
    }
  });
});

describe("replayMasteryAsOfDate（纯函数历史回放）", () => {
  it("按截止日过滤证据并重演跨天连续 2 次通过规则、同日不升级、done 后失败不降级与 import-done 单条 done", () => {
    const full: MasteryValue = {
      "ka/normal": {
        state: "done",
        lastPassedAt: "2026-11-21",
        evidence: [
          { at: "2026-11-20", check: "quiz", passed: true, note: "day1-1" },
          { at: "2026-11-20", check: "quiz", passed: true, note: "day1-2-same-day" },
          { at: "2026-11-21", check: "quiz", passed: true, note: "day2" },
          { at: "2026-11-25", check: "quiz", passed: false, note: "review-fail" },
        ],
      },
      "ka/imported": {
        state: "done",
        lastPassedAt: "2026-09-22",
        evidence: [{ at: "2026-09-22", check: "feynman", passed: true, note: "imported" }],
      },
      "ka/fail-only": {
        state: "learning",
        evidence: [{ at: "2026-11-22", check: "quiz", passed: false, note: "oops" }],
      },
    };

    // 2026-09-21：全部未开始
    expect(replayMasteryAsOfDate(full, "2026-09-21")).toEqual({});

    // 2026-09-22：import-done 单条通过即恢复 done
    expect(replayMasteryAsOfDate(full, "2026-09-22")).toEqual({
      "ka/imported": {
        state: "done",
        lastPassedAt: "2026-09-22",
        evidence: [{ at: "2026-09-22", check: "feynman", passed: true, note: "imported" }],
      },
    });

    // 2026-11-20：同日连过 2 次仍是 learning
    const day1 = replayMasteryAsOfDate(full, "2026-11-20");
    expect(day1["ka/normal"]?.state).toBe("learning");
    expect(day1["ka/normal"]?.evidence).toHaveLength(2);
    expect(day1["ka/normal"]?.lastPassedAt).toBe("2026-11-20");
    expect(day1["ka/fail-only"]).toBeUndefined();

    // 2026-11-21：跨天通过升级为 done
    const day2 = replayMasteryAsOfDate(full, "2026-11-21");
    expect(day2["ka/normal"]?.state).toBe("done");
    expect(day2["ka/normal"]?.evidence).toHaveLength(3);
    expect(day2["ka/normal"]?.lastPassedAt).toBe("2026-11-21");

    // 2026-11-25：done 后复习失败保持 done 且 lastPassedAt 不变；仅失败的原子无 lastPassedAt
    const day5 = replayMasteryAsOfDate(full, "2026-11-25");
    expect(day5["ka/normal"]?.state).toBe("done");
    expect(day5["ka/normal"]?.lastPassedAt).toBe("2026-11-21");
    expect(day5["ka/normal"]?.evidence).toHaveLength(4);
    expect(day5["ka/fail-only"]).toEqual({
      state: "learning",
      evidence: [{ at: "2026-11-22", check: "quiz", passed: false, note: "oops" }],
    });

    // 东八区凌晨 01:00（UTC 前一日 17:00）按本地日期切到次日
    const tzCutoff = replayMasteryAsOfDate(full, "2026-11-20T17:00:00.000Z");
    expect(tzCutoff["ka/normal"]?.state).toBe("done");
  });
});
