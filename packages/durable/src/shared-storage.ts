/** 与别的进程共用一个库的存储打开方式。
 *
 * 这个库不是 daemon 独占的：常驻的 daemon 之外，终端里的 learnloop 命令（study 每次新建一个会话、追加 entry；
 * check / review 改证据链）和 scripts/ 里的写脚本都是第二个写进程。pi-durable 明言「一个存储同一时刻只能有
 * 一个进程写，没有跨进程锁」。它靠两样进程内的状态撑性能，都默认库只有自己在写；daemon 长开，这两样都会悄悄过时：
 *
 *  - **读过的文档在内存里留一会儿**（默认十分钟）。daemon 拿旧的原子记录当底稿写回，终端里刚记的证据就被盖掉
 *    （2026-11-24 在临时库上实测丢过一条）。所以每个共用方开 session 时都把 documentRetentionMs 设成 0：
 *    用完即丢，下次读回库里取。
 *  - **id 计数器**。终端里每新建一个会话 / entry，库里的 id 就往前走；长开的一方手里的计数器还停在原地，
 *    等它再建任务时发出一个已经被占用的 id——pi-durable 把这种提交当作致命错误，整个会话报废（同一个探针里
 *    daemon 当场崩掉）。所以 openSharedStorage 包了 sharingIds：发 id 之前先看一眼库里的实际进度。
 *
 * 打开可写存储的一方一律走这里的 openSharedStorage（daemon / CLI 的 openWritable / scripts 的写脚本）；
 * 纯读命令不走这里——它们读只读快照（snapshot.ts）。两个进程同时写同一个原子的那几毫秒仍然互相覆盖，
 * 单人工序里碰不上；两个 daemon 开同一个库由 daemon 包的锁文件挡掉。 */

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
