/** 本地 Web 工作台 REST API 路由与数据投影。
 *
 * 严格遵守单写者与只读快照隔离：
 * - 所有 GET 端点全部通过 openSnapshot（库不存在时退回 EMPTY_READER），绝不写原库；
 * - 仅 POST /api/verify/:slug 在请求体显式传 { record: true } 时通过 openWritableWorkspace 落库。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import {
  deriveStates,
  localDate,
  unlocks,
  type Atom,
  type Graph,
  type MasteryState,
} from "@learnloop/core";
import {
  EMPTY_READER,
  openSnapshot,
  openWritableWorkspace,
  type MasteryReader,
} from "@learnloop/durable";
import {
  DEFAULT_CODE_TIMEOUT_MS,
  LINE_PRIORITY,
  lineOf,
  planDay,
  runCheck,
  scheduleOf,
  settledChapterPath,
  verdictTitle,
} from "@learnloop/agent";
import { id } from "../shared.ts";
import { healthOf, needsMe, rhythmMetrics, unjudgedItems } from "../view.ts";
import { buildTimelineSnapshot, TimelineParamError } from "./timeline.ts";
import { resolveVerifyTarget, type CodeWatcher } from "./watcher.ts";

export type ApiContext = {
  readonly graph: Graph;
  readonly db: string;
  readonly atomsDir: string;
  readonly contentDir: string;
  readonly verifyCwd: string;
  readonly verifyTimeoutMs: number;
  readonly watcher: CodeWatcher;
  readonly now: () => Date;
};

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("请求体过大");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/** 只读打开快照并自动释放。库文件不存在时退回 EMPTY_READER。 */
async function withSnapshot<T>(dbPath: string, fn: (reader: MasteryReader) => Promise<T>): Promise<T> {
  const reader = existsSync(dbPath) ? await openSnapshot(dbPath) : EMPTY_READER;
  try {
    return await fn(reader);
  } finally {
    await reader.close();
  }
}

type SlugLookup =
  | { readonly ok: true; readonly atom: Atom }
  | { readonly ok: false; readonly status: 400 | 404; readonly error: string };

function findAtom(graph: Graph, rawSlug: string): SlugLookup {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSlug).trim();
  } catch {
    return { ok: false, status: 400, error: `非法的 slug 编码: ${rawSlug}` };
  }
  if (decoded === "") return { ok: false, status: 404, error: `原子不存在: ${rawSlug}` };
  const atomId = decoded.startsWith("ka/") ? decoded : `ka/${decoded}`;
  const atom = graph.atoms.get(atomId);
  if (atom === undefined) return { ok: false, status: 404, error: `原子不存在: ${decoded}` };
  return { ok: true, atom };
}

function deriveDirectStates(
  graph: Graph,
  mastery: Awaited<ReturnType<MasteryReader["mastery"]>>,
): Map<string, MasteryState> {
  const direct = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) {
    direct.set(atomId, record.state);
  }
  return deriveStates(graph, direct);
}

function orderedLines(lines: Iterable<string>): string[] {
  const set = new Set(lines);
  const core = LINE_PRIORITY as readonly string[];
  const extra = [...set].filter((line) => !core.includes(line)).sort();
  return [...core.filter((line) => set.has(line)), ...extra];
}

function computeDepths(graph: Graph): Map<string, number> {
  const depths = new Map<string, number>();
  for (const atomId of graph.topoOrder) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined || atom.deps.length === 0) {
      depths.set(atomId, 0);
      continue;
    }
    let maxDep = 0;
    for (const dep of atom.deps) {
      const d = depths.get(dep) ?? 0;
      if (d > maxDep) maxDep = d;
    }
    depths.set(atomId, maxDep + 1);
  }
  return depths;
}

/** 查找原子的 Markdown 讲义：优先匹配 content/<slug>.md，其次匹配 settle 输出路径 content/<concepts|algorithms>/<slug>.md。 */
async function loadAtomContentPreview(
  atom: Atom,
  contentDir: string,
): Promise<{ readonly exists: boolean; readonly path?: string; readonly markdown?: string }> {
  const slug = id(atom);
  const candidates = [join(contentDir, `${slug}.md`), settledChapterPath(atom, contentDir)];
  for (const candidate of candidates) {
    const abs = resolve(candidate);
    if (!existsSync(abs)) continue;
    const markdown = await readFile(abs, "utf8");
    return { exists: true, path: abs, markdown };
  }
  return { exists: false };
}

async function handleOverview(ctx: ApiContext, res: ServerResponse): Promise<void> {
  const now = ctx.now();
  const today = localDate(now);
  const data = await withSnapshot(ctx.db, async (reader) => {
    const [mastery, unjudged, rhythm, interest] = await Promise.all([
      reader.mastery(),
      reader.unjudged(),
      reader.rhythm(),
      reader.interest(),
    ]);
    const states = deriveDirectStates(ctx.graph, mastery);
    const plan = planDay({ graph: ctx.graph, states, mastery, today });
    const needs = needsMe({ graph: ctx.graph, states, mastery, today, unjudged });
    const health = healthOf({ graph: ctx.graph, states, mastery }, now);
    const metrics = rhythmMetrics(mastery, rhythm, now);
    const unjudgedList = unjudgedItems(unjudged);

    // 按线统计进度（保证四线即使暂无原子也能按顺序展示）
    const lineStatsMap = new Map<
      string,
      {
        line: string;
        isCoreLine: boolean;
        total: number;
        done: number;
        learning: number;
        ready: number;
        locked: number;
        due: number;
      }
    >();
    for (const coreLine of LINE_PRIORITY) {
      lineStatsMap.set(coreLine, {
        line: coreLine,
        isCoreLine: true,
        total: 0,
        done: 0,
        learning: 0,
        ready: 0,
        locked: 0,
        due: 0,
      });
    }

    const dueReviews: Array<{
      readonly id: string;
      readonly slug: string;
      readonly title: string;
      readonly line: string;
      readonly kind: Atom["kind"];
      readonly dueInDays: number;
      readonly overdueDays: number;
      readonly intervalDays: number;
      readonly stage: number;
      readonly ease: number;
    }> = [];

    for (const atomId of ctx.graph.topoOrder) {
      const atom = ctx.graph.atoms.get(atomId);
      if (atom === undefined) continue;
      const line = lineOf(atom);
      let stat = lineStatsMap.get(line);
      if (stat === undefined) {
        stat = {
          line,
          isCoreLine: (LINE_PRIORITY as readonly string[]).includes(line),
          total: 0,
          done: 0,
          learning: 0,
          ready: 0,
          locked: 0,
          due: 0,
        };
        lineStatsMap.set(line, stat);
      }
      const state = states.get(atomId) ?? "locked";
      stat.total += 1;
      stat[state] += 1;

      const record = mastery[atomId];
      const sched = record === undefined ? undefined : scheduleOf(record, now);
      if (sched !== undefined && sched.dueInDays <= 0) {
        stat.due += 1;
        dueReviews.push({
          id: atom.id,
          slug: id(atom),
          title: atom.title,
          line,
          kind: atom.kind,
          dueInDays: sched.dueInDays,
          overdueDays: Math.max(0, Math.round(-sched.dueInDays)),
          intervalDays: sched.intervalDays,
          stage: sched.stage,
          ease: sched.ease,
        });
      }
    }

    dueReviews.sort((a, b) => a.dueInDays - b.dueInDays);

    const lines = orderedLines(lineStatsMap.keys())
      .map((line) => lineStatsMap.get(line)!)
      .filter((s) => s.isCoreLine || s.total > 0)
      .map((s) => ({
        ...s,
        percent: s.total > 0 ? Math.round((s.done / s.total) * 100) : 0,
      }));

    const openWeaknessSignals = interest.weaknessSignals
      .filter((sig) => sig.status === "open")
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .map((sig) => ({
        id: sig.id,
        at: sig.at,
        source: sig.source,
        summary: sig.summary,
        ...(sig.relatedAtomId === undefined
          ? {}
          : { relatedAtomId: sig.relatedAtomId, relatedSlug: id({ id: sig.relatedAtomId }) }),
        tags: sig.tags,
      }));

    const topTagWeights = Object.entries(interest.tagWeights)
      .map(([tag, info]) => ({ tag, weight: info.weight, updatedAt: info.updatedAt }))
      .sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.tag.localeCompare(b.tag)))
      .slice(0, 12);

    return {
      today,
      counts: {
        ...health.counts,
        total: ctx.graph.atoms.size,
        unjudged: unjudgedList.length,
        due: dueReviews.length,
      },
      lines,
      plan: {
        today: plan.today,
        reasons: plan.reasons,
        progressRow: plan.progressRow,
        suggested: plan.suggested.map((lp) => ({
          line: lp.line,
          ready: lp.ready.map((a) => ({
            id: a.id,
            slug: id(a),
            title: a.title,
            kind: a.kind,
            estimateMin: a.estimateMin,
          })),
          due: lp.due.map((d) => ({
            id: d.atom.id,
            slug: id(d.atom),
            title: d.atom.title,
            dueInDays: d.schedule.dueInDays,
            overdueDays: Math.max(0, Math.round(-d.schedule.dueInDays)),
          })),
        })),
        otherDue: plan.otherDue.map((d) => ({
          id: d.atom.id,
          slug: id(d.atom),
          title: d.atom.title,
          line: lineOf(d.atom),
          dueInDays: d.schedule.dueInDays,
          overdueDays: Math.max(0, Math.round(-d.schedule.dueInDays)),
        })),
      },
      needsMe: {
        planLines: needs.planLines,
        dueCount: needs.dueCount,
        dueByLine: needs.dueByLine.map(([line, count]) => ({ line, count })),
      },
      dueReviews,
      health: {
        failing: health.failing.map((a) => ({ id: a.id, slug: id(a), title: a.title })),
        stalled: health.stalled.map((s) => ({
          id: s.atom.id,
          slug: id(s.atom),
          title: s.atom.title,
          days: s.days,
        })),
        unjudged: unjudgedList.map((u) => ({
          atomId: u.atomId,
          slug: id({ id: u.atomId }),
          check: u.entry.check,
          at: u.entry.at,
          reason: u.entry.reason,
          detail: u.entry.detail,
        })),
      },
      rhythm: {
        mode: rhythm.mode,
        dailyCap: rhythm.dailyCap,
        quietHours: rhythm.quietHours,
        backoffHours: rhythm.backoffHours,
        ...(rhythm.homeThreadKey === undefined ? {} : { homeThreadKey: rhythm.homeThreadKey }),
        observedCount: rhythm.observed.length,
        pushesCount: rhythm.pushes.length,
        metrics,
      },
      interest: {
        openWeaknessSignals,
        topTagWeights,
      },
      watcher: ctx.watcher.status(),
    };
  });

  sendJson(res, 200, data);
}

async function handleGraph(ctx: ApiContext, res: ServerResponse): Promise<void> {
  const now = ctx.now();
  const data = await withSnapshot(ctx.db, async (reader) => {
    const [mastery, unjudged] = await Promise.all([reader.mastery(), reader.unjudged()]);
    const states = deriveDirectStates(ctx.graph, mastery);
    const depths = computeDepths(ctx.graph);

    const nodes = [];
    const edges: Array<{ readonly from: string; readonly to: string }> = [];
    const seenLines = new Set<string>();

    for (const atomId of ctx.graph.topoOrder) {
      const atom = ctx.graph.atoms.get(atomId);
      if (atom === undefined) continue;
      const line = lineOf(atom);
      seenLines.add(line);
      const record = mastery[atomId];
      const sched = record === undefined ? undefined : scheduleOf(record, now);
      const due = sched !== undefined && sched.dueInDays <= 0;
      const overdueDays = due ? Math.max(0, Math.round(-sched.dueInDays)) : 0;
      const evidence = record?.evidence ?? [];
      const evidencePassed = evidence.filter((e) => e.passed).length;

      nodes.push({
        id: atom.id,
        slug: id(atom),
        title: atom.title,
        kind: atom.kind,
        checkType: atom.check.type,
        line,
        tags: atom.tags,
        state: states.get(atomId) ?? "locked",
        estimateMin: atom.estimateMin,
        due,
        overdueDays,
        depth: depths.get(atomId) ?? 0,
        evidencePassed,
        evidenceTotal: evidence.length,
        unjudgedCount: unjudged[atomId]?.length ?? 0,
        deps: atom.deps,
        unlocks: unlocks(ctx.graph, atom.id),
      });

      for (const dep of atom.deps) {
        edges.push({ from: dep, to: atom.id });
      }
    }

    return {
      nodes,
      edges,
      lines: orderedLines(seenLines),
    };
  });

  sendJson(res, 200, data);
}

async function handleAtomDetail(ctx: ApiContext, rawSlug: string, res: ServerResponse): Promise<void> {
  const lookup = findAtom(ctx.graph, rawSlug);
  if (!lookup.ok) {
    sendJson(res, lookup.status, { error: lookup.error });
    return;
  }
  const atom = lookup.atom;

  const now = ctx.now();
  const snapshotData = await withSnapshot(ctx.db, async (reader) => {
    const [mastery, unjudged, interest] = await Promise.all([
      reader.mastery(),
      reader.unjudged(),
      reader.interest(),
    ]);
    const states = deriveDirectStates(ctx.graph, mastery);
    const state = states.get(atom.id) ?? "locked";
    const record = mastery[atom.id];
    const schedule = record === undefined ? undefined : scheduleOf(record, now);

    const mapNeighbor = (neighborId: string) => {
      const target = ctx.graph.atoms.get(neighborId);
      return {
        id: neighborId,
        slug: id({ id: neighborId }),
        title: target?.title ?? neighborId,
        kind: target?.kind ?? "concept",
        line: target === undefined ? "misc" : lineOf(target),
        state: states.get(neighborId) ?? "locked",
      };
    };

    const weaknessSignals = interest.weaknessSignals
      .filter((s) => s.status === "open" && s.relatedAtomId === atom.id)
      .map((s) => ({
        id: s.id,
        at: s.at,
        source: s.source,
        summary: s.summary,
        tags: s.tags,
      }));

    return {
      state,
      record,
      schedule,
      unjudged: unjudged[atom.id] ?? [],
      upstream: atom.deps.map(mapNeighbor),
      downstream: unlocks(ctx.graph, atom.id).map(mapNeighbor),
      weaknessSignals,
    };
  });

  // 防剧透保护：仅 state === "done" 时暴露沉淀讲义预览（讲义可能含参考答案/核心结论）
  const content =
    snapshotData.state === "done"
      ? await loadAtomContentPreview(atom, ctx.contentDir)
      : { exists: false };

  const verifyTarget =
    atom.check.type === "code-problem" && atom.check.verify !== undefined
      ? resolveVerifyTarget(atom.check.verify, ctx.verifyCwd)
      : undefined;

  // 防剧透保护：未 done 原子绝不暴露原始 check.answer
  const check = {
    type: atom.check.type,
    prompt: atom.check.prompt,
    ...(atom.check.verify === undefined ? {} : { verify: atom.check.verify }),
    ...(snapshotData.state === "done" && atom.check.answer !== undefined
      ? { answer: atom.check.answer }
      : {}),
  };

  sendJson(res, 200, {
    id: atom.id,
    slug: id(atom),
    title: atom.title,
    kind: atom.kind,
    line: lineOf(atom),
    tags: atom.tags,
    estimateMin: atom.estimateMin,
    materials: atom.materials,
    state: snapshotData.state,
    check,
    ...(verifyTarget === undefined ? {} : { verifyTarget }),
    upstream: snapshotData.upstream,
    downstream: snapshotData.downstream,
    evidence: snapshotData.record?.evidence ?? [],
    ...(snapshotData.record?.lastPassedAt === undefined
      ? {}
      : { lastPassedAt: snapshotData.record.lastPassedAt }),
    ...(snapshotData.schedule === undefined ? {} : { schedule: snapshotData.schedule }),
    unjudged: snapshotData.unjudged,
    weaknessSignals: snapshotData.weaknessSignals,
    content,
    watching: ctx.watcher.status()?.atomId === atom.id,
  });
}

async function handleTimeline(ctx: ApiContext, url: URL, res: ServerResponse): Promise<void> {
  const at = url.searchParams.get("at") ?? undefined;
  const entryId = url.searchParams.get("entryId") ?? undefined;
  try {
    const snapshot = await withSnapshot(ctx.db, (reader) =>
      buildTimelineSnapshot(ctx.graph, reader, {
        ...(at === undefined ? {} : { at }),
        ...(entryId === undefined ? {} : { entryId }),
      }),
    );
    sendJson(res, 200, snapshot);
  } catch (e) {
    if (e instanceof TimelineParamError) {
      sendJson(res, 400, { error: e.message });
      return;
    }
    throw e;
  }
}

async function handleVerify(
  ctx: ApiContext,
  rawSlug: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const lookup = findAtom(ctx.graph, rawSlug);
  if (!lookup.ok) {
    sendJson(res, lookup.status, { error: lookup.error });
    return;
  }
  const atom = lookup.atom;
  if (atom.check.type !== "code-problem") {
    sendJson(res, 400, { error: `原子 ${atom.id} 类型为 ${atom.check.type}，仅 code-problem 支持本地脚本验证` });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: (e as Error).message });
    return;
  }

  const shouldRecord = body.record === true;
  const outcome = await runCheck(atom, {
    cwd: ctx.verifyCwd,
    timeoutMs: ctx.verifyTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS,
  });

  let recorded = false;
  if (shouldRecord) {
    const ws = await openWritableWorkspace(ctx.db);
    try {
      if (outcome.verdict === "unavailable") {
        await ws.recordUnjudged(atom.id, atom.check.type, outcome.reason, outcome.detail);
      } else {
        await ws.recordEvidence(atom.id, atom.check.type, outcome.verdict === "pass", outcome.detail);
        recorded = true;
      }
    } finally {
      await ws.close();
    }
  }

  sendJson(res, 200, {
    slug: id(atom),
    atomId: atom.id,
    verdict: outcome.verdict,
    ...(outcome.verdict === "unavailable" ? { reason: outcome.reason } : {}),
    summary: verdictTitle(outcome.verdict),
    output: outcome.detail,
    recorded,
  });
}

async function handleWatcherWatch(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { error: (e as Error).message });
    return;
  }

  const rawSlug = body.slug;
  if (rawSlug === null || rawSlug === undefined || rawSlug === "") {
    ctx.watcher.stop();
    sendJson(res, 200, { watching: null });
    return;
  }
  if (typeof rawSlug !== "string") {
    sendJson(res, 400, { error: "slug 必须是字符串或 null" });
    return;
  }

  const lookup = findAtom(ctx.graph, rawSlug);
  if (!lookup.ok) {
    sendJson(res, lookup.status, { error: lookup.error });
    return;
  }
  const atom = lookup.atom;
  if (atom.check.type !== "code-problem") {
    sendJson(res, 400, { error: `原子 ${atom.id} 不是 code-problem，无法开启保存即验` });
    return;
  }

  try {
    const watching = ctx.watcher.watch(atom);
    sendJson(res, 200, { watching });
  } catch (e) {
    sendJson(res, 400, { error: (e as Error).message });
  }
}

/** 分发所有 `/api/*` 请求。返回 true 表示已处理。 */
export async function handleApiRequest(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const method = req.method ?? "GET";
  const path = url.pathname;

  if (method === "GET" && path === "/api/overview") {
    await handleOverview(ctx, res);
    return true;
  }
  if (method === "GET" && path === "/api/graph") {
    await handleGraph(ctx, res);
    return true;
  }
  if (method === "GET" && path === "/api/timeline") {
    await handleTimeline(ctx, url, res);
    return true;
  }
  if (method === "GET" && path === "/api/watcher/events") {
    ctx.watcher.subscribe(req, res);
    return true;
  }
  if (method === "POST" && path === "/api/watcher/watch") {
    await handleWatcherWatch(ctx, req, res);
    return true;
  }
  if (method === "GET" && path.startsWith("/api/atoms/")) {
    const slug = path.slice("/api/atoms/".length);
    await handleAtomDetail(ctx, slug, res);
    return true;
  }
  if (method === "POST" && path.startsWith("/api/verify/")) {
    const slug = path.slice("/api/verify/".length);
    await handleVerify(ctx, slug, req, res);
    return true;
  }

  return false;
}
