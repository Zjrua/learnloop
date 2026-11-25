/** daemon 怎么打开它的库：这个库不是 daemon 独占的。
 *
 * 学生在终端里跑的 learnloop 命令是第二个写进程：study 每次新建一个会话、往里追加 entry，check / review 改证据链。
 * 「与别的进程共用一个库」的存储打开方式（id 计数器对齐、文档不缓存）在 @learnloop/durable 的
 * shared-storage.ts——daemon、CLI 的 openWritable、scripts 的写脚本都从那里拿；本文件只剩 daemon 特有的部分：
 * 一个库同一时刻只起一个 daemon 的锁（acquireDaemonLock）。
 *
 * 锁为什么不借 fs-ext / proper-lockfile：它们要原生绑定（flock），得编译、跨平台不稳；本机 Node 22 的 fs
 * 也没有 flock。所以不引任何锁原语，借 SQLite 自己的文件锁：
 *
 *  - 锁是库旁边一个独立的 SQLite 库（<db>.daemon.lock.sqlite）。它和业务库是两个文件，pi-durable 开业务库
 *    不受影响。
 *  - 认领 = 在锁库里开一个 IMMEDIATE 事务、往 holder 表（至多一行，id = 1）里 INSERT OR IGNORE 自己那一行，
 *    插得进去才算认领成功。BEGIN IMMEDIATE 原子拿到 RESERVED 锁：同一刻冲进来的进程只有一个进得了这个事务，
 *    其余拿到「database is locked」。没有「先读一眼、再动手」——旧方案的锁文件就坏在那两步之间不是原子的。
 *  - 持有 = 这个事务一直不提交、连接一直开着，直到 release 或进程退出。不用 EXCLUSIVE 事务：它要一路升到
 *    EXCLUSIVE，得等同一刻冲进来的对方放掉 SHARED 读锁，真并发下不可靠（两个进程同一毫秒抢，常常两个都被拒）；
 *    「先提交持有者、再开 EXCLUSIVE 持有」的两段式，中间还有一瞬锁是松的。
 *  - 那一行不提交，只在持有者的事务里可见。持有者没了（退出、崩溃、SIGKILL），事务回滚、行消失，内核收回
 *    文件锁，下一个认领自然成功。没有陈旧锁、没有宽限期、没有心跳、没有 rename 接管。代价是被挡下的进程
 *    读不到是谁占着：报错里不带 PID。
 *  - 释放 = ROLLBACK + 关连接。
 *
 * 它挡的是「两个 daemon 同时起」，不防恶意进程——单人工具，够用。 */

export { nextIdInDb, openSharedStorage, sharingIds } from "@learnloop/durable";

import { readFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

/** 认领成功后交回来的东西。release 幂等。 */
export type DaemonLock = { release(): Promise<void> };

/** 锁库：业务库旁边一个独立的 SQLite 文件（*.sqlite 和它的 -journal 都在 .gitignore 里） */
const lockPath = (db: string): string => `${db}.daemon.lock.sqlite`;
/** 旧方案（锁文件里记 PID、靠心跳的 mtime 判生死）留下的东西 */
const legacyLockPath = (db: string): string => `${db}.daemon.lock`;

/** 被挡下时报的话。持有者那一行没提交，被挡下的进程读不到是谁占着——所以不带 PID。 */
const BUSY_MESSAGE = "另一个 daemon 正在用这个库。一个库同一时刻只能有一个 daemon。";

/** 认领撞上锁（database is locked）时最多重试这么久（毫秒），到点就报被挡下。它不是「等别人释放」：
 *  持有者不放，等多久结果都一样，所以只给这么一点。 */
const CLAIM_BUSY_TIMEOUT_MS = 200;

/** 锁库里那张单行表：id 只能是 1，所以至多一行 */
const HOLDER_TABLE = "holder (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, started_at TEXT NOT NULL)";

/** 「database is locked」：别的连接正占着锁库的写锁（BEGIN IMMEDIATE 被挡、等到超时都是这一句） */
const isLocked = (e: unknown): boolean => e instanceof Error && e.message.includes("database is locked");

/** 不是「别人占着」的失败（目录写不了、锁库坏了……）：带上是哪个文件 */
const cannotClaim = (path: string, e: unknown): Error =>
  new Error(`认领不了锁库 ${path}：${e instanceof Error ? e.message : String(e)}`);

/** 放掉一个连接：先回滚（容错——没有开着的事务也不碍事），再关。连接一关，文件锁就没了。 */
function discard(conn: DatabaseSync): void {
  try {
    conn.exec("ROLLBACK");
  } catch {
    // 没有开着的事务
  }
  conn.close();
}

/** 开锁库、认领。认领成了 → 交回开着那个事务的连接（持有）；被挡下（或开不了）→ 什么都不留地抛错。 */
function claim(path: string): DatabaseSync {
  let conn: DatabaseSync | undefined;
  try {
    conn = new DatabaseSync(path);
    conn.exec(`PRAGMA busy_timeout = ${CLAIM_BUSY_TIMEOUT_MS}`);
    // 原子拿 RESERVED：同一刻只有一个进程进得了这个事务。读锁（SHARED）挡不住它。
    conn.exec("BEGIN IMMEDIATE");
    conn.exec(`CREATE TABLE IF NOT EXISTS ${HOLDER_TABLE}`);
    const inserted = conn
      .prepare("INSERT OR IGNORE INTO holder (id, pid, started_at) VALUES (1, ?, ?)")
      .run(process.pid, new Date().toISOString());
    if (inserted.changes === 1) return conn;
  } catch (e) {
    if (conn !== undefined) discard(conn);
    throw isLocked(e) ? new Error(BUSY_MESSAGE) : cannotClaim(path, e);
  }
  // 走到这里：进得了事务，但 holder 里已经有别人那一行——放弃这个事务，照被挡下报
  discard(conn);
  throw new Error(BUSY_MESSAGE);
}

/** 旧方案的锁文件里记着的 daemon 还活着：它的 pid。文件不在了、读不出来、pid 不像话、进程已经不在了 → undefined。 */
async function liveLegacyHolder(path: string): Promise<number | undefined> {
  let pid: unknown;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    pid = typeof parsed === "object" && parsed !== null ? (parsed as { pid?: unknown }).pid : undefined;
  } catch {
    // 文件不在了、是空的、写坏了
    return undefined;
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
  } catch (e) {
    // 存在但没权限发信号：也算活着；只有「没有这个进程」才算死了
    return (e as NodeJS.ErrnoException | undefined)?.code === "EPERM" ? pid : undefined;
  }
  return pid;
}

/** 旧方案留下的锁文件（<db>.daemon.lock，里面是 { pid, at }）：升级后第一次启动时顺手清掉。删不掉也不耽误启动。
 *
 *  但旧版本的 daemon 只认那个文件：它还在跑的话，这里一清、新版本的照常认领，两个 daemon 就同时开着一个库
 *  （重叠写会丢证据、撞 ID）。所以文件里记着的进程还活着就拒绝启动，文件原样留着。 */
async function removeLegacyLock(db: string): Promise<void> {
  const path = legacyLockPath(db);
  const holder = await liveLegacyHolder(path);
  if (holder !== undefined) {
    throw new Error(`上一个版本的 daemon（PID ${holder}）还在用这个库（旧方案的锁文件 ${path}）。先停掉它再启动新版本。`);
  }
  try {
    await rm(path, { force: true });
  } catch {
    // 删不掉就算了
  }
}

/** 认领一个库：同一时刻只能有一个 daemon 开着它。别人占着 → 拒绝，不等、不抢。 */
export async function acquireDaemonLock(db: string): Promise<DaemonLock> {
  const path = lockPath(db);
  await removeLegacyLock(db);
  const conn = claim(path);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      discard(conn);
    },
  };
}
