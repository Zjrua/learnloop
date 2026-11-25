import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { GRACE_MS, HEARTBEAT_MS, acquireDaemonLock, nextIdInDb, sharingIds, type DaemonLockOptions } from "../src/shared-db.ts";
import { openSharedStorage } from "@learnloop/durable";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
/** 测试里起过的「别的进程」，afterEach 里收掉 */
const children: { pid: number; stop(): void }[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.stop();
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

/** 一个已经退出的进程的 PID */
const deadPid = (): number | undefined =>
  spawnSync(process.execPath, ["-e", ""], { cwd: fileURLToPath(new URL("../../", import.meta.url)) }).pid;

/** 一个活着的「别的进程」：什么都不干，等着被收掉。 */
function liveProcess(): { pid: number; stop(): void } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const proc = { pid: child.pid ?? -1, stop: () => child.kill() };
  children.push(proc);
  return proc;
}

/** 假时钟 + 挂在它上面的心跳定时器：advance() 把钟拨过去，到点的心跳照常触发（按周期续上）。 */
function fakeClock() {
  let t = Date.now();
  const timers: { next: number; every: number; cb: () => void }[] = [];
  return {
    now: (): number => t,
    options: {
      now: (): number => t,
      setInterval: (cb: () => void, delayMs: number) => {
        const timer = { next: t + delayMs, every: delayMs, cb };
        timers.push(timer);
        return timer;
      },
      clearInterval: (handle: unknown) => {
        const i = timers.indexOf(handle as (typeof timers)[number]);
        if (i >= 0) timers.splice(i, 1);
      },
    } satisfies DaemonLockOptions,
    /** 拨动时钟；返回这段时间里触发的心跳次数 */
    advance(ms: number): number {
      const until = t + ms;
      let fired = 0;
      for (let guard = 0; guard < 1000; guard++) {
        const next = timers.filter((x) => x.next <= until).sort((a, b) => a.next - b.next)[0];
        if (next === undefined) break;
        t = Math.max(t, next.next);
        next.next += next.every;
        next.cb();
        fired += 1;
      }
      t = until;
      return fired;
    },
  };
}

const lockPath = (db: string): string => `${db}.daemon.lock`;
const lockOf = (db: string): { pid?: unknown; at?: unknown } => JSON.parse(readFileSync(lockPath(db), "utf8"));
/** 写一份锁文件，mtime 拨到 ageMs 之前（按假时钟） */
const writeLock = (db: string, body: string, clock: ReturnType<typeof fakeClock>, ageMs: number): void => {
  writeFileSync(lockPath(db), body, "utf8");
  const sec = (clock.now() - ageMs) / 1000;
  utimesSync(lockPath(db), sec, sec);
};
const mtimeOf = (db: string): number => statSync(lockPath(db)).mtimeMs;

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

  it("持有者已经不在了，或锁文件坏了：过了宽限期就接管", async () => {
    const db = tempDb();
    const clock = fakeClock();
    // 一个已经退出的进程的 PID：锁文件刚断气时先等一等（见下一个用例），过了宽限期就接管
    writeLock(db, JSON.stringify({ pid: deadPid(), at: "2026-11-24T00:00:00.000Z" }), clock, GRACE_MS + 1_000);
    const taken = await acquireDaemonLock(db, clock.options);
    expect(lockOf(db).pid).toBe(process.pid);
    await taken.release();

    writeLock(db, "not json", clock, GRACE_MS + 1_000);
    const repaired = await acquireDaemonLock(db, clock.options);
    await repaired.release();
    expect(existsSync(lockPath(db))).toBe(false);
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
    const clock = fakeClock();
    // A 认领了锁；之后 A 的进程没了，B 接管（真的接管一次：锁文件里换成 B 的凭据）
    const a = await acquireDaemonLock(db, clock.options);
    writeLock(db, JSON.stringify({ pid: deadPid(), at: "2026-11-25T00:00:00.000Z" }), clock, GRACE_MS + 1_000);
    const b = await acquireDaemonLock(db, clock.options);
    const bLock = readFileSync(lockPath(db), "utf8");
    // A 的 release 这时才跑到：锁文件里已经不是自己的那一把，识相地不动它
    await a.release();
    expect(readFileSync(lockPath(db), "utf8")).toBe(bLock);
    // B 还持有
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/另一个 daemon 正在用这个库/);
    await b.release();
    expect(existsSync(lockPath(db))).toBe(false);
  });
});

describe("锁文件的宽限期与心跳", () => {
  it("首次启动的空窗口：锁文件建好了还没写内容，这时来认领的被挡下；写完之后（持有者活着）还是被挡下", async () => {
    const db = tempDb();
    const clock = fakeClock();
    // A 刚创建锁文件、还没写完内容
    writeLock(db, "", clock, 0);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/还没写完/);
    // 被挡下的那一个没动锁文件
    expect(readFileSync(lockPath(db), "utf8")).toBe("");
    clock.advance(3_000);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/还没写完/);

    // A 写完了：持有者活着
    const a = liveProcess();
    writeFileSync(lockPath(db), JSON.stringify({ pid: a.pid, at: "2026-11-25T00:00:00.000Z" }), "utf8");
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(new RegExp(`另一个 daemon 正在用这个库（PID ${a.pid}`));
    // 恰好一个持有者：A
    expect(lockOf(db).pid).toBe(a.pid);
  });

  it("陈旧锁：持有者已经不在了——锁文件是 11 秒前的就接管，3 秒前的还在宽限期内，被挡下", async () => {
    const db = tempDb();
    const clock = fakeClock();
    const stale = JSON.stringify({ pid: deadPid(), at: "2026-11-25T00:00:00.000Z" });
    writeLock(db, stale, clock, 3_000);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/宽限/);
    // 宽限期内不动它
    expect(readFileSync(lockPath(db), "utf8")).toBe(stale);

    writeLock(db, stale, clock, 11_000);
    const taken = await acquireDaemonLock(db, clock.options);
    // 恰好一个持有者：接管的那一个
    expect(lockOf(db)).toMatchObject({ pid: process.pid });
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/另一个 daemon 正在用这个库/);
    await taken.release();
  });

  it("锁文件里是合法的 JSON null：当成坏锁处理，不抛 TypeError", async () => {
    const db = tempDb();
    const clock = fakeClock();
    writeLock(db, "null", clock, 1_000);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/还没写完|损坏/);
    writeLock(db, "null", clock, GRACE_MS + 1_000);
    const taken = await acquireDaemonLock(db, clock.options);
    await taken.release();
  });

  it("两个接管者同时抢同一份陈旧锁：恰好一个接成；胜方的锁文件是胜方的，放掉之后还能再认领", async () => {
    const db = tempDb();
    const clock = fakeClock();
    writeLock(db, JSON.stringify({ pid: deadPid(), at: "2026-11-25T00:00:00.000Z" }), clock, GRACE_MS + 1_000);
    const attempts = Array.from({ length: 8 }, () => acquireDaemonLock(db, clock.options));
    const results = await Promise.allSettled(attempts);
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireDaemonLock>>>[];
    const no = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(no).toHaveLength(7);
    for (const r of no) expect((r.reason as Error).message).toContain("另一个 daemon");
    // 胜方的锁文件完好：是它自己的，别的接管者没留下东西（没有空文件、没有挪走的残片）
    expect(lockOf(db)).toMatchObject({ pid: process.pid });
    expect(readdirSync(dirname(db)).filter((f) => f.includes("daemon.lock"))).toEqual([basename(lockPath(db))]);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/另一个 daemon 正在用这个库/);
    await ok[0]!.value.release();
    expect(existsSync(lockPath(db))).toBe(false);
    await expect(acquireDaemonLock(db, clock.options)).resolves.toBeDefined();
  });

  it("五个真正的进程在同一毫秒抢接管同一份陈旧锁：同一时刻只有一个持有者，现场不留残片", async () => {
    const db = tempDb();
    const clock = fakeClock();
    writeLock(db, JSON.stringify({ pid: deadPid(), at: "2026-11-25T00:00:00.000Z" }), clock, GRACE_MS + 1_000);
    // 每个进程：等到 t0 这一毫秒一起冲进 acquireDaemonLock，接成的拿 0.6 秒再放，把自己的持有区间打出来
    const t0 = Date.now() + 2500;
    const script = `
      const [db, t0, hold, module] = process.argv.slice(1);
      const { acquireDaemonLock } = await import(module);
      const wait = Number(t0) - Date.now();
      if (wait > 40) await new Promise((r) => setTimeout(r, wait - 30));
      while (Date.now() < Number(t0)) {}
      try {
        const lock = await acquireDaemonLock(db);
        const at = Date.now();
        await new Promise((r) => setTimeout(r, Number(hold)));
        await lock.release();
        console.log(\`OK \${at} \${Date.now()}\`);
      } catch {
        console.log("NO");
      }
    `;
    const contender = (): Promise<string> =>
      new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script, db, String(t0), "600", new URL("../src/shared-db.ts", import.meta.url).href],
          { timeout: 60_000 },
          (err, stdout) => (err === null ? resolve(stdout.trim()) : reject(err)),
        );
      });
    const lines = await Promise.all(Array.from({ length: 5 }, contender));
    const held = lines
      .filter((l) => l.startsWith("OK"))
      .map((l) => l.split(" ").slice(1).map(Number) as [number, number])
      .sort((a, b) => a[0] - b[0]);
    expect(lines).toHaveLength(5);
    expect(held.length).toBeGreaterThanOrEqual(1);
    // 谁的持有区间都不跟别人重叠
    for (let i = 1; i < held.length; i++) expect(held[i]![0]).toBeGreaterThanOrEqual(held[i - 1]![1]);
    // 都放完之后现场干净：没有锁文件，也没有挪走陈旧锁时留下的残片
    expect(readdirSync(dirname(db))).toEqual([]);
  }, 60_000);

  it("持有者每隔一阵刷新锁文件的 mtime（心跳）；release 之后不再刷新", async () => {
    const db = tempDb();
    const clock = fakeClock();
    const lock = await acquireDaemonLock(db, clock.options);
    const before = Math.round(mtimeOf(db));
    // 默认每 5 秒一次：拨过 3 个周期，心跳触发了 3 次，mtime 跟着到了现在
    expect(clock.advance(3 * HEARTBEAT_MS)).toBe(3);
    expect(Math.round(mtimeOf(db))).toBe(clock.now());
    expect(clock.now()).toBeGreaterThan(before);
    await lock.release();
    expect(existsSync(lockPath(db))).toBe(false);
    // 心跳定时器已经清掉：再拨钟也不会再触发
    expect(clock.advance(5 * HEARTBEAT_MS)).toBe(0);
  });

  it("释放与认领交叠：A 心跳过几次之后 release，同一刻 B 来认领——最终恰好一个持有者，锁文件不残留成空文件", async () => {
    const db = tempDb();
    const clock = fakeClock();
    const a = await acquireDaemonLock(db, clock.options);
    expect(clock.advance(2 * HEARTBEAT_MS + 1)).toBe(2);

    // A 还没放完：B 被挡下；之后 A 放完，再来一个才能认领
    const [released, bResult] = await Promise.allSettled([a.release(), acquireDaemonLock(db, clock.options)]);
    expect(released.status).toBe("fulfilled");
    if (bResult.status === "fulfilled") await bResult.value.release();
    // 交叠之后：要么没锁文件，要么是一份完好的锁（不会是空文件或残片）
    if (existsSync(lockPath(db))) expect(lockOf(db).pid).toEqual(expect.any(Number));
    const c = await acquireDaemonLock(db, clock.options);
    expect(lockOf(db).pid).toBe(process.pid);
    await expect(acquireDaemonLock(db, clock.options)).rejects.toThrow(/另一个 daemon 正在用这个库/);
    await c.release();
  });
});
