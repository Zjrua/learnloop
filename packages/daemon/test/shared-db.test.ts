import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireDaemonLock, nextIdInDb, sharingIds } from "../src/shared-db.ts";
import { openSharedStorage } from "@learnloop/durable";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-share-"));
  dirs.push(dir);
  return join(dir, "loop.sqlite");
};

/** 开一个「进程」：一个独立的存储 + 会话。同一个库文件开几个，就相当于几个进程同时开着它。 */
async function processOn(db: string, shared: boolean): Promise<{ session: ReturnType<typeof createSession>; storage: Storage }> {
  const raw = await openNodeSqliteStorage(db);
  const storage = shared ? sharingIds(raw) : raw;
  return { session: createSession(storage), storage: raw };
}
const conversations = async (storage: Storage): Promise<number> =>
  (await storage.scanConversations({}, 100, undefined, ctx)).items.length;

describe("共用一个库：id 计数器", () => {
  it("nextIdInDb 认得出 pi-durable 的内部结构；新建记录后它会往前走（升级 pi-durable 后这里先红）", async () => {
    const db = tempDb();
    const { session, storage } = await processOn(db, false);
    const before = await nextIdInDb(storage);
    expect(before).toEqual(expect.any(Number));
    await session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    expect(await nextIdInDb(storage)).toBeGreaterThan(before as number);
    await session.close(ctx);
    // 不是 SQLite 存储：取不到就说取不到，不抛
    expect(await nextIdInDb({} as Storage)).toBeUndefined();
  });

  it("另一个进程新建了记录之后，这边再发 id 不撞号", async () => {
    const db = tempDb();
    // 两个「进程」同时开着库：先都读过一遍（计数器此刻相同）
    const daemon = await processOn(db, true);
    const cli = await processOn(db, false);
    expect(await conversations(daemon.storage)).toBe(0);

    // 终端里：learnloop study 每次新建一个学习对话、追加 entry
    for (let i = 0; i < 3; i++) {
      await cli.session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    }
    // daemon：建一个新任务 / 会话
    await daemon.session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);

    const third = await processOn(db, false);
    expect(await conversations(third.storage)).toBe(4);
    await daemon.session.close(ctx);
    await cli.session.close(ctx);
    await third.session.close(ctx);
  });

  it("不包一层的话会撞号：pi-durable 把它当作致命错误，整个会话报废（这正是要包的原因）", async () => {
    const db = tempDb();
    const a = await processOn(db, false);
    const b = await processOn(db, false);
    await b.session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    await expect(a.session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx)).rejects.toThrow();
    await expect(a.session.closed).resolves.toMatchObject({ kind: "failed" });
    await b.session.close(ctx);
  });

  it("openSharedStorage 出的存储同样不撞号：另一个进程新建了记录之后，这边再发 id 不撞", async () => {
    const db = tempDb();
    // daemon / CLI 的 openWritable / scripts 实际用的打开方式：包好 sharingIds 的存储
    const daemon = createSession(await openSharedStorage(db));
    const cli = await processOn(db, false);
    await cli.session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    await daemon.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    const third = await processOn(db, false);
    expect(await conversations(third.storage)).toBe(2);
    await daemon.close(ctx);
    await cli.session.close(ctx);
    await third.session.close(ctx);
  });
});

describe("一个库一个 daemon（锁文件）", () => {
  it("同一个库认领两次：第二次被挡下，并说清楚是谁占着；放掉之后就能再认领", async () => {
    const db = tempDb();
    const first = await acquireDaemonLock(db);
    await expect(acquireDaemonLock(db)).rejects.toThrow(new RegExp(`另一个 daemon 正在用这个库（PID ${process.pid}`));
    await first.release();
    const second = await acquireDaemonLock(db);
    await second.release();
    // 放两次不报错，锁文件也没留下
    await second.release();
    await expect(acquireDaemonLock(db)).resolves.toBeDefined();
  });

  it("持有者已经不在了，或锁文件坏了：直接接管", async () => {
    const db = tempDb();
    // 一个已经退出的进程的 PID
    const gone = spawnSync(process.execPath, ["-e", ""], { cwd: fileURLToPath(new URL("../../", import.meta.url)) });
    writeFileSync(`${db}.daemon.lock`, JSON.stringify({ pid: gone.pid, at: "2026-11-24T00:00:00.000Z" }), "utf8");
    const taken = await acquireDaemonLock(db);
    await taken.release();

    writeFileSync(`${db}.daemon.lock`, "not json", "utf8");
    const repaired = await acquireDaemonLock(db);
    await repaired.release();
  });

  it("两个 daemon 同时抢同一个库：恰好一个认领成功，另一个立刻被挡下", async () => {
    const db = tempDb();
    // 以前是「先读一眼、再写临时文件、rename 过去」：两边都读到没人持有，两个 rename 都成功，两个 daemon 都起来了。
    // 认领必须是原子的——抢不到的那一方在创建这一步就输。
    const results = await Promise.allSettled([acquireDaemonLock(db), acquireDaemonLock(db)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const no = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(no).toHaveLength(1);
    expect((no[0]!.reason as Error).message).toContain("另一个 daemon");
    // 败方从头到尾没拿到锁，胜方的锁完好无损：放掉之后还能再认领
    const winner = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireDaemonLock>>>).value;
    await winner.release();
    await expect(acquireDaemonLock(db)).resolves.toBeDefined();
  });

  it("锁被别人接管之后，前任晚到的 release 不动它", async () => {
    const db = tempDb();
    // A 认领了锁；之后 A 的进程没了，B 接管（锁文件里换成 B 的 PID——这里随便造一个不是本进程的）
    const a = await acquireDaemonLock(db);
    const gone = spawnSync(process.execPath, ["-e", ""], { cwd: fileURLToPath(new URL("../../", import.meta.url)) });
    writeFileSync(`${db}.daemon.lock`, JSON.stringify({ pid: gone.pid, at: "2026-11-25T00:00:00.000Z" }), "utf8");
    // A 的 release 这时才跑到：锁文件里已经不是自己的 PID，识相地不动它
    await a.release();
    expect(JSON.parse(readFileSync(`${db}.daemon.lock`, "utf8"))).toEqual({
      pid: gone.pid,
      at: "2026-11-25T00:00:00.000Z",
    });
  });
});
