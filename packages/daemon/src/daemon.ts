/** 把 Router、Worker、durable task、发件箱、陪学与通道接起来：一个常驻进程。
 *
 * 单库：Harness（pi-durable 的会话 + 任务调度）同时就是 Workspace 的 Session——证据、节奏、
 * 话题路由都在同一个 SQLite 文件里。
 *
 * 消息怎么走：
 *   通道 → 去重 →（语音先转写）→ Router（先 Gate，判不了才 Assessor）→ Worker
 *   Worker 不直接回话，只写发件箱（outbox.ts）；daemon 把发件箱投递回通道。
 * 主动找人（到期复习）只由 Scheduler 发起，默认 observe：按 auto 的规则推演并记录，不真推。 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { Storage, TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { deriveStates, localDate, type Atom, type Graph } from "@learnloop/core";
import {
  RhythmDoc,
  ThreadRouteDoc,
  Workspace,
  acquireDaemonLock,
  startWriteBridge,
  type InterestValue,
  type MasteryValue,
  type ProactiveMode,
  type UnjudgedValue,
  type WriteBridge,
} from "@learnloop/durable";
import {
  answerableInFragment,
  chat,
  deepseekAsr,
  deepseekTts,
  fetchPageText,
  judge,
  ocrImage,
  parseDocumentFile,
  planDay,
  planFragment,
  scheduleOf,
  settleAtom,
  tutorFollowUpTurn,
  tutorOpeningTurn,
  webChat,
  type CheckContext,
  type LlmConfig,
  type LlmMessage,
  type OcrResult,
  type ParsedDocument,
  type Synthesizer,
  type Transcriber,
  type TutorOpening,
  type VoiceConfig,
} from "@learnloop/agent";
import { llmAssessor } from "./assessor.ts";
import type { Channel, InboundFile, InboundImage, InboundMessage } from "./channel.ts";
import { describeError } from "./errors.ts";
import { ingestDocument, ingestReply, ingestUrl } from "./ingest.ts";
import { createOutbox, MAX_SEND_ATTEMPTS } from "./outbox.ts";
import { route, type Assessor } from "./router.ts";
import {
  LoopTasks,
  SCHEDULER,
  Scheduler,
  StudentAnswer,
  MicroCheck,
  type MicroResult,
  setHost,
} from "./tasks.ts";
import { createTutoring, findAtom, THIS_TOPIC } from "./tutoring.ts";

export { MAX_SEND_ATTEMPTS };

const DAY_MS = 86_400_000;
/** 一道题默认等多久 */
export const DEFAULT_TTL_MS = 30 * 60_000;
/** 「来一题」按多长的碎片时间挑题 */
const MICRO_MINUTES = 5;
const SEEN_LIMIT = 500;
/** 等任务安静的真实时间上限 */
const IDLE_TIMEOUT_MS = 30_000;

export type DaemonDeps = {
  readonly judge: NonNullable<CheckContext["judge"]>;
  readonly chat: (messages: readonly LlmMessage[]) => Promise<string>;
  readonly assessor: Assessor;
  /** 一条链接 → 给学生的汇报 */
  readonly ingest: (url: string) => Promise<string>;
  /** 一份文档 → 给学生的汇报 */
  readonly ingestDocument: (file: InboundFile) => Promise<string>;
  /** 陪学的开场：把这块知识讲清楚（学生刚答过就结合着讲），支持流式回调 */
  readonly tutorOpening: (
    atom: Atom,
    opening: TutorOpening,
    onDelta?: (accumulated: string) => void,
  ) => Promise<string>;
  /** 陪学进行中的一轮答疑（直接讲解模式），支持流式回调 */
  readonly tutorFollowUp: (
    atom: Atom,
    history: readonly LlmMessage[],
    asked: string,
    masteryLine: string,
    summary?: string,
    onDelta?: (accumulated: string) => void,
  ) => Promise<string>;
  readonly transcriber?: Transcriber;
  readonly synthesizer?: Synthesizer;
  readonly ocr?: (image: InboundImage) => Promise<string | Pick<OcrResult, "text">>;
};

export type DaemonOptions = {
  readonly db: string;
  readonly atomsDir: string;
  readonly graph: Graph;
  readonly channel: Channel;
  readonly llm: LlmConfig;
  /** DeepSeek 的 key：开了才有语音转写与联网问答 */
  readonly voice?: VoiceConfig;
  /** 覆盖文档解析实现（默认 @learnloop/agent 的 parseDocumentFile） */
  readonly parseDocument?: (file: InboundFile) => Promise<Pick<ParsedDocument, "filename" | "text">>;
  /** 覆盖图片 OCR 实现（默认 @learnloop/agent 的 ocrImage） */
  readonly ocr?: (image: InboundImage) => Promise<string | Pick<OcrResult, "text">>;
  /** 覆盖默认实现（测试注入桩） */
  readonly overrides?: Partial<DaemonDeps>;
  /** 测试用：存储、假时钟 */
  readonly storage?: Storage;
  readonly now?: () => number;
  readonly setTimer?: NonNullable<Parameters<typeof Harness.open>[1]["setTimer"]>;
  /** 测试用：发件箱送不出去时的重试定时器（默认 setTimeout，不阻止进程退出） */
  readonly setRetryTimer?: (callback: () => void, delayMs: number) => () => void;
  /** 一道题等回答的时限，默认 30 分钟 */
  readonly ttlMs?: number;
  /** 进行中多轮陪学会话的有效期（毫秒），默认 24 小时 */
  readonly tutorSessionTtlMs?: number;
  /** 主动触达发到哪个话题。不传表示还不知道：学生第一次从通道发来「主场」会话的消息后记住 */
  readonly defaultThreadKey?: string;
  /** 启动时设置的主动触达模式（拿锁后写入，避免绕过锁改库） */
  readonly initialMode?: ProactiveMode;
  readonly onLog?: (line: string) => void;
  /** 会话报废了：存储层拒绝了某次提交，这个进程不能再读写库。接线的一方据此收尾退出 */
  readonly onSessionFailed?: (error: unknown) => void;
};

export type Daemon = {
  readonly workspace: Workspace;
  /** 一条外部消息进来。同一 threadKey 严格串行，不同 threadKey 可并发处理 */
  inbound(msg: InboundMessage): Promise<void>;
  /** 把发件箱里没送出去的都送掉 */
  flush(): Promise<void>;
  /** 等当前在跑的 durable 任务与后台异步任务都安静下来（睡下的不算） */
  idle(): Promise<void>;
  close(): Promise<void>;
};

/** 收集未解决盲区信号关联的原子 id。 */
function openWeakAtomIds(interest: InterestValue | undefined): Set<string> {
  const out = new Set<string>();
  if (interest === undefined) return out;
  for (const sig of interest.weaknessSignals) {
    if (sig.status === "open" && sig.relatedAtomId !== undefined) out.add(sig.relatedAtomId);
  }
  return out;
}

function interestTagScore(atom: Atom, interest: InterestValue | undefined): number {
  if (interest === undefined) return 0;
  let score = 0;
  for (const tag of atom.tags) {
    const w = interest.tagWeights[tag]?.weight;
    if (w !== undefined && w > 0) score += w;
  }
  return score;
}

/** 下一个到期的碎片检验：纯从证据链推（到期 = lastPassedAt + 间隔），最早的到期时刻在前；
 *  若同时有多个已逾期候选且传入 interest，则优先推送命中未解决盲区或高权重标签的原子。 */
export function nextDue(
  mastery: MasteryValue,
  graph: Graph,
  now: Date,
  interest?: InterestValue,
): { at: number; atomId: string; reason: string } | undefined {
  const nowMs = now.getTime();
  const openWeak = openWeakAtomIds(interest);
  let best: { at: number; atomId: string; reason: string; weak: number; tagScore: number } | undefined;
  for (const [atomId, record] of Object.entries(mastery)) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined || !answerableInFragment(atom) || record.lastPassedAt === undefined) continue;
    const s = scheduleOf(record, now);
    if (s === undefined) continue;
    const at = Date.parse(record.lastPassedAt) + s.intervalDays * DAY_MS;
    // 日期写坏了（解析不出时间）的记录不参与调度，否则睡到 NaN 会把调度器带偏
    if (!Number.isFinite(at)) continue;
    const cand = {
      at,
      atomId,
      reason: s.dueInDays <= 0 ? `到期复习，已逾期 ${Math.abs(s.dueInDays)} 天` : `还有 ${s.dueInDays} 天到期`,
      weak: openWeak.has(atomId) ? 1 : 0,
      tagScore: interestTagScore(atom, interest),
    };
    if (best === undefined) {
      best = cand;
      continue;
    }
    const candDue = cand.at <= nowMs;
    const bestDue = best.at <= nowMs;
    if (candDue && !bestDue) {
      best = cand;
    } else if (candDue && bestDue) {
      if (
        cand.weak > best.weak ||
        (cand.weak === best.weak && cand.tagScore > best.tagScore) ||
        (cand.weak === best.weak && cand.tagScore === best.tagScore && cand.at < best.at)
      ) {
        best = cand;
      }
    } else if (!candDue && !bestDue && cand.at < best.at) {
      best = cand;
    }
  }
  return best === undefined ? undefined : { at: best.at, atomId: best.atomId, reason: best.reason };
}

/** 从普通问答文本里保守匹配是否直接提到了某个知识点（避免单字误命中）。 */
function matchChatAtom(graph: Graph, text: string): Atom | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const key = trimmed.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, "");
  if (key.length < 2) return undefined;
  const atoms = [...graph.atoms.values()];
  return (
    atoms.find((a) => a.id === trimmed || a.id === `ka/${trimmed}`) ??
    atoms.find((a) => {
      const title = a.title.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, "");
      return title.length >= 2 && key.includes(title);
    })
  );
}

const directOf = (mastery: MasteryValue): Map<string, "done" | "learning"> => {
  const direct = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) direct.set(atomId, record.state);
  return direct;
};

const id = (atomId: string): string => atomId.replace("ka/", "");

function composePlan(graph: Graph, mastery: MasteryValue, now: Date, interest?: InterestValue): string {
  const plan = planDay({
    graph,
    states: deriveStates(graph, directOf(mastery)),
    mastery,
    today: localDate(now),
    ...(interest === undefined ? {} : { interest }),
  });
  const lines = [`📖 今日计划（${plan.today}）`];
  lines.push(`建议线: ${plan.suggested.length > 0 ? plan.suggested.map((p) => p.line).join(", ") : "无"}`);
  for (const p of plan.suggested) {
    lines.push(`== ${p.line} ==`);
    for (const a of p.ready) lines.push(`  ▶️ ${id(a.id)}  ${a.title}（~${a.estimateMin}min）`);
    for (const d of p.due) lines.push(`  ⏰ 复习 ${id(d.atom.id)}（已过期 ${Math.abs(d.schedule.dueInDays)} 天）`);
  }
  if (plan.otherDue.length > 0) {
    lines.push(`⏰ 其他线到期复习 ${plan.otherDue.length} 个（电脑上 learnloop review 看明细）`);
  }
  return lines.join("\n");
}

function composeStatus(
  graph: Graph,
  mastery: MasteryValue,
  unjudged: UnjudgedValue,
  now: Date,
  interest?: InterestValue,
): string {
  const states = deriveStates(graph, directOf(mastery));
  const counts = { done: 0, learning: 0, ready: 0, locked: 0 };
  for (const s of states.values()) counts[s] += 1;
  const plan = planDay({
    graph,
    states,
    mastery,
    today: localDate(now),
    ...(interest === undefined ? {} : { interest }),
  });
  const due = Object.values(mastery).filter((record) => {
    const s = scheduleOf(record, now);
    return s !== undefined && s.dueInDays <= 0;
  }).length;
  const unjudgedCount = Object.values(unjudged).reduce((n, entries) => n + entries.length, 0);
  return [
    `📊 ${graph.atoms.size} 原子 — ✅${counts.done} 🔥${counts.learning} ▶️${counts.ready} 🔒${counts.locked}`,
    `今日计划: ${plan.suggested.length > 0 ? plan.suggested.map((p) => p.line).join(", ") : "无"} · 到期复习 ${due} 个 · 未判定 ${unjudgedCount} 项`,
  ].join("\n");
}

function makeDeps(options: DaemonOptions, nowMs: () => number): DaemonDeps {
  const { llm, voice, atomsDir } = options;
  const existingAtoms = [...options.graph.atoms.values()];
  const complete = options.overrides?.chat ?? ((m: readonly LlmMessage[]) => chat(llm, m, 4000));
  const parseDoc = options.parseDocument ?? ((file: InboundFile) => parseDocumentFile(file, voice));
  const ocrFn = options.ocr ?? (voice === undefined ? undefined : (img: InboundImage) => ocrImage(img, voice));
  const defaults: DaemonDeps = {
    judge: (q, ref, a) => judge(llm, q, ref, a),
    // 有 DeepSeek 的 key 就走联网问答（搜索与抓取在服务端完成），否则普通问答
    chat: async (messages) => {
      if (voice === undefined) return chat(llm, messages, 2048);
      const answer = await webChat(voice, messages);
      return answer.sources.length > 0 ? `${answer.text}\n\n来源：\n${answer.sources.map((s) => `- ${s}`).join("\n")}` : answer.text;
    },
    assessor: llmAssessor(llm),
    ingest: async (url) => {
      try {
        const report = await ingestUrl(
          { readUrl: (u) => fetchPageText(u), complete },
          url,
          join(atomsDir, ".candidates"),
          { now: new Date(nowMs()), existingAtoms },
        );
        return ingestReply(url, report);
      } catch (e) {
        return ingestReply(url, { accepted: 0, rejected: 0 }, (e as Error).message);
      }
    },
    ingestDocument: async (file) => {
      try {
        const parsed = await parseDoc(file);
        const report = await ingestDocument(
          { complete },
          { name: parsed.filename, content: parsed.text },
          join(atomsDir, ".candidates"),
          { now: new Date(nowMs()), existingAtoms },
        );
        return ingestReply(parsed.filename, report);
      } catch (e) {
        return ingestReply(file.filename, { accepted: 0, rejected: 0 }, (e as Error).message);
      }
    },
    tutorOpening: (atom, opening, onDelta) => tutorOpeningTurn(llm, atom, opening, onDelta),
    tutorFollowUp: (atom, history, asked, masteryLine, summary, onDelta) =>
      tutorFollowUpTurn(llm, atom, history, asked, masteryLine, summary, onDelta),
    ...(voice === undefined ? {} : { transcriber: deepseekAsr(voice), synthesizer: deepseekTts(voice) }),
    ...(ocrFn === undefined ? {} : { ocr: ocrFn }),
  };
  return { ...defaults, ...options.overrides };
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const ctx = BACKGROUND_CONTEXT;
  if (options.storage === undefined) await mkdir(dirname(options.db), { recursive: true });
  // 同一个库同一时刻只能有一个 daemon，用库旁边的锁文件认 PID；运行期间对 CLI 开放 127.0.0.1 单写者代理。
  // 测试里传入现成的内存存储，不认领锁文件也不开本地端口。
  const lock = options.storage === undefined ? await acquireDaemonLock(options.db) : undefined;
  const registry = createRegistry();
  registry.install(LoopTasks);
  let harness: Harness;
  try {
    harness = await Harness.open(
      options.storage ?? (await openNodeSqliteStorage(options.db)),
      {
        models: createModels(),
        registry,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
      },
      ctx,
    );
  } catch (e) {
    await lock?.release();
    throw e;
  }
  let bridge: WriteBridge | undefined;
  try {
    const daemon = await bootDaemon(options, harness, ctx, async (workspace) => {
      if (lock === undefined) return;
      bridge = await startWriteBridge(workspace);
      await lock.update({ port: bridge.port, token: bridge.token });
    });
    return {
      ...daemon,
      close: async () => {
        try {
          await bridge?.close();
          await daemon.close();
        } finally {
          await lock?.release();
        }
      },
    };
  } catch (e) {
    await bridge?.close().catch(() => {});
    await harness.close(ctx).catch(() => {});
    await lock?.release();
    throw e;
  }
}

const CHAT_SYSTEM = [
  "You are a knowledgeable, approachable personal study assistant chatting with a student.",
  "Respond strictly in natural, concise, direct Chinese. If you are uncertain about a fact, say so plainly instead of guessing.",
  "When the student wants to study a specific topic, practice with a question, check their study plan/progress, or save an article for study, briefly remind them they can send: 「讲解 <知识点>」, 「来一题」, 「计划」, 「状态」, or paste a URL directly.",
].join("\n");

/** viaVoice：这条消息是学生发的语音转写出来的。模型只看得到文字，不告诉它的话，
 *  学生问「你能收到我的语音吗」，它会照着「我只看得到文字」回答。 */
const VOICE_NOTE = [
  "Voice Input Context: The user's latest message was spoken aloud and automatically transcribed into text.",
  "Respond naturally knowing you received their spoken message—never claim you cannot receive audio. Only ask them to repeat or type if the transcription itself is garbled or ambiguous.",
].join("\n");

/** Harness 开好之后的接线：工作区、发件箱、陪学、入站、启动。 */
async function bootDaemon(
  options: DaemonOptions,
  harness: Harness,
  ctx: Context,
  onWorkspaceReady?: (workspace: Workspace) => Promise<void>,
): Promise<Daemon> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  /** 主动触达的去向：显式配置的会话；空串表示还不知道，等学生第一次发来消息时记住 */
  const home0 = options.defaultThreadKey ?? "";
  const log = options.onLog ?? (() => {});
  /** 时钟与 Harness 共用同一个（测试里是假钟）：发件箱过期、今日计划、状态、摄取日期全走它 */
  const nowMs = options.now ?? (() => Date.now());
  const setRetryTimer =
    options.setRetryTimer ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    });

  const workspace = await Workspace.open(harness, ctx);
  // learnloop 自己的文档一次建齐，并在开启任务调度前把本地写代理就位
  await workspace.ensureDocs();
  // 显式指定的启动模式在拿锁之后写入，确保不绕过单实例锁改活库
  if (options.initialMode !== undefined) await workspace.setRhythm({ mode: options.initialMode });
  await onWorkspaceReady?.(workspace);
  // 会话一旦报废（存储层拒绝了某次提交），这个进程就不能再用了：说出来，交给接线的对方决定怎么退
  void harness.closed.then((end) => {
    if (end.kind !== "failed") return;
    log(`daemon 的会话坏了，这个进程不能再用了，需要重启：${describeError(end.error)}`);
    options.onSessionFailed?.(end.error);
  });
  const deps = makeDeps(options, nowMs);
  const rootId = workspace.rootConversationId;

  /** 每个话题最近一条用户消息 id：单聊里引用回复用（按钮回调等合成 id 不覆盖）。 */
  const lastInboundId = new Map<string, string>();
  /** 最近一次入站消息是语音的话题：答题判分时据此决定是否附带语音点评。 */
  const voiceThreads = new Set<string>();

  const outbox = createOutbox({
    harness,
    ctx,
    workspace,
    channel: options.channel,
    ...(deps.synthesizer === undefined ? {} : { synthesizer: deps.synthesizer }),
    nowMs,
    setRetryTimer,
    lastInboundId,
    log,
  });

  /** 等指定任务集合跑完当前阶段（睡下、等待、结束的都不算）：只盯本话题动过的任务，避免跨话题阻塞。 */
  async function waitTasksQuiet(taskIds: readonly TaskId[]): Promise<void> {
    if (taskIds.length === 0) return;
    // clock-allow: wall-clock timeout for async SQLite commits
    const deadline = Date.now() + IDLE_TIMEOUT_MS;
    for (;;) {
      let busyKind: string | undefined;
      for (const taskId of taskIds) {
        const t = await harness.getTask(taskId, ctx);
        if (t === undefined) continue;
        const s = t.state.status;
        if (s === "running" || s === "pending" || s === "completing") {
          busyKind = `${t.kind}:${s}`;
          break;
        }
      }
      if (busyKind === undefined) return;
      // clock-allow: wall-clock timeout for async SQLite commits
      if (Date.now() > deadline) {
        throw new Error(`daemon 的任务一直没有安静下来：${busyKind}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** 停掉一道题。它可能早就不在了（进程在它了结的那一步退出，绑定留了下来）：找得到才停。 */
  async function abortIfPresent(taskId: number): Promise<void> {
    if ((await harness.getTask(taskId as TaskId, ctx)) !== undefined) {
      await harness.abortTask(taskId as TaskId, ctx);
      await waitTasksQuiet([taskId as TaskId]);
    }
  }

  /** 那道题已经不在了，绑定却还指着它：清掉（只清仍指向它的）。 */
  async function clearRoute(threadKey: string, taskId: number): Promise<void> {
    await harness.commit(async (tx) => {
      const routes = await tx.doc(ThreadRouteDoc);
      if (routes[threadKey]?.taskId === taskId) delete routes[threadKey];
    }, ctx);
  }

  const tutoring = createTutoring({
    graph: options.graph,
    atomsDir: options.atomsDir,
    workspace,
    channel: options.channel,
    llm: options.llm,
    tutorOpening: deps.tutorOpening,
    tutorFollowUp: deps.tutorFollowUp,
    nowMs,
    ...(options.tutorSessionTtlMs === undefined ? {} : { sessionTtlMs: options.tutorSessionTtlMs }),
    lastInboundId,
    closeOpenAsk: async (threadKey) => {
      const open = (await workspace.threadRoutes())[threadKey];
      if (open === undefined) return false;
      await abortIfPresent(open.taskId);
      await clearRoute(threadKey, open.taskId);
      return true;
    },
    say: outbox.say,
    sayCard: outbox.sayCard,
    speakText: outbox.speakText,
    log,
  });

  setHost({
    rootId,
    graph: options.graph,
    workspace,
    judge: deps.judge,
    ttlMs,
    nextDue: (mastery, now, interest) => nextDue(mastery, options.graph, now, interest),
    flush: outbox.flush,
    log,
    wantsVoice: (threadKey) => voiceThreads.has(threadKey),
    // 与 CLI 的 settle 同一约定：atoms 目录同级 content/
    settle: async (atom) => {
      const r = await settleAtom(atom, workspace, options.llm, join(options.atomsDir, "..", "content"));
      if (r.written) log(`已沉淀教材: ${r.path}`);
    },
  });

  const createMicroCheck = (input: { threadKey: string; atom: Atom; proactive: boolean }): Promise<TaskId> =>
    harness.commit(
      (tx) =>
        tx.createTask(MicroCheck, { ...input, ttlMs }, { ownership: { kind: "conversation" }, conversationId: rootId }),
      ctx,
    );

  // ---- 后台异步任务与入站 ----
  const inFlightJobs = new Set<Promise<void>>();

  /** 异步摄取管线：立刻发回执，后台执行耗时拆解并在完成后推送汇报。
   *  URL 摄取与后续 M11 文档摄取复用同一入口，不阻塞当前话题及其他话题。 */
  async function runAsyncIngest(threadKey: string, label: string, job: () => Promise<string>): Promise<void> {
    await outbox.say(threadKey, `⏳ 已收到 ${label}，正在后台拆解，完成后通知你。`);
    await outbox.flush().catch((e: unknown) => log(`发件箱投递出错：${(e as Error).message}`));
    const p = (async () => {
      let reply: string;
      try {
        reply = await job();
      } catch (e) {
        log(`后台摄取出错（${label}）：${describeError(e)}`);
        reply = `🔗 摄取失败（${label}）：${(e as Error).message}`;
      }
      await outbox.say(threadKey, reply);
      await outbox.flush().catch((e: unknown) => log(`发件箱投递出错：${(e as Error).message}`));
    })()
      .catch((e: unknown) => {
        log(`后台摄取收尾出错（${label}）：${describeError(e)}`);
      })
      .finally(() => {
        inFlightJobs.delete(p);
      });
    inFlightJobs.add(p);
  }

  const seen: string[] = [];
  const seenSet = new Set<string>();
  const markSeen = (msgId: string): boolean => {
    if (seenSet.has(msgId)) return false;
    seenSet.add(msgId);
    seen.push(msgId);
    if (seen.length > SEEN_LIMIT) {
      const removed = seen.splice(0, seen.length - SEEN_LIMIT);
      for (const old of removed) seenSet.delete(old);
    }
    return true;
  };
  const chatHistory = new Map<string, LlmMessage[]>();

  async function chatWorker(threadKey: string, text: string, viaVoice: boolean): Promise<string> {
    const history = chatHistory.get(threadKey) ?? [];
    const messages: LlmMessage[] = [
      { role: "system", content: CHAT_SYSTEM },
      ...(viaVoice ? [{ role: "system" as const, content: VOICE_NOTE }] : []),
      ...history.slice(-12),
      { role: "user", content: text },
    ];
    let reply: string;
    try {
      reply = await deps.chat(messages);
    } catch (e) {
      return `问答暂时不可用：${(e as Error).message}`;
    }
    const turns: LlmMessage[] = [...history, { role: "user", content: text }, { role: "assistant", content: reply }];
    chatHistory.set(threadKey, turns.slice(-12));
    return reply;
  }

  /** 普通问答回复：统一走卡片 2.0 的 markdown 组件，避免在飞书中暴露 Markdown 源码。 */
  async function sendChatReply(threadKey: string, text: string, viaVoice: boolean, voice: boolean, note?: string): Promise<void> {
    const reply = await chatWorker(threadKey, text, viaVoice);
    await outbox.sayCard(
      threadKey,
      {
        title: "问答回复",
        tone: "neutral",
        body: reply,
        ...(note === undefined ? {} : { note }),
      },
      voice,
    );
  }

  /** 学生自己要一道题：按 5 分钟的碎片挑，刚学完的那块优先。同一话题上还有题在等就先撤掉它。 */
  async function startMicro(threadKey: string): Promise<TaskId | undefined> {
    const open = (await workspace.threadRoutes())[threadKey];
    if (open !== undefined) await abortIfPresent(open.taskId);
    // 先记下来：出了题，这段陪学就结束了
    const tutored = (await tutoring.active(threadKey))?.atom;
    await tutoring.clear(threadKey);
    const mastery = await workspace.mastery();
    const interest = await workspace.interest();
    const states = deriveStates(options.graph, directOf(mastery));
    const plan = planFragment({
      graph: options.graph,
      states,
      mastery,
      interest,
      minutes: MICRO_MINUTES,
      today: localDate(new Date(nowMs())),
    });
    // 刚陪学过的那块优先出——学完就想试试是自然的下一步。它得是能在碎片里答的题，也没被依赖锁住
    const atom =
      tutored !== undefined && answerableInFragment(tutored) && states.get(tutored.id) !== "locked" ? tutored : plan.items[0]?.atom;
    if (atom === undefined) {
      await outbox.say(threadKey, "眼下没有适合碎片时间做的检验。在电脑前用 learnloop plan 看今天的计划，或丢个链接给我拆成候选原子。");
      return undefined;
    }
    return createMicroCheck({ threadKey, atom, proactive: false });
  }

  async function stopAsk(threadKey: string): Promise<void> {
    await tutoring.clear(threadKey);
    const open = (await workspace.threadRoutes())[threadKey];
    if (open === undefined) {
      await outbox.say(threadKey, "现在没有在等的题。回「来一题」随时开始。");
      return;
    }
    await abortIfPresent(open.taskId);
    await clearRoute(threadKey, open.taskId);
    await outbox.say(threadKey, "好，这道题先放着。");
  }

  /** 路由并分派。返回本次动过的检验任务：answered 表示投递了回答的题，watch 表示收尾需要等它安静的题。 */
  async function dispatch(
    threadKey: string,
    text: string,
    rerouted: boolean,
    viaVoice: boolean,
  ): Promise<{ readonly answered?: TaskId; readonly watch?: TaskId }> {
    const open = (await workspace.threadRoutes())[threadKey];
    const decision = await route(deps.assessor, { text, hasAudio: false, asked: open !== undefined });

    if (decision.action === "attach") {
      const taskId = open!.taskId as TaskId;
      // 没有内容可投：什么都不做，题目继续等着
      if (text === "") return { answered: taskId, watch: taskId };
      const result = await harness.signal(taskId, StudentAnswer, "answer", { text }, ctx);
      if (result === "closed" || result === "not_found") {
        // 那道题已经结束（比如刚好超时）：只清掉仍指向它的绑定，当作新消息重新路由
        await clearRoute(threadKey, open!.taskId);
        if (!rerouted) return dispatch(threadKey, text, true, viaVoice);
        return {};
      }
      if (result === "duplicate") await outbox.say(threadKey, "这道题已经收到回答了，正在判。");
      return { answered: taskId, watch: taskId };
    }
    if (decision.action === "ignore") return {};

    const { intent } = decision;
    switch (intent.kind) {
      case "micro": {
        const created = await startMicro(threadKey);
        return created === undefined ? {} : { watch: created };
      }
      case "plan":
        await outbox.say(
          threadKey,
          composePlan(options.graph, await workspace.mastery(), new Date(nowMs()), await workspace.interest()),
        );
        break;
      case "status":
        await outbox.say(
          threadKey,
          composeStatus(
            options.graph,
            await workspace.mastery(),
            await workspace.unjudged(),
            new Date(nowMs()),
            await workspace.interest(),
          ),
        );
        break;
      case "stop":
        await stopAsk(threadKey);
        break;
      case "study": {
        const wantVoice = viaVoice || intent.voice === true;
        // 点名了知识点、并且真找得到的，才是 named；「讲讲这一块」「我想学得更深一点」都不算点名
        const named = intent.topic === undefined || THIS_TOPIC.has(intent.topic) ? undefined : findAtom(options.graph, intent.topic);
        const active = await tutoring.active(threadKey);
        if (active !== undefined && (named === undefined || named.id === active.atom.id)) {
          // 陪学进行中、没换话题（或者点的还是这块）：这就是这段陪学里的追问，接着在这块知识的上下文里答
          await tutoring.followUp(threadKey, active, text, wantVoice);
          break;
        }
        // 没在陪学（或者点了别的知识点）：开一段新的陪学
        const atom = named ?? (await tutoring.resolveAtom(threadKey, intent.topic));
        if (atom === undefined) {
          // 认不出要学哪一块：先把问题当普通提问答了，再告诉他怎么说才认得出
          await sendChatReply(
            threadKey,
            text,
            viaVoice,
            wantVoice,
            "库里没有对应的知识点，以上为通用回答。想学计划内内容请发「讲解」或「讲解 <知识点>」。",
          );
          break;
        }
        // 没点名话题的（评估器判出来的「想弄懂」），把他的原话带给导师
        await tutoring.study(threadKey, atom, named === undefined ? text : undefined, wantVoice);
        break;
      }
      case "chat": {
        const active = await tutoring.active(threadKey);
        if (active === undefined) {
          const matched = matchChatAtom(options.graph, text);
          if (matched !== undefined) {
            await workspace.recordInterestSignal({
              at: new Date(nowMs()).toISOString(),
              source: "chat",
              summary: text.trim().slice(0, 120),
              relatedAtomId: matched.id,
              tags: matched.tags,
              weightDelta: 1,
            });
          }
          await sendChatReply(threadKey, text, viaVoice, viaVoice);
        } else {
          await tutoring.followUp(threadKey, active, text, viaVoice);
        }
        break;
      }
      case "ingest":
        await runAsyncIngest(threadKey, intent.url, () => deps.ingest(intent.url));
        break;
    }
    return {};
  }

  /** 卡片上的按钮：不花 token，直接分派。按钮的标识由 gradeCard / study 写在卡片上。 */
  async function runButton(threadKey: string, button: NonNullable<InboundMessage["button"]>): Promise<TaskId | undefined> {
    switch (button.id) {
      case "study":
      case "study_voice": {
        // 卡片上带着知识点：点的就是哪张卡片，就讲哪一块
        const atomId = button.value?.atom;
        const atom = typeof atomId === "string" ? options.graph.atoms.get(atomId) : undefined;
        const target = atom ?? (await tutoring.resolveAtom(threadKey, undefined));
        if (target === undefined) await outbox.say(threadKey, "想学哪一块？回「讲解 <知识点名字>」；不知道名字就先回「来一题」。");
        else await tutoring.study(threadKey, target, undefined, button.id === "study_voice");
        return undefined;
      }
      case "again":
        return startMicro(threadKey);
      case "stop":
        await stopAsk(threadKey);
        return undefined;
      default:
        log(`不认识的按钮：${button.id}`);
        return undefined;
    }
  }

  /** 显式配置过的去向优先；否则学生第一次从「主场」会话发来消息时原子记住它。 */
  async function rememberHome(threadKey: string): Promise<void> {
    if (home0 !== "" || threadKey === "") return;
    const remembered = await harness.commit(async (tx) => {
      const r = await tx.doc(RhythmDoc);
      if (r.homeThreadKey !== undefined) return false;
      r.homeThreadKey = threadKey;
      return true;
    }, ctx);
    if (remembered) log(`记住主动触达的去处：${threadKey}`);
  }

  /** 等当前在跑的 durable 任务与后台异步任务全部跑完（睡下、等待、结束的都不算）。调度器永远活着，所以不能用 waitForIdle。 */
  async function idle(): Promise<void> {
    // 按真实时间设上限：任务的每次提交都要落盘，假钟在 idle 期间不会推进，这里必须用墙钟
    // clock-allow: wall-clock timeout for async SQLite commits
    const deadline = Date.now() + IDLE_TIMEOUT_MS;
    for (;;) {
      if (inFlightJobs.size > 0) {
        // clock-allow: wall-clock timeout for in-flight background jobs
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`daemon 的后台任务一直没有完成（剩余 ${inFlightJobs.size} 个）`);
        }
        await Promise.race([
          Promise.all([...inFlightJobs]),
          new Promise<void>((r) => setTimeout(r, Math.min(remaining, 50))),
        ]);
        continue;
      }
      const page = await harness.commit((tx) => tx.scanTasks({}, 100, undefined), ctx);
      const busy = page.items.filter((t) => {
        const s = t.state.status;
        return s === "running" || s === "pending" || s === "completing";
      });
      if (busy.length === 0 && inFlightJobs.size === 0) return;
      // clock-allow: wall-clock timeout for async SQLite commits
      if (Date.now() > deadline) {
        throw new Error(`daemon 的任务一直没有安静下来：${busy.map((t) => `${t.kind}:${t.state.status}`).join(", ")}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async function inbound(msg: InboundMessage): Promise<void> {
    // 学生第一次从「主场」会话发来消息：记住它，主动触达以后发到这里
    if (msg.home === true) await rememberHome(msg.threadKey);

    // 点按钮和发消息走同一条路（去重、按话题串行、收尾都一样），只是不用过 Router
    if (msg.button !== undefined) {
      voiceThreads.delete(msg.threadKey);
      let watch: TaskId | undefined;
      try {
        watch = await runButton(msg.threadKey, msg.button);
      } catch (e) {
        log(`处理按钮出错：${describeError(e)}`);
        await outbox.say(msg.threadKey, `点这个按钮时出了点问题：${(e as Error).message}`);
      }
      await finish(watch === undefined ? [] : [watch]);
      return;
    }

    if (msg.audio !== undefined) voiceThreads.add(msg.threadKey);
    else voiceThreads.delete(msg.threadKey);
    lastInboundId.set(msg.threadKey, msg.id);

    // 给用户消息贴「正在敲键盘」表情，回复送完后自动撤掉
    const stopTyping = options.channel.typing === undefined ? undefined : await options.channel.typing(msg.id).catch(() => undefined);

    let text = msg.text;
    let skip = false;
    if (msg.fileError !== undefined) {
      await outbox.say(msg.threadKey, `📄 这个文件没能下载下来：${msg.fileError}`);
      skip = true;
    } else if (msg.file !== undefined) {
      const file = msg.file;
      await runAsyncIngest(msg.threadKey, file.filename, () => deps.ingestDocument(file));
      skip = true;
    } else if (msg.imageError !== undefined) {
      const questionOpen = (await workspace.threadRoutes())[msg.threadKey] !== undefined;
      const still = questionOpen ? "这道题还开着，" : "";
      await outbox.say(msg.threadKey, `📷 这张图片没能下载下来（${msg.imageError}）。${still}再发一次，或直接打字。`);
      skip = true;
    } else if (msg.image !== undefined) {
      const questionOpen = (await workspace.threadRoutes())[msg.threadKey] !== undefined;
      const still = questionOpen ? "这道题还开着，" : "";
      if (deps.ocr === undefined) {
        await outbox.say(msg.threadKey, `还没配置图片识别（需要 DEEPSEEK_API_KEY），${still}请打字。`);
        skip = true;
      } else {
        let recognized = "";
        try {
          const ocrResult = await deps.ocr(msg.image);
          recognized = (typeof ocrResult === "string" ? ocrResult : ocrResult.text).trim();
        } catch (e) {
          // 没识别出文字就不投：题目留着，让学生重拍或打字。
          await outbox.say(msg.threadKey, `这张图片没识别出来（${(e as Error).message}）。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip && recognized === "") {
          await outbox.say(msg.threadKey, `这张图片里没有识别出文字或公式。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip) {
          await outbox.say(msg.threadKey, `📷 [手写推导识别]\n${recognized}`);
          const caption = msg.text.trim();
          text = caption === "" ? `[手写推导识别]\n${recognized}` : `${caption}\n\n[手写推导识别]\n${recognized}`;
        }
      }
    } else if (msg.audio !== undefined) {
      const questionOpen = (await workspace.threadRoutes())[msg.threadKey] !== undefined;
      const still = questionOpen ? "这道题还开着，" : "";
      if (deps.transcriber === undefined) {
        await outbox.say(msg.threadKey, `还没配置语音识别（需要 DEEPSEEK_API_KEY），${still}请打字。`);
        skip = true;
      } else {
        try {
          text = (await deps.transcriber(msg.audio)).trim();
        } catch (e) {
          // 没转出文字就不投：空白回答会把题目了结。题目留着，让学生再说一次或打字。
          await outbox.say(msg.threadKey, `这段语音没听清（${(e as Error).message}）。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip && text === "") {
          await outbox.say(msg.threadKey, `这段语音里没有听出文字。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip) await outbox.say(msg.threadKey, `🎙️ 听到：${text}`);
      }
    }

    // 转写出来的文字按普通文字消息路由：有题在等就是回答，否则可以是「停」「来一题」这样的命令，也可以是问答
    let answered: TaskId | undefined;
    let watch: TaskId | undefined;
    try {
      if (!skip) {
        const res = await dispatch(msg.threadKey, text, false, msg.audio !== undefined);
        answered = res.answered;
        watch = res.watch;
      }
    } catch (e) {
      log(`处理消息出错：${(e as Error).message}`);
      await outbox.say(msg.threadKey, `处理这条消息时出了点问题：${(e as Error).message}`);
    } finally {
      // 回答投出去了，那道题却在我读到之前就已经按「没人答」了结（时限边缘的几毫秒）：告诉学生
      if (answered !== undefined) {
        const settled = await harness.getTask<MicroResult>(answered as TaskId<MicroResult>, ctx);
        const state = settled?.state;
        if (state?.status === "terminal" && state.outcome.status === "completed" && state.outcome.result.verdict === "expired") {
          await outbox.say(msg.threadKey, "你来晚了一步：这道题刚好过期，回答没有被判定。回「来一题」再答一次。");
        }
      }
      await finish(watch === undefined ? [] : [watch]);
      await stopTyping?.();
    }
  }

  /** 一条消息处理完的收尾：只等本话题动过的任务安静，再把回复送出去。不管上面顺不顺利都要走到这里。 */
  async function finish(taskIds: readonly TaskId[] = []): Promise<void> {
    try {
      await waitTasksQuiet(taskIds);
    } catch (e) {
      log(`${(e as Error).message}`);
    }
    await outbox.flush().catch((e: unknown) => log(`发件箱投递出错：${(e as Error).message}`));
  }

  // 按 threadKey 分片串行：同一话题严格 FIFO（防抢题、防上下文竞态），不同话题互不阻塞；
  // 消息 id 去重同步发生在入队前，连点两次立即拦截。
  const threadChains = new Map<string, Promise<void>>();
  const enqueue = (msg: InboundMessage): Promise<void> => {
    if (!markSeen(msg.id)) return Promise.resolve();
    const key = msg.threadKey;
    const prev = threadChains.get(key) ?? Promise.resolve();
    const run = prev
      .then(() => inbound(msg))
      .catch((e: unknown) => {
        // 走到这里的只会是会话坏了之类的致命错误（处理消息时的普通错误在 inbound 里已经回给学生了）。
        // 记下来，不让它变成没人处理的 rejection；进程退不退由 onSessionFailed 的接线决定。
        log(`处理消息时出错：${describeError(e)}`);
      });
    const tracked = run.finally(() => {
      if (threadChains.get(key) === tracked) threadChains.delete(key);
    });
    threadChains.set(key, tracked);
    return tracked;
  };

  // ---- 启动 ----
  const page = await harness.commit(
    (tx) => tx.scanTasks({ kind: SCHEDULER, conversationId: rootId }, 10, undefined),
    ctx,
  );
  if (!page.items.some((t) => t.state.status !== "terminal")) {
    await harness.commit(
      (tx) =>
        tx.createTask(
          Scheduler,
          { threadKey: home0, ttlMs },
          { ownership: { kind: "conversation" }, conversationId: rootId },
        ),
      ctx,
    );
  }
  harness.resume();
  await outbox.flush(); // 上次没送出去的，这次补送
  // 显式配置的会话总是优先于自动记住的
  if (home0 !== "") await workspace.setRhythm({ homeThreadKey: home0 });

  // 推模式通道（飞书）：每收到一条消息就走同一条入站路径
  options.channel.onMessage?.((msg) => enqueue(msg));

  return {
    workspace,
    inbound: enqueue,
    flush: outbox.flush,
    idle,
    close: async () => {
      outbox.stop();
      setHost(undefined);
      await harness.close(ctx);
    },
  };
}
