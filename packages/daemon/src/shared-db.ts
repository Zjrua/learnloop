/** daemon 怎么打开它的库：这个库不是 daemon 独占的。
 *
 * 学生在终端里跑的 learnloop 命令是第二个写进程：study 每次新建一个会话、往里追加 entry，check / review 改证据链。
 * 「与别的进程共用一个库」的存储打开方式（id 计数器对齐、文档不缓存）在 @learnloop/durable 的
 * shared-storage.ts——daemon、CLI 的 openWritable、scripts 的写脚本都从那里拿；本文件只剩 daemon 特有的部分：
 * 一个库同一时刻只起一个 daemon 的锁文件（acquireDaemonLock）。 */

export { nextIdInDb, openSharedStorage, sharingIds } from "@learnloop/durable";

import { open, readFile, rm, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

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
