import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireDaemonLock, nextIdInDb, sharingIds } from "../src/shared-db.ts";
import { openSharedStorage } from "@learnloop/durable";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
/** 测试里起过的子进程，afterEach 里收掉 */
const children: ChildProcess[] = [];
afterEach(async () => {
  // 先收进程、后删目录：还在起动的子进程不会往已经删掉的目录里建锁库
  for (const child of children.splice(0)) await stop(child);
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

  it("openSharedStorage 出的存储同样不撞号：另一个进程新建了记录之后，这边再发 id 不撞号", async () => {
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

/** 收掉一个子进程：关掉它的 stdin（持有者借此 release、自己退出），三秒还不走就 SIGKILL。等它退出。 */
function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), 3_000);
    child.once("close", () => {
      clearTimeout(kill);
      resolve();
    });
    child.stdin?.end();
  });
}

/** 一个子进程跑完的结果：退出码、stdout、stderr */
type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string };

/** 起一个真子进程跑 script（ESM，顶层 await 可用），收它的 stdout / stderr / 退出码。
 *  endInput：一起动就关掉它的 stdin——给只该输的竞争者用：万一它认领成了，也会立刻放掉、退出，不会吊住测试。 */
function startChild(
  script: string,
  args: readonly string[],
  endInput = false,
): { child: ChildProcess; done: Promise<Ran>; says(text: string): Promise<void> } {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script, ...args],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  children.push(child);
  let stdout = "";
  let stderr = "";
  let spoken: () => void = () => {};
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    spoken();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  // close 而不是 exit：进程退了，输出也收齐了
  const done = new Promise<Ran>((resolve) => child.once("close", (code) => resolve({ code, stdout, stderr })));
  return {
    child,
    done,
    /** 等它在 stdout 上说出 text；没说就退了，按失败处理 */
    says: (text) =>
      new Promise<void>((resolve, reject) => {
        const check = (): void => {
          if (stdout.includes(text)) resolve();
        };
        spoken = check;
        check();
        void done.then((ran) => reject(new Error(`子进程没等到「${text}」就退出了（退出码 ${ran.code}）：${ran.stderr.trim()}`)));
      }),
  };
}

const MODULE = new URL("../src/shared-db.ts", import.meta.url).href;
const lockFile = (db: string): string => `${db}.daemon.lock.sqlite`;
const legacyLockFile = (db: string): string => `${db}.daemon.lock`;
/** 目录里跟锁有关的东西（名字里带 daemon.lock 的文件） */
const lockEntries = (db: string): string[] => readdirSync(dirname(db)).filter((f) => f.includes("daemon.lock"));
const acquired = (ran: Ran): boolean => ran.stdout.includes("ACQUIRED");
const journalFile = (db: string): string => `${lockFile(db)}-journal`;
/** 被挡下的进程报的话：整个一句，中间没有 PID（持有者那一行没提交，被挡的读不到是谁） */
const BUSY = "另一个 daemon 正在用这个库。一个库同一时刻只能有一个 daemon。";
/** 锁库里那张单行表（acquireDaemonLock 认领时建的） */
const HOLDER = "holder (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, started_at TEXT NOT NULL)";
/** 一个子进程被挡下了：没认领成，以 2 退出，说的是被另一个 daemon 挡了 */
function expectBlocked(ran: Ran): void {
  expect(acquired(ran)).toBe(false);
  expect(ran.code).toBe(2);
  expect(ran.stderr).toContain(BUSY);
  expect(ran.stderr).not.toContain("PID");
}

/** 子进程脚本：认领 db。成了就停住等 stdin 关闭（关了就 release、退出）；不成就把原因写到 stderr、以 2 退出。
 *  synced：先把模块加载完，等到 t0 这一毫秒再冲进 acquireDaemonLock——多个进程同一刻抢。 */
const claimScript = (synced: boolean): string => `
  const [db, module, t0] = process.argv.slice(1);
  const { acquireDaemonLock } = await import(module);
  ${
    synced
      ? `
  const wait = Number(t0) - Date.now();
  if (wait > 40) await new Promise((r) => setTimeout(r, wait - 30));
  while (Date.now() < Number(t0)) {}
  `
      : ""
  }
  try {
    const lock = await acquireDaemonLock(db);
    process.stdout.write("ACQUIRED\\n");
    process.stdin.resume();
    process.stdin.on("end", async () => {
      await lock.release();
      process.exit(0);
    });
  } catch (e) {
    // 写出去之后再退：退得太快，原因会丢
    process.stderr.write(String(e.message) + "\\n", () => process.exit(2));
  }
`;

/** count 个真进程等到同一毫秒一起认领 db：赢的停住等 stdin，输的报了原因就退出。等输的都退了、赢的也报了之后把赢的收掉
 *  （关它的 stdin → 它 release 后自己退出），交回每个进程的结果。 */
async function race(db: string, count: number): Promise<Ran[]> {
  const t0 = Date.now() + 3_000;
  const racers = Array.from({ length: count }, () => startChild(claimScript(true), [db, MODULE, String(t0)]));
  const winners = await Promise.all(racers.map((r) => r.says("ACQUIRED").then(() => r.child, () => undefined)));
  for (const child of winners) child?.stdin?.end();
  return Promise.all(racers.map((r) => r.done));
}

describe("一个库一个 daemon（独立锁库上的 IMMEDIATE 事务）", () => {
  it("同一个库认领两次：第二次被挡下（报错不带 PID）；放掉之后就能再认领", async () => {
    const db = tempDb();
    const first = await acquireDaemonLock(db);
    await expect(acquireDaemonLock(db)).rejects.toThrow(BUSY);
    // 被挡下的那一次开过、关过几个连接：没把持有者的锁带掉——别的进程照样被挡
    expectBlocked(await startChild(claimScript(false), [db, MODULE], true).done);

    await first.release();
    const second = await acquireDaemonLock(db);
    await second.release();
    // 放两次不报错
    await second.release();
    const third = await acquireDaemonLock(db);
    await third.release();
    // 放掉之后目录里只有锁库自己（没提交的事务的 journal 随 ROLLBACK 没了）
    expect(lockEntries(db)).toEqual([basename(lockFile(db))]);
  }, 60_000);

  it("持有者在时别的进程来认领：以非零状态退出，报错说的是被另一个 daemon 挡了", async () => {
    const db = tempDb();
    const lock = await acquireDaemonLock(db);
    expectBlocked(await startChild(claimScript(false), [db, MODULE], true).done);
    // 被挡下的那一个没动锁：持有者还在
    await expect(acquireDaemonLock(db)).rejects.toThrow(BUSY);
    await lock.release();
  }, 60_000);

  it("持有者被 SIGKILL：锁随进程立刻释放，下一个认领不用等", async () => {
    const db = tempDb();
    const holder = startChild(claimScript(false), [db, MODULE]);
    await holder.says("ACQUIRED");
    holder.child.kill("SIGKILL");
    await holder.done;
    // 不加任何等待
    const startedAt = Date.now();
    const lock = await acquireDaemonLock(db);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    // 现在持有的是这一个：别的进程照样被挡
    expectBlocked(await startChild(claimScript(false), [db, MODULE], true).done);
    await lock.release();
  }, 60_000);

  /** 抢之前的锁库状态。已有 holder 表：认领时 CREATE TABLE IF NOT EXISTS 是空操作，只剩 INSERT OR IGNORE 那一步。 */
  const STATES: readonly (readonly [string, (lock: string) => void])[] = [
    ["全新的锁库", (): void => {}],
    [
      "已有 holder 表的锁库",
      (lock): void => {
        const conn = new DatabaseSync(lock);
        conn.exec(`CREATE TABLE ${HOLDER}`);
        conn.close();
      },
    ],
  ];
  for (const count of [2, 4, 8]) {
    for (const [state, prepare] of STATES) {
      it(`${count} 个真正的进程在同一毫秒抢${state}，5 轮：每轮恰好一个赢家，其余被挡下`, async () => {
        const base = tempDb();
        for (let round = 0; round < 5; round++) {
          // 每轮一个新目录、一个新锁库
          const db = join(dirname(base), `round-${round}`, "loop.sqlite");
          mkdirSync(dirname(db));
          prepare(lockFile(db));
          // 所有进程都报了结果之后才数赢家（赢家那时还持着），然后才放
          const runs = await race(db, count);
          const won = runs.filter(acquired);
          expect(won, `第 ${round} 轮`).toHaveLength(1);
          expect(won[0]?.code).toBe(0);
          for (const lost of runs) if (!acquired(lost)) expectBlocked(lost);
          // 赢的收掉之后现场干净：目录里只有锁库，那一行没留下（留下了下一次就插不进），锁能再认领
          expect(lockEntries(db), `第 ${round} 轮`).toEqual([basename(lockFile(db))]);
          const lock = await acquireDaemonLock(db);
          await lock.release();
        }
      }, 120_000);
    }
  }

  it("别的进程只是短暂拿着锁库的读锁（同一刻来抢的对方正要退出）：认领照样成功，不被它挡下", async () => {
    const db = tempDb();
    // 读锁就是 SHARED。认领只要 RESERVED（BEGIN IMMEDIATE），不用升到 EXCLUSIVE，别的连接拿着读锁也挡不住它
    // （BEGIN EXCLUSIVE 就不一样了：得等所有 SHARED 都放掉）。
    const reader = startChild(
      `
      import { DatabaseSync } from "node:sqlite";
      const conn = new DatabaseSync(process.argv[1]);
      conn.exec("BEGIN");
      conn.prepare("SELECT count(*) FROM sqlite_schema").get();
      process.stdout.write("READING\\n");
      setTimeout(() => { conn.close(); process.exit(0); }, 40);
      `,
      [lockFile(db)],
    );
    await reader.says("READING");
    const lock = await acquireDaemonLock(db);
    await reader.done;
    // 现在持有的是这一个：别的进程照样被挡
    expectBlocked(await startChild(claimScript(false), [db, MODULE], true).done);
    await lock.release();
  }, 60_000);

  it("锁库是另一个文件：daemon 持有锁时 pi-durable 照常开业务库、写会话，第二个认领照样被挡", async () => {
    const db = tempDb();
    const lock = await acquireDaemonLock(db);
    // daemon 开业务库：startDaemon 里走的就是这条路（Harness.open 包在外面）
    const daemon = createSession(await openSharedStorage(db));
    await daemon.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    // 业务库开着、写着，锁还是同一个 daemon 的
    await expect(acquireDaemonLock(db)).rejects.toThrow(BUSY);
    await daemon.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    // 终端里的命令（另一个存储对象）读得到 daemon 写的
    const cli = await processOn(db, false);
    expect(await conversations(cli.storage)).toBe(2);
    await cli.session.close(ctx);
    await daemon.close(ctx);
    await lock.release();
    const next = await acquireDaemonLock(db);
    await next.release();
  });

  it("锁库坏了（不是一个 SQLite 文件）：报「认领不了」和它的路径，不报被别的 daemon 挡了", async () => {
    const db = tempDb();
    writeFileSync(lockFile(db), "not a database", "utf8");
    const error = await acquireDaemonLock(db).then(undefined, (e: Error) => e.message);
    expect(error).toContain(`认领不了锁库 ${lockFile(db)}`);
    expect(error).not.toContain("另一个 daemon");
  });

  it("旧方案的锁文件（<db>.daemon.lock）还在，但里面已经没有活着的 daemon：认领时顺手清掉", async () => {
    const db = tempDb();
    for (const content of [
      // 记着的进程已经不在了
      JSON.stringify({ pid: 2147483647, at: "2026-11-24T00:00:00.000Z" }),
      // 旧版本刚建了文件、还没写完：空的，或者只写了半截
      "",
      '{"pid":12',
      // 内容不是它该有的样子
      "null",
      JSON.stringify({ pid: "1234", at: "2026-11-24T00:00:00.000Z" }),
    ]) {
      writeFileSync(legacyLockFile(db), content, "utf8");
      const lock = await acquireDaemonLock(db);
      expect(existsSync(legacyLockFile(db))).toBe(false);
      await lock.release();
    }
  });

  it("旧方案的锁文件里记着一个还活着的进程：上一版的 daemon 还开着这个库——拒绝启动、不动它的文件；它退了之后再认领就成功", async () => {
    const db = tempDb();
    const legacy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    children.push(legacy);
    await once(legacy, "spawn");
    if (legacy.pid === undefined) throw new Error("子进程没起来");
    const content = JSON.stringify({ pid: legacy.pid, at: "2026-11-24T00:00:00.000Z" });
    writeFileSync(legacyLockFile(db), content, "utf8");

    await expect(acquireDaemonLock(db)).rejects.toThrow(new RegExp(`上一个版本的 daemon（PID ${legacy.pid}）`));
    // 它的锁文件原样留着；新方案的锁库也没建
    expect(readFileSync(legacyLockFile(db), "utf8")).toBe(content);
    expect(lockEntries(db)).toEqual([basename(legacyLockFile(db))]);

    legacy.kill("SIGKILL");
    await once(legacy, "close");
    const lock = await acquireDaemonLock(db);
    expect(existsSync(legacyLockFile(db))).toBe(false);
    await lock.release();
  }, 60_000);

  it("锁库是 <db>.daemon.lock.sqlite：持有期间目录里跟锁有关的只有它和它的 journal，放掉之后 journal 没了", async () => {
    const db = tempDb();
    const lock = await acquireDaemonLock(db);
    expect(existsSync(lockFile(db))).toBe(true);
    expect(existsSync(legacyLockFile(db))).toBe(false);
    // 没提交的事务里写过东西：journal 热着。锁库不是 WAL（没有 -wal / -shm）
    expect(lockEntries(db).filter((f) => f !== basename(journalFile(db)))).toEqual([basename(lockFile(db))]);
    await lock.release();
    expect(lockEntries(db)).toEqual([basename(lockFile(db))]);
  });

  it("持有者开着 IMMEDIATE 事务、插了行、没提交时被 SIGKILL（留下它的 journal）：下一个认领照样立即成功", async () => {
    const db = tempDb();
    // 照 acquireDaemonLock 里的 SQL 摆出「认领成了、还没放」的现场：开着的事务没提交
    const midway = `
      import { DatabaseSync } from "node:sqlite";
      const conn = new DatabaseSync(process.argv[1]);
      conn.exec("PRAGMA busy_timeout = 200");
      conn.exec("BEGIN IMMEDIATE");
      conn.exec("CREATE TABLE IF NOT EXISTS ${HOLDER}");
      conn.prepare("INSERT OR IGNORE INTO holder (id, pid, started_at) VALUES (1, ?, ?)").run(process.pid, "2026-11-26T00:00:00.000Z");
      process.stdout.write("MIDWAY\\n");
      process.stdin.resume();
    `;
    const holder = startChild(midway, [lockFile(db)]);
    await holder.says("MIDWAY");
    holder.child.kill("SIGKILL");
    await holder.done;
    expect(existsSync(journalFile(db))).toBe(true);
    // 不加任何等待
    const startedAt = Date.now();
    const lock = await acquireDaemonLock(db);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    // 现在持有的是这一个：别的进程照样被挡
    expectBlocked(await startChild(claimScript(false), [db, MODULE], true).done);
    await lock.release();
  }, 60_000);

  it("holder 表里已经有一行提交过的记录：插不进自己那一行，照被挡下处理，也没把锁攥在手里", async () => {
    const db = tempDb();
    const conn = new DatabaseSync(lockFile(db));
    conn.exec(`CREATE TABLE ${HOLDER}`);
    conn.prepare("INSERT INTO holder (id, pid, started_at) VALUES (1, ?, ?)").run(2147483647, "2026-11-26T00:00:00.000Z");
    conn.close();
    await expect(acquireDaemonLock(db)).rejects.toThrow(BUSY);
    // 被挡下的那一次回滚、关了连接：清掉那一行之后，同一个进程立刻认领成功
    const clean = new DatabaseSync(lockFile(db));
    clean.exec("DELETE FROM holder");
    clean.close();
    const lock = await acquireDaemonLock(db);
    await lock.release();
  });
});
