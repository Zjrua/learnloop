/** 历史时间轴回放：支持按本地日历日期（replayMasteryAsOfDate）或根会话 EntryId（masteryAsOf）回读历史掌握状态。 */

import type { EntryId } from "@earendil-works/pi-durable";
import { deriveStates, localDate, type Graph, type MasteryState } from "@learnloop/core";
import { replayMasteryAsOfDate, type MasteryReader, type MasteryValue } from "@learnloop/durable";

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export class TimelineParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimelineParamError";
  }
}

export type TimelineQuery = {
  readonly at?: string;
  readonly entryId?: string;
};

export type TimelineSnapshot = {
  readonly mode: "current" | "date" | "entry";
  readonly at?: string;
  readonly entryId?: EntryId;
  readonly dates: readonly string[];
  readonly rootEntryIds: readonly EntryId[];
  readonly states: Readonly<Record<string, MasteryState>>;
  readonly counts: Readonly<Record<MasteryState, number>>;
  readonly mastery: MasteryValue;
};

/** 将 YYYY-MM-DD 或完整 ISO 时间戳规整为本地日历日期 YYYY-MM-DD。 */
export function normalizeLocalDateKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (DATE_ONLY_RE.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00Z`);
    return Number.isNaN(parsed) ? undefined : trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return localDate(parsed);
}

/** 从 mastery 证据链中提取全部唯一本地日期（升序）。 */
export function collectTimelineDates(mastery: MasteryValue): string[] {
  const set = new Set<string>();
  for (const record of Object.values(mastery)) {
    for (const e of record.evidence) {
      const day = normalizeLocalDateKey(e.at);
      if (day !== undefined) set.add(day);
    }
    if (record.lastPassedAt !== undefined) {
      const day = normalizeLocalDateKey(record.lastPassedAt);
      if (day !== undefined) set.add(day);
    }
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 从 mastery 推导全图各原子状态与四态汇总计数。 */
export function deriveStateSummary(
  graph: Graph,
  mastery: MasteryValue,
): {
  readonly states: Record<string, MasteryState>;
  readonly counts: Record<MasteryState, number>;
} {
  const direct = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) {
    direct.set(atomId, record.state);
  }
  const stateMap = deriveStates(graph, direct);
  const states: Record<string, MasteryState> = {};
  const counts: Record<MasteryState, number> = { done: 0, learning: 0, ready: 0, locked: 0 };
  for (const atomId of graph.topoOrder) {
    const state = stateMap.get(atomId) ?? "locked";
    states[atomId] = state;
    counts[state] += 1;
  }
  return { states, counts };
}

/** 构造 `/api/timeline` 响应：无参数返回当前状态，传 `at` 按日期重演，传 `entryId` 调 `masteryAsOf`。 */
export async function buildTimelineSnapshot(
  graph: Graph,
  reader: MasteryReader,
  query: TimelineQuery = {},
): Promise<TimelineSnapshot> {
  const [currentMastery, rootEntryIds] = await Promise.all([
    reader.mastery(),
    reader.rootEntryIds(),
  ]);
  const dates = collectTimelineDates(currentMastery);

  if (query.entryId !== undefined && query.entryId.trim() !== "") {
    const rawEntry = query.entryId.trim();
    const matched = rootEntryIds.find((eid) => String(eid) === rawEntry);
    if (matched === undefined) {
      throw new TimelineParamError(`无效或不存在的 entryId: ${rawEntry}`);
    }
    const historical = await reader.masteryAsOf(matched);
    const { states, counts } = deriveStateSummary(graph, historical);
    return {
      mode: "entry",
      entryId: matched,
      dates,
      rootEntryIds,
      states,
      counts,
      mastery: historical,
    };
  }

  if (query.at !== undefined && query.at.trim() !== "") {
    const normalized = normalizeLocalDateKey(query.at);
    if (normalized === undefined) {
      throw new TimelineParamError(`无效的日期参数 at: ${query.at}（期望 YYYY-MM-DD 或 ISO 时间戳）`);
    }
    const historical = replayMasteryAsOfDate(currentMastery, query.at.trim());
    const { states, counts } = deriveStateSummary(graph, historical);
    return {
      mode: "date",
      at: normalized,
      dates,
      rootEntryIds,
      states,
      counts,
      mastery: historical,
    };
  }

  const { states, counts } = deriveStateSummary(graph, currentMastery);
  return {
    mode: "current",
    dates,
    rootEntryIds,
    states,
    counts,
    mastery: currentMastery,
  };
}
