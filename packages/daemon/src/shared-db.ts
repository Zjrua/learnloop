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

import type { Id, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { open, readFile, rm, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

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
 *  持有者异常退出后文件会留下，但按 PID 一查就知道它已经不在了，下一个 daemon 直接接管。
 *  认领本身要原子：open(path, "wx") 只在文件不存在时创建，两个 daemon 同时抢，创建得成的那一个赢，
 *  抢不到的一步就输、立刻退出——先读再写的方式两边都会读到「没人持有」，两个都能起来。 */
/** 锁文件现在记着谁。文件不在（ENOENT）与文件坏了分开说：要清掉的是「文件还在但没人活着」的那两种。 */
async function lockState(
  path: string,
): Promise<{ exists: boolean; holder?: { pid?: unknown; at?: unknown } }> {
  try {
    return { exists: true, holder: JSON.parse(await readFile(path, "utf8")) as { pid?: unknown; at?: unknown } };
  } catch (e) {
    return { exists: (e as NodeJS.ErrnoException).code !== "ENOENT" };
  }
}

export async function acquireDaemonLock(db: string): Promise<DaemonLock> {
  const path = lockPath(db);
  const { exists, holder } = await lockState(path);
  if (holder !== undefined && typeof holder.pid === "number" && alive(holder.pid)) {
    throw new Error(
      `另一个 daemon 正在用这个库（PID ${holder.pid}，${typeof holder.at === "string" ? holder.at : "未知时刻"} 启动）。` +
        `一个库同一时刻只能有一个 daemon。如果它其实已经不在了，删掉 ${path} 再试。`,
    );
  }
  // 旧锁是坏的、或持有者已经不在了：清掉再抢。清掉与创建之间仍有一条毫秒级的缝——两个 daemon 同时
  // 接管同一个陈旧锁时，后动手的那次 rm 可能删掉刚建好的新锁；比起原先「两个都起来」的确定 bug，这是可以接受的窄缝。
  if (exists) await rm(path, { force: true });
  let handle: FileHandle;
  try {
    handle = await open(path, "wx");
  } catch (e) {
    // EEXIST = 抢慢了一步，锁文件是胜方刚创建的
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const winner = (await lockState(path)).holder;
    throw new Error(
      typeof winner?.pid === "number"
        ? `另一个 daemon 正在用这个库（PID ${winner.pid}，${typeof winner.at === "string" ? winner.at : "未知时刻"} 启动）。` +
            `一个库同一时刻只能有一个 daemon。`
        : `这个库刚被另一个 daemon 认领（${path}）。一个库同一时刻只能有一个 daemon。`,
    );
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), "utf8");
    await handle.close();
  } catch (e) {
    // 认领到了却写不进内容：不能留下一个空锁挡住下一个 daemon
    await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw e;
  }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      // 只删自己的：锁被别人接管之后（持有者已死、它清掉重建），那份已经是别人的了
      if ((await lockState(path)).holder?.pid !== process.pid) return;
      try {
        await unlink(path);
      } catch {
        // 锁文件已经不在了：没什么可放的
      }
    },
  };
}
