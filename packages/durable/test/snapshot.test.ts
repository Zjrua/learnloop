import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Workspace } from "../src/workspace.ts";
import { EMPTY_READER, openSnapshot } from "../src/snapshot.ts";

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
    await empty.close();
  });
});
