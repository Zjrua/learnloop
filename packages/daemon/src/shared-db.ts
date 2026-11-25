/** daemon 怎么打开它的库：这个库不是 daemon 独占的。
 *
 * 学生在终端里跑的 learnloop 命令是第二个写进程：study 每次新建一个会话、往里追加 entry，check / review 改证据链。
 * 「与别的进程共用一个库」的存储打开方式（id 计数器对齐、文档不缓存）在 @learnloop/durable 的
 * shared-storage.ts——daemon、CLI 的 openWritable、scripts 的写脚本都从那里拿；本文件只剩 daemon 特有的部分：
 * 一个库同一时刻只起一个 daemon 的锁（acquireDaemonLock）。
 *
 * 锁为什么不借 fs-ext / proper-lockfile：它们要原生绑定（flock），得编译、跨平台不稳；本机 Node 22 的 fs
 * 也没有 flock。所以自己写一套不依赖原语的：锁文件里记 PID，认领是 open(path, "wx") 的原子创建；持有者活着就
 * 挡住别人，并且定时刷新锁文件的 mtime（心跳）；持有者不在了、或者内容读不出来，要等锁文件过了宽限期才许接管。
 * 它挡的是「两个 daemon 同时起」，不防恶意进程——单人工具，够用。 */

export { nextIdInDb, openSharedStorage, sharingIds } from "@learnloop/durable";

import { randomBytes } from "node:crypto";
import { closeSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { unlink } from "node:fs/promises";

/** 认领成功后交回来的东西。release 幂等。 */
export type DaemonLock = { release(): Promise<void> };

export type DaemonLockOptions = {
  /** 宽限期（毫秒）：锁文件在这么久之内被动过、持有者却已经不在了（或内容读不出来）时，不许接管 */
  readonly graceMs?: number;
  /** 心跳间隔（毫秒）：持有者每隔这么久刷新一次锁文件的 mtime */
  readonly heartbeatMs?: number;
  /** 时钟（毫秒时间戳），默认 Date.now */
  readonly now?: () => number;
  /** 心跳定时器：setInterval 返回句柄、交回给 clearInterval。默认是 Node 的那两个（句柄会 unref，不撑着进程）；
   *  测试里换成假时钟上的 */
  readonly setInterval?: (callback: () => void, delayMs: number) => object;
  readonly clearInterval?: (handle: object) => void;
};

/** 宽限期默认 10 秒：盖住首次启动「创建到写完」的空文件窗口，也给同一刻抢占的各方留出分出先后的时间 */
export const GRACE_MS = 10_000;
/** 心跳默认 5 秒：比宽限期短，持有者活着时锁文件不会看起来陈旧 */
export const HEARTBEAT_MS = 5_000;

const lockPath = (db: string): string => `${db}.daemon.lock`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // 存在但没权限发信号：也算活着；只有「没有这个进程」才算死了
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/** 锁文件里记的东西：谁持有（pid）、什么时候认领的（at）、这一把锁的凭据（token：同进程里先后两把锁也分得开）。 */
type LockFile = { pid?: unknown; at?: unknown; token?: unknown };

/** 锁文件现在什么样。读不出内容不算错——holder 留空，由调用方按「坏锁」处理。 */
type LockState =
  | { readonly exists: false }
  | { readonly exists: true; readonly content: string; readonly mtimeMs: number; readonly holder: LockFile | undefined };

function readLock(path: string): LockState {
  try {
    const content = readFileSync(path, "utf8");
    const { mtimeMs } = statSync(path);
    return { exists: true, content, mtimeMs, holder: parseLock(content) };
  } catch {
    return { exists: false };
  }
}

/** 锁文件里记着谁。空文件、坏 JSON、合法的 JSON null、不是对象：一律算读不出来（undefined），不抛。 */
function parseLock(content: string): LockFile | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" && parsed !== null ? (parsed as LockFile) : undefined;
  } catch {
    return undefined;
  }
}

const holderPid = (holder: LockFile | undefined): number | undefined =>
  typeof holder?.pid === "number" && Number.isInteger(holder.pid) && holder.pid > 0 ? holder.pid : undefined;

/** 持有者活着：立刻退出。 */
function busy(path: string, pid: number, at: unknown): Error {
  return new Error(
    `另一个 daemon 正在用这个库（PID ${pid}，${typeof at === "string" ? at : "未知时刻"} 启动）。` +
      `一个库同一时刻只能有一个 daemon。如果它其实已经不在了，删掉 ${path} 再试。`,
  );
}

/** 抢慢了一步：认领的时候别人刚建好锁文件，或者接管的时候被别人先到。 */
const lostRace = (path: string): Error =>
  new Error(`这个库刚被另一个 daemon 认领（${path}）。一个库同一时刻只能有一个 daemon。`);

/** 锁文件还在宽限期内，可是持有者读不出来、或者已经不在了：多半有另一个 daemon 正在启动或正在接管。 */
function tooFresh(path: string, holder: LockFile | undefined, ageMs: number, graceMs: number): Error {
  const waited = Math.ceil((graceMs - ageMs) / 1000);
  const pid = holderPid(holder);
  return new Error(
    pid === undefined
      ? `认领不了这个库：锁文件 ${path} 还没写完或者损坏了，而且是 ${Math.round(ageMs / 1000)} 秒内才动过的——多半是另一个 daemon 正在启动。` +
          `过 ${waited} 秒再试；一直这样的话删掉 ${path} 再试。`
      : `认领不了这个库：上一个 daemon（PID ${pid}）已经不在了，但锁文件 ${path} 是 ${Math.round(ageMs / 1000)} 秒内才动过的，` +
          `可能有另一个 daemon 正在接管（宽限期 ${graceMs / 1000} 秒）。过 ${waited} 秒再试。`,
  );
}

/** 原子地创建锁文件（open 的 wx：只在文件不存在时建得了），返回描述符。已经有人建好了返回 undefined。 */
function create(path: string): number | undefined {
  try {
    return openSync(path, "wx");
  } catch (e) {
    if (errCode(e) !== "EEXIST") throw e;
    return undefined;
  }
}

/** 把误挪走的锁放回原位。原位已经被别人占了（那一点空档里恰好有 daemon 完成了认领）就让给它。 */
function putBack(aside: string, path: string): void {
  try {
    linkSync(aside, path);
  } catch (e) {
    if (errCode(e) !== "EEXIST") throw e;
  }
  unlinkSync(aside);
}

/** 接管一份已经判定为陈旧的锁：挪走它、建一把新的，返回新锁文件的描述符；被别人先到返回 undefined。
 *
 *  不能「rm 了再 open」：两个接管者都读到陈旧，后动手的那次 rm 会删掉先动手的刚建好的新锁，两个都起来。
 *  这一段全用同步调用、中间不让出，分三步收敛成「恰好一个接管者」：
 *    1. 再读一遍——还是判定陈旧时那一份（内容与 mtime 都没变）才动手；
 *    2. 把它原子地挪到一个只有自己知道的名字上：rename 只有一个接管者做得成，别的接管者看到的是文件已经不在了；
 *    3. 核对挪走的正是那一份。1 与 2 之间被人换过的话，挪走的就是别人刚认领的新锁——原样放回去，自己退出。 */
function takeOver(path: string, seen: Extract<LockState, { readonly exists: true }>): number | undefined {
  const again = readLock(path);
  if (!again.exists || again.content !== seen.content || again.mtimeMs !== seen.mtimeMs) return undefined;
  const aside = `${path}.gone.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch (e) {
    if (errCode(e) !== "ENOENT") throw e;
    return undefined;
  }
  const moved = readLock(aside);
  if (!moved.exists || moved.content !== seen.content || moved.mtimeMs !== seen.mtimeMs) {
    putBack(aside, path);
    return undefined;
  }
  unlinkSync(aside);
  return create(path);
}

/** 认领一个库：同一时刻只能有一个 daemon 开着它。
 *
 * 持有者活着 → 立刻退出。持有者不在了、锁文件是空的或坏的 → 不立刻接管：等锁文件过了宽限期（没有心跳刷新它）
 * 才接管——盖住首次启动「创建到写完」的空文件窗口，也不去抢别的接管者手里刚换好的新锁。 */
export async function acquireDaemonLock(db: string, options: DaemonLockOptions = {}): Promise<DaemonLock> {
  const path = lockPath(db);
  const graceMs = options.graceMs ?? GRACE_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const now = options.now ?? Date.now;
  const token = randomBytes(8).toString("hex");
  const content = JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString(), token });

  const state = readLock(path);
  // 创建与写入之间不让出：别的进程看到空文件的时间只有几微秒，剩下交给宽限期
  let fd: number | undefined;
  if (state.exists) {
    const pid = holderPid(state.holder);
    if (pid !== undefined && alive(pid)) throw busy(path, pid, state.holder?.at);
    const ageMs = now() - state.mtimeMs;
    if (ageMs < graceMs) throw tooFresh(path, state.holder, ageMs, graceMs);
    fd = takeOver(path, state);
  } else {
    fd = create(path);
  }
  if (fd === undefined) throw lostRace(path);
  try {
    writeSync(fd, content);
    // 创建成功之后核对路径上还是自己刚建的这一份（凭据对得上）：被别人删掉重建过的话，到此为止
    const current = readLock(path);
    if (!current.exists || current.holder?.token !== token) throw lostRace(path);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  closeSync(fd);

  // 心跳：定时刷新 mtime。锁文件不在了就没什么可刷新的，不声张
  const setHeartbeat = options.setInterval ?? ((callback: () => void, delayMs: number) => setInterval(callback, delayMs));
  const clearHeartbeat = options.clearInterval ?? ((handle: object) => clearInterval(handle as NodeJS.Timeout));
  const timer = setHeartbeat(() => {
    try {
      const seconds = now() / 1000;
      utimesSync(path, seconds, seconds);
    } catch {
      // 锁文件已经不在了
    }
  }, heartbeatMs);
  // 心跳不撑着进程不放：忘了 release 也不会让进程退不出去
  const unref = (timer as { unref?: () => void }).unref;
  if (typeof unref === "function") unref.call(timer);

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      clearHeartbeat(timer);
      // 只删自己的：锁被别人接管之后（持有者已死、它换了一把新的），那份已经是别人的了
      const current = readLock(path);
      if (!current.exists || holderPid(current.holder) !== process.pid || current.holder?.token !== token) return;
      try {
        await unlink(path);
      } catch {
        // 锁文件已经不在了：没什么可放的
      }
    },
  };
}
