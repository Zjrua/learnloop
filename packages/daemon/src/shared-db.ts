/** daemon 怎么打开它的库：这个库不是 daemon 独占的。
 *
 * 学生在终端里跑的 learnloop 命令是第二个写进程：study 每次新建一个会话、往里追加 entry，check / review 改证据链。
 * pi-durable 明言「一个存储同一时刻只能有一个进程写，没有跨进程锁」。它靠两样进程内的状态撑性能，都默认库只有
 * 自己在写；daemon 长开，这两样都会悄悄过时：
 *
 *  - **读过的文档在内存里留一会儿**（默认十分钟）。daemon 拿旧的原子记录当底稿写回，终端里刚记的证据就被盖掉
 *    （2026-11-24 在临时库上实测丢过一条）。所以 startDaemon 把它设成 0：用完即丢，下次读回库里取。
 *  - **id 计数器**。终端里每新建一个会话 / entry，库里的 id 就往前走；daemon 手里的计数器还停在原地，等它再建任务时
 *    发出一个已经被占用的 id——pi-durable 把这种提交当作致命错误，整个会话报废（同一个探针里 daemon 当场崩掉）。
 *    所以发 id 之前先看一眼库里的实际进度（sharingIds）。
 *
 * 两个进程同时写同一个原子的那几毫秒仍然互相覆盖，两个 daemon 开同一个库更会乱——后者用锁文件挡掉（acquireDaemonLock）。 */

import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { Id, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

/** pi-durable 的 SQLite 存储里与本模块有关的内部结构。库里没有公开的读法，只能照实现细节取。 */
type SqliteInternals = {
  nextId: number;
  db: { transaction<T>(callback: (tx: { get(sql: string): Promise<unknown> }) => Promise<T>): Promise<T> };
  schema: { tables: { durableMetadata: string } };
};

/** 库里记录的「下一个可用 id」。取不到返回 undefined：调用方照旧用进程内的计数器，不因此报错。 */
export async function nextIdInDb(storage: Storage): Promise<number | undefined> {
  try {
    const inner = storage as unknown as SqliteInternals;
    const row = (await inner.db.transaction((tx) =>
      tx.get(`SELECT next_id FROM ${inner.schema.tables.durableMetadata} WHERE singleton = 1`),
    )) as { next_id?: string } | undefined;
    const next = Number(row?.next_id);
    return Number.isSafeInteger(next) ? next : undefined;
  } catch {
    return undefined;
  }
}

/** 包一层：每次发 id 之前，先把计数器抬到库里的实际进度。其余调用原样转给底层存储。 */
export function sharingIds(storage: Storage): Storage {
  const counter = storage as unknown as { nextId: number };
  return new Proxy(storage, {
    get(target, property) {
      if (property === "mintId") {
        return async (): Promise<Id<string>> => {
          // 这里的任何错误都是致命的（pi-durable 的约定），所以只抬高、不抛
          const current = await nextIdInDb(target);
          if (current !== undefined && current > counter.nextId) counter.nextId = current;
          return target.mintId();
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** 按它的实现细节认一次：升级 pi-durable 之后内部结构要是变了，对应的测试会先红。 */
export async function openSharedStorage(db: string): Promise<Storage> {
  return sharingIds(await openNodeSqliteStorage(db));
}

export type DaemonLock = { release(): Promise<void> };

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

/** 认领一个库：同一时刻只能有一个 daemon 开着它。锁是库旁边的一个小文件，记着持有者的 PID——
 *  持有者异常退出后文件会留下，但按 PID 一查就知道它已经不在了，下一个 daemon 直接接管。 */
/** 锁文件现在记着谁。没有锁、或锁文件坏了，都当作没人持有。 */
async function holderOf(path: string): Promise<{ pid?: unknown; at?: unknown } | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as { pid?: unknown; at?: unknown };
  } catch {
    return undefined;
  }
}

export async function acquireDaemonLock(db: string): Promise<DaemonLock> {
  const path = lockPath(db);
  const holder = await holderOf(path);
  if (holder !== undefined && typeof holder.pid === "number" && alive(holder.pid)) {
    throw new Error(
      `另一个 daemon 正在用这个库（PID ${holder.pid}，${typeof holder.at === "string" ? holder.at : "未知时刻"} 启动）。` +
        `一个库同一时刻只能有一个 daemon。如果它其实已经不在了，删掉 ${path} 再试。`,
    );
  }
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), "utf8");
  await rename(tmp, path);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      // 只删自己的：接管了别的 daemon 留下的旧锁之后，那份已经是别人的了
      if ((await holderOf(path))?.pid !== process.pid) return;
      try {
        await unlink(path);
      } catch {
        // 锁文件已经不在了：没什么可放的
      }
    },
  };
}
