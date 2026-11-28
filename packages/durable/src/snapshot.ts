/** 只读打开一个 durable 库——纯读命令（status / next / review / plan / history）与导出脚本用。
 *
 * pi-durable 的 open 会迁移 schema、写 WAL。读命令不该碰这些，更不该在真库上触发不可回滚的
 * 迁移（1.4 起 schema v2）。所以原文件只交给 node:sqlite 的只读连接，backup 成临时快照，
 * pi-durable 打开的是快照：读路径上无论出什么 bug，都写不到原库。
 * （pi-durable 1.6 没有可用的只读 session：createSession 没有 readOnly 选项；存储层的
 *  `mode: "read-only"` 会在初始化时因建表 / 迁移而报 "attempt to write a readonly database"。） */

import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type EntryId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { localDate } from "@learnloop/core";
import {
  Workspace,
  defaultInterest,
  defaultRhythm,
  type EvidenceEntry,
  type InterestValue,
  type MasteryValue,
  type RhythmValue,
  type UnjudgedValue,
} from "./workspace.ts";

/** 只读视图：只暴露读方法，读路径上在类型层面就调不到任何写操作。 */
export type MasteryReader = {
  mastery(): Promise<MasteryValue>;
  masteryAsOf(entryId: EntryId): Promise<MasteryValue>;
  rootEntryIds(): Promise<readonly EntryId[]>;
  unjudged(): Promise<UnjudgedValue>;
  rhythm(): Promise<RhythmValue>;
  interest(): Promise<InterestValue>;
  close(): Promise<void>;
};

/** 库还不存在时的读视图（首次使用 = 空证据）。 */
export const EMPTY_READER: MasteryReader = {
  mastery: async () => ({}),
  masteryAsOf: async () => ({}),
  rootEntryIds: async () => [],
  unjudged: async () => ({}),
  rhythm: async () => defaultRhythm(),
  interest: async () => defaultInterest(),
  close: async () => {},
};

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 将 YYYY-MM-DD 或完整 ISO 时间戳统一规整为本地日历日期 YYYY-MM-DD。 */
function toLocalDateKey(raw: string): string {
  if (DATE_ONLY_RE.test(raw)) return raw;
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) return localDate(parsed);
  return raw;
}

/** 按 commitEvidence 的跨天连续 2 次同类型通过规则从证据链推导 state 与 lastPassedAt。 */
function deriveFromEvidence(evidence: readonly EvidenceEntry[]): {
  state: "learning" | "done";
  lastPassedAt: string | undefined;
} {
  let state: "learning" | "done" = "learning";
  let lastPassedAt: string | undefined;
  let prev: EvidenceEntry | undefined;
  for (const entry of evidence) {
    if (entry.passed) {
      if (
        prev !== undefined &&
        prev.passed &&
        prev.check === entry.check &&
        toLocalDateKey(prev.at) !== toLocalDateKey(entry.at)
      ) {
        state = "done";
      }
      lastPassedAt = entry.at;
    }
    prev = entry;
  }
  return { state, lastPassedAt };
}

/** 纯函数、确定性地按截止日期（本地日历 YYYY-MM-DD 或 ISO 时间戳）回放 mastery 状态。
 *  适用于根会话尚无 entry（例如 import-done / 纯 CLI 写入的库）的时间轴回溯场景：
 *  - 仅保留发生日 <= cutoff 的证据；无任何证据的原子在截止日视为尚未开始（不出现）
 *  - 按跨天连续 2 次同类型通过规则重演 learning → done，并保留 done 后复习失败不降级的特性
 *  - 对 import-done 等显式 setState("done") 的单条通过记录，在首次通过日即视为 done */
export function replayMasteryAsOfDate(mastery: MasteryValue, cutoffIsoDate: string): MasteryValue {
  const cutoffDay = toLocalDateKey(cutoffIsoDate);
  const out: MasteryValue = {};
  for (const [atomId, record] of Object.entries(mastery)) {
    const kept: EvidenceEntry[] = [];
    for (const e of record.evidence) {
      if (toLocalDateKey(e.at) <= cutoffDay) {
        kept.push({
          at: e.at,
          check: e.check,
          passed: e.passed,
          ...(e.note === undefined ? {} : { note: e.note }),
        });
      }
    }
    if (kept.length === 0) continue;

    const fullDerived = deriveFromEvidence(record.evidence);
    const partialDerived = deriveFromEvidence(kept);
    const explicitlyDone = record.state === "done" && fullDerived.state !== "done";
    const state: "learning" | "done" =
      partialDerived.state === "done" || (explicitlyDone && partialDerived.lastPassedAt !== undefined)
        ? "done"
        : "learning";

    out[atomId] = {
      state,
      evidence: kept,
      ...(partialDerived.lastPassedAt === undefined ? {} : { lastPassedAt: partialDerived.lastPassedAt }),
    };
  }
  return out;
}

/** 原库的只读连接。没有未落盘的 WAL 内容时用 immutable：不在原库目录创建 -wal / -shm，
 *  也不要求目录可写；有则必须走普通只读连接（要经 shm 才读得到已提交的最新状态）。 */
function openReadonly(db: string): DatabaseSync {
  const wal = `${db}-wal`;
  const walEmpty = !existsSync(wal) || statSync(wal).size === 0;
  return new DatabaseSync(walEmpty ? `${pathToFileURL(db).href}?immutable=1` : db, { readOnly: true });
}

/** 以只读方式打开 `db`。库不存在时抛错（调用方自己决定「不存在 = 空证据」）。
 *  `dir` 是快照的落点，默认系统临时目录。 */
export async function openSnapshot(db: string, options?: { readonly dir?: string }): Promise<MasteryReader> {
  if (!existsSync(db)) throw new Error(`durable 库不存在: ${db}`);
  const snapshot = join(options?.dir ?? tmpdir(), `learnloop-snapshot-${randomUUID()}.sqlite`);
  const source = openReadonly(db);
  try {
    await backup(source, snapshot);
  } finally {
    source.close();
  }
  let workspace: Workspace;
  try {
    workspace = await Workspace.open(createSession(await openNodeSqliteStorage(snapshot)), BACKGROUND_CONTEXT);
  } catch (e) {
    // 打开失败也别把快照留在临时目录里
    for (const name of [snapshot, `${snapshot}-wal`, `${snapshot}-shm`]) {
      try {
        rmSync(name, { force: true });
      } catch {
        // 留给系统清理临时目录
      }
    }
    throw e;
  }
  return {
    mastery: () => workspace.mastery(),
    masteryAsOf: (entryId) => workspace.masteryAsOf(entryId),
    rootEntryIds: () => workspace.rootEntryIds(),
    unjudged: () => workspace.unjudged(),
    rhythm: () => workspace.rhythm(),
    interest: () => workspace.interest(),
    close: async () => {
      await workspace.close();
      // pi-durable 关闭后可能留下 -wal / -shm；删不掉也只是临时目录里的残留，不值得报错
      for (const name of [snapshot, `${snapshot}-wal`, `${snapshot}-shm`]) {
        try {
          rmSync(name, { force: true });
        } catch {
          // 留给系统清理临时目录
        }
      }
    },
  };
}
