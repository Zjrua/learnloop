/** 把 Router、Worker、durable task 和通道接起来：一个常驻进程。
 *
 * 单库：Harness（pi-durable 的会话 + 任务调度）同时就是 Workspace 的 Session——证据、节奏、
 * 话题路由都在同一个 SQLite 文件里。
 *
 * 消息怎么走：
 *   通道 → 去重 →（语音先转写）→ Router（先 Gate，判不了才 Assessor）→ Worker
 *   Worker 不直接回话，只写发件箱；daemon 把发件箱投递回通道。
 * 主动找人（到期复习）只由 Scheduler 发起，默认 observe：按 auto 的规则推演并记录，不真推。 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { Storage, TaskId } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { deriveStates, type Atom, type Graph } from "@learnloop/core";
import {
  OutboxDoc,
  RhythmDoc,
  ThreadRouteDoc,
  Workspace,
  cardAsText,
  type MasteryValue,
  type OutboundCard,
  type OutboxItem,
  type UnjudgedValue,
} from "@learnloop/durable";
import {
  answerableInFragment,
  buildMasteryLine,
  chat,
  condenseHistory,
  deepseekAsr,
  deepseekTts,
  EMPTY_SUMMARY,
  fetchPageText,
  judge,
  planDay,
  planFragment,
  scheduleOf,
  settledChapterPath,
  settleAtom,
  tutorFollowUpTurn,
  tutorOpeningTurn,
  webChat,
  type CheckContext,
  type LlmConfig,
  type LlmMessage,
  type SummaryState,
  type Synthesizer,
  type Transcriber,
  type TutorOpening,
  type VoiceConfig,
} from "@learnloop/agent";
import { llmAssessor } from "./assessor.ts";
import type { Channel, InboundMessage } from "./channel.ts";
import { describeError } from "./errors.ts";
import { ingestReply, ingestUrl } from "./ingest.ts";
import { inQuietHours } from "./rhythm.ts";
import { route, type Assessor } from "./router.ts";
import { acquireDaemonLock, openSharedStorage } from "./shared-db.ts";
import { splitForSpeech } from "./speech.ts";
import {
  LoopTasks,
  SCHEDULER,
  Scheduler,
  StudentAnswer,
  MicroCheck,
  type MicroResult,
  setHost,
} from "./tasks.ts";

const DAY_MS = 86_400_000;
/** 一道题默认等多久 */
export const DEFAULT_TTL_MS = 30 * 60_000;
/** 「来一题」按多长的碎片时间挑题 */
const MICRO_MINUTES = 5;
const SEEN_LIMIT = 500;
/** 等任务安静的真实时间上限 */
const IDLE_TIMEOUT_MS = 30_000;
/** 一条消息送不出去时，一次比一次等得久再重试 */
const RETRY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 连续这么多次送不出去就放弃这条消息 */
export const MAX_SEND_ATTEMPTS = 8;

export type DaemonDeps = {
  readonly judge: NonNullable<CheckContext["judge"]>;
  readonly chat: (messages: readonly LlmMessage[]) => Promise<string>;
  readonly assessor: Assessor;
  /** 一条链接 → 给学生的汇报 */
  readonly ingest: (url: string) => Promise<string>;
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
};

export type DaemonOptions = {
  readonly db: string;
  readonly atomsDir: string;
  readonly graph: Graph;
  readonly channel: Channel;
  readonly llm: LlmConfig;
  /** DeepSeek 的 key：开了才有语音转写与联网问答 */
  readonly voice?: VoiceConfig;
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
  /** 主动触达发到哪个话题。不传表示还不知道：学生第一次从通道发来「主场」会话的消息后记住 */
  readonly defaultThreadKey?: string;
  readonly onLog?: (line: string) => void;
  /** 会话报废了：存储层拒绝了某次提交，这个进程不能再读写库。接线的一方据此收尾退出 */
  readonly onSessionFailed?: (error: unknown) => void;
};

export type Daemon = {
  readonly workspace: Workspace;
  /** 一条外部消息进来。调用之间是串行的：后一条等前一条处理完 */
  inbound(msg: InboundMessage): Promise<void>;
  /** 把发件箱里没送出去的都送掉 */
  flush(): Promise<void>;
  /** 等当前在跑的任务都跑完（睡下的不算） */
  idle(): Promise<void>;
  close(): Promise<void>;
};

/** 下一个到期的碎片检验：纯从证据链推（到期 = lastPassedAt + 间隔），最早的到期时刻在前。 */
export function nextDue(mastery: MasteryValue, graph: Graph, now: Date): { at: number; atomId: string; reason: string } | undefined {
  let best: { at: number; atomId: string; reason: string } | undefined;
  for (const [atomId, record] of Object.entries(mastery)) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined || !answerableInFragment(atom) || record.lastPassedAt === undefined) continue;
    const s = scheduleOf(record, now);
    if (s === undefined) continue;
    const at = Date.parse(record.lastPassedAt) + s.intervalDays * DAY_MS;
    // 日期写坏了（解析不出时间）的记录不参与调度，否则睡到 NaN 会把调度器带偏
    if (!Number.isFinite(at)) continue;
    if (best === undefined || at < best.at) {
      best = {
        at,
        atomId,
        reason: s.dueInDays <= 0 ? `到期复习，已逾期 ${Math.abs(s.dueInDays)} 天` : `还有 ${s.dueInDays} 天到期`,
      };
    }
  }
  return best;
}

const directOf = (mastery: MasteryValue): Map<string, "done" | "learning"> => {
  const direct = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) direct.set(atomId, record.state);
  return direct;
};

const id = (atomId: string): string => atomId.replace("ka/", "");

function composePlan(graph: Graph, mastery: MasteryValue): string {
  const plan = planDay({ graph, states: deriveStates(graph, directOf(mastery)), mastery });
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

function composeStatus(graph: Graph, mastery: MasteryValue, unjudged: UnjudgedValue): string {
  const states = deriveStates(graph, directOf(mastery));
  const counts = { done: 0, learning: 0, ready: 0, locked: 0 };
  for (const s of states.values()) counts[s] += 1;
  const plan = planDay({ graph, states, mastery });
  const due = Object.values(mastery).filter((record) => {
    const s = scheduleOf(record);
    return s !== undefined && s.dueInDays <= 0;
  }).length;
  const unjudgedCount = Object.values(unjudged).reduce((n, entries) => n + entries.length, 0);
  return [
    `📊 ${graph.atoms.size} 原子 — ✅${counts.done} 🔥${counts.learning} ▶️${counts.ready} 🔒${counts.locked}`,
    `今日计划: ${plan.suggested.length > 0 ? plan.suggested.map((p) => p.line).join(", ") : "无"} · 到期复习 ${due} 个 · 未判定 ${unjudgedCount} 项`,
  ].join("\n");
}

function makeDeps(options: DaemonOptions): DaemonDeps {
  const { llm, voice, atomsDir } = options;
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
          { readUrl: (u) => fetchPageText(u), complete: (m) => chat(llm, m, 4000) },
          url,
          join(atomsDir, ".candidates"),
        );
        return ingestReply(url, report);
      } catch (e) {
        return ingestReply(url, { accepted: 0, rejected: 0 }, (e as Error).message);
      }
    },
    tutorOpening: (atom, opening, onDelta) => tutorOpeningTurn(llm, atom, opening, onDelta),
    tutorFollowUp: (atom, history, asked, masteryLine, summary, onDelta) =>
      tutorFollowUpTurn(llm, atom, history, asked, masteryLine, summary, onDelta),
    ...(voice === undefined ? {} : { transcriber: deepseekAsr(voice), synthesizer: deepseekTts(voice) }),
  };
  return { ...defaults, ...options.overrides };
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const ctx = BACKGROUND_CONTEXT;
  if (options.storage === undefined) await mkdir(dirname(options.db), { recursive: true });
  // 同一个库同一时刻只能有一个 daemon，用库旁边的锁文件认 PID。测试里传入现成的存储，不认领。
  const lock = options.storage === undefined ? await acquireDaemonLock(options.db) : undefined;
  const registry = createRegistry();
  registry.install(LoopTasks);
  let harness: Harness;
  try {
    harness = await Harness.open(
      options.storage ?? (await openSharedStorage(options.db)),
      {
        models: createModels(),
        registry,
        // 这个库不是 daemon 独占的：终端里的 learnloop 命令也在写它。读过的文档用完即丢，下次读回库里取——
        // 否则 daemon 拿旧证据链判分再写回，会盖掉终端里刚记的证据（见 shared-db.ts）
        settings: { documentRetentionMs: 0 },
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
      },
      ctx,
    );
  } catch (e) {
    await lock?.release();
    throw e;
  }
  try {
    const daemon = await bootDaemon(options, harness, ctx);
    return {
      ...daemon,
      close: async () => {
        try {
          await daemon.close();
        } finally {
          await lock?.release();
        }
      },
    };
  } catch (e) {
    await harness.close(ctx).catch(() => {});
    await lock?.release();
    throw e;
  }
}

/** Harness 开好之后的接线：工作区、发件箱、入站、启动。 */
async function bootDaemon(options: DaemonOptions, harness: Harness, ctx: Context): Promise<Daemon> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  /** 主动触达的去向：显式配置的会话；空串表示还不知道，等学生第一次发来消息时记住 */
  const home0 = options.defaultThreadKey ?? "";
  const log = options.onLog ?? (() => {});
  /** 时钟与 Harness 共用同一个（测试里是假钟）：发件箱里题目的「过期」按它算 */
  const nowMs = options.now ?? Date.now;
  const setRetryTimer = options.setRetryTimer ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  });

  const workspace = await Workspace.open(harness, ctx);
  // learnloop 自己的文档一次建齐：之后终端里的命令只会改已有的文档，不会抢在 daemon 前面占用 id（见 ALL_DOCS）
  await workspace.ensureDocs();
  // 会话一旦报废（存储层拒绝了某次提交），这个进程就不能再用了：说出来，交给接线的对方决定怎么退
  void harness.closed.then((end) => {
    if (end.kind !== "failed") return;
    log(`daemon 的会话坏了，这个进程不能再用了，需要重启：${describeError(end.error)}`);
    options.onSessionFailed?.(end.error);
  });
  const deps = makeDeps(options);
  const rootId = workspace.rootConversationId;

  // ---- 发件箱 ----
  // 同一时刻只跑一轮投递。一轮结束时会再看一眼发件箱：在它的快照之后、结束之前放进来的消息，
  // 不能因为「刚好赶上别人在送」就一直等着没人送。
  // 送失败的消息等一会儿再试，一次比一次久；连续失败到上限就放弃这条。
  let draining: Promise<void> | undefined;
  let rerun = false;
  let cancelRetry: (() => void) | undefined;

  const outboxItems = async (): Promise<OutboxItem[]> =>
    ((await harness.snapshot(OutboxDoc, ctx)) ?? { items: [] }).items.map((item) => ({ ...item }));

  const retryDelay = (attempts: number): number =>
    RETRY_BACKOFF_MS[Math.min(attempts, RETRY_BACKOFF_MS.length) - 1] ?? RETRY_BACKOFF_MS[0];

  /** 给还没送出去的消息里最早的那次重试上定时器 */
  const armRetry = (items: readonly OutboxItem[]): void => {
    cancelRetry?.();
    cancelRetry = undefined;
    const first = items.reduce<number | undefined>(
      (min, item) => (item.retryAt !== undefined && (min === undefined || item.retryAt < min) ? item.retryAt : min),
      undefined,
    );
    if (first === undefined) return;
    cancelRetry = setRetryTimer(
      () => {
        cancelRetry = undefined;
        void flush().catch(() => {});
      },
      Math.max(0, first - nowMs()),
    );
  };

  /** 每个话题最近一条用户消息 id：单聊里引用回复用（按钮回调等合成 id 不覆盖）。 */
  const lastInboundId = new Map<string, string>();

  /** 合成并依次发送多段语音（文字/卡片已送达后再调用，失败只打日志不中断主流程）。 */
  async function speakText(threadKey: string, rawText: string): Promise<void> {
    if (deps.synthesizer === undefined || options.channel.sendAudio === undefined) return;
    const segments = splitForSpeech(rawText);
    for (const seg of segments) {
      try {
        const audio = await deps.synthesizer(seg);
        await options.channel.sendAudio(threadKey, audio);
      } catch (e) {
        log(`语音回复发送失败（文字已送达）：${describeError(e)}`);
        break;
      }
    }
  }

  const flush = (): Promise<void> => {
    if (draining !== undefined) {
      rerun = true;
      return draining;
    }
    draining = (async () => {
      try {
        for (let round = 0; round < 50; round++) {
          rerun = false;
          const items = await outboxItems();
          const now = nowMs();
          // 上一轮送失败、还在等退避的先不动
          const ready = items.filter((item) => item.retryAt === undefined || item.retryAt <= now);
          if (ready.length === 0) {
            if (!rerun) {
              armRetry(items);
              return;
            }
            continue;
          }
          const remove: string[] = [];
          const kept: OutboxItem[] = [];
          const notDelivered: number[] = [];
          const giveUp = (item: OutboxItem, why: string): void => {
            remove.push(item.id);
            if (item.taskId !== undefined) notDelivered.push(item.taskId);
            log(`${why}，不再送这条消息：${item.text.split("\n")[0] ?? ""}`);
          };
          // 消息可能在发件箱里等过一会儿：主动推送的题目此刻若落在免打扰时段，不再往外送
          const quiet =
            ready.some((item) => item.kind === "ask" && item.proactive === true) &&
            inQuietHours(await workspace.rhythm(), new Date(now));
          for (const item of ready) {
            const stale = item.kind === "ask" && ((item.expiresAt !== undefined && item.expiresAt <= now) || (item.proactive === true && quiet));
            if (stale) {
              giveUp(item, item.proactive === true && quiet ? "此刻是免打扰时段" : "题目已经过期");
              continue;
            }
            try {
              const replyTo = item.proactive === true ? undefined : lastInboundId.get(item.threadKey);
              await options.channel.send(item.threadKey, {
                text: item.text,
                ...(item.card === undefined ? {} : { card: item.card }),
                ...(replyTo === undefined ? {} : { replyTo }),
              });
            } catch (e) {
              const attempts = (item.attempts ?? 0) + 1;
              const head = item.text.split("\n")[0] ?? "";
              if (attempts >= MAX_SEND_ATTEMPTS) {
                giveUp(item, `连续 ${attempts} 次送不出去（${(e as Error).message}）`);
              } else {
                log(`有一条消息送不出去，稍后再试（已 ${attempts} 次；${(e as Error).message}）：${head}`);
                kept.push({ ...item, attempts, retryAt: now + retryDelay(attempts) });
              }
              continue;
            }
            remove.push(item.id);
            log(`→ [${item.threadKey}] ${item.text.split("\n")[0] ?? ""}`);
            // 学生发了语音或显式要求语音讲解：文字/卡片发出后，按合适长度切分多段语音依次播报
            if (item.voice === true) {
              await speakText(item.threadKey, item.card?.body ?? item.text);
            }
          }
          if (remove.length > 0 || kept.length > 0) {
            await harness.commit(
              async (tx) => {
                const doc = await tx.doc(OutboxDoc);
                doc.items = doc.items
                  .map((item) => kept.find((k) => k.id === item.id) ?? item)
                  .filter((item) => !remove.includes(item.id));
                if (notDelivered.length > 0) {
                  // 题目没送到学生手里：回写触达记录，别让它算成「没理会」
                  const r = await tx.doc(RhythmDoc);
                  for (const push of r.pushes) {
                    if (push.outcome === undefined && push.taskId !== undefined && notDelivered.includes(push.taskId)) {
                      push.outcome = "undelivered";
                    }
                  }
                }
              },
              ctx,
            );
          }
          // 没送到的题不用再等回答：学生没看到题，绑定着只会把他后面的话当成这道题的回答
          for (const taskId of notDelivered) await harness.abortTask(taskId as TaskId, ctx).catch(() => {});
          if (rerun) continue;
          armRetry(items.filter((item) => !ready.includes(item)).concat(kept));
          return;
        }
        log("发件箱清了 50 轮还没清空，先停手");
      } catch (e) {
        log(`发件箱投递出错：${(e as Error).message}`);
      }
    })().finally(() => {
      draining = undefined;
      // 在最后一轮快照之后、这里交还之前进来的调用：它们的消息还没被看到，再清一轮
      if (rerun) void flush().catch(() => {});
    });
    return draining;
  };

  let said = 0;
  /** 写进发件箱。Worker 不直接回话，都从这里走。 */
  const post = (
    threadKey: string,
    msg: { readonly text: string; readonly card?: OutboundCard; readonly voice?: boolean },
  ): Promise<unknown> =>
    harness.commit(async (tx) => {
      (await tx.doc(OutboxDoc)).items.push({
        id: `say:${Date.now()}:${(said += 1)}`,
        threadKey,
        text: msg.text,
        ...(msg.card === undefined ? {} : { card: msg.card }),
        ...(msg.voice === true ? { voice: true } : {}),
        createdAt: new Date().toISOString(),
      });
    }, ctx);
  const say = (threadKey: string, text: string, voice = false): Promise<unknown> =>
    post(threadKey, { text, ...(voice ? { voice: true } : {}) });
  const sayCard = (threadKey: string, card: OutboundCard, voice = false): Promise<unknown> =>
    post(threadKey, { text: cardAsText(card), card, ...(voice ? { voice: true } : {}) });

  /** 最近一次入站消息是语音的话题：答题判分时据此决定是否附带语音点评。 */
  const voiceThreads = new Set<string>();

  setHost({
    rootId,
    graph: options.graph,
    workspace,
    judge: deps.judge,
    ttlMs,
    nextDue: (mastery, now) => nextDue(mastery, options.graph, now),
    flush,
    log,
    wantsVoice: (threadKey) => voiceThreads.has(threadKey),
    // 与 CLI 的 settle 同一约定：atoms 目录同级 content/
    settle: async (atom) => {
      const r = await settleAtom(atom, workspace, options.llm, join(options.atomsDir, "..", "content"));
      if (r.written) log(`已沉淀教材: ${r.path}`);
    },
  });

  const createMicroCheck = (input: { threadKey: string; atom: Atom; proactive: boolean }): Promise<unknown> =>
    harness.commit(
      (tx) =>
        tx.createTask(MicroCheck, { ...input, ttlMs }, { ownership: { kind: "conversation" }, conversationId: rootId }),
      ctx,
    );

  // ---- 入站 ----
  const seen: string[] = [];
  const chatHistory = new Map<string, LlmMessage[]>();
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

  async function chatWorker(threadKey: string, text: string, viaVoice: boolean): Promise<string> {
    const history = chatHistory.get(threadKey) ?? [];
    const messages: LlmMessage[] = [
      { role: "system", content: CHAT_SYSTEM },
      ...(viaVoice
        ? [{ role: "system" as const, content: VOICE_NOTE }]
        : []),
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

  /** 停掉一道题。它可能早就不在了（进程在它了结的那一步退出，绑定留了下来）：找得到才停。 */
  async function abortIfPresent(taskId: number): Promise<void> {
    if (await harness.getTask(taskId as TaskId, ctx) !== undefined) await harness.abortTask(taskId as TaskId, ctx);
  }

  /** 那道题已经不在了，绑定却还指着它：清掉（只清仍指向它的）。 */
  async function clearRoute(threadKey: string, taskId: number): Promise<void> {
    await harness.commit(async (tx) => {
      const routes = await tx.doc(ThreadRouteDoc);
      if (routes[threadKey]?.taskId === taskId) delete routes[threadKey];
    }, ctx);
  }

  // ---- 陪学（「学」的意图）----
  // 学生想弄懂一块知识时进来：导师先把这块讲清楚（他刚答过题就结合着讲），之后他在这个话题上接着问，
  // 都在这块知识的上下文里答。来一题、停、或者改学别的知识点，这段陪学就结束了。
  type Tutoring = { atom: Atom; startedAt: number; history: LlmMessage[]; summary: SummaryState };
  const tutoring = new Map<string, Tutoring>();

  /** 这个话题上还在进行的陪学。之后又出过题（比如主动推送）的话，它已经过去了。 */
  async function activeTutoring(threadKey: string): Promise<Tutoring | undefined> {
    const t = tutoring.get(threadKey);
    if (t === undefined) return undefined;
    const askedAt = (await workspace.tutorMemory())[threadKey]?.askedAt;
    if (askedAt !== undefined && Date.parse(askedAt) > t.startedAt) {
      tutoring.delete(threadKey);
      return undefined;
    }
    return t;
  }

  /** 「讲讲这一块」里的指代词：说的是这个话题上最近问的那道题。 */
  const THIS = new Set(["这一块", "这块", "这个", "这道题", "这题", "刚才那道题", "刚才那个", "上面那个", "它", "刚才的", "这个知识点", "这块知识"]);
  /** 多久之内答过的题还算「刚才」：陪学开场会提到他当时怎么答的。 */
  const RECENT_ANSWER_MS = 2 * 3_600_000;

  const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, "");

  /** 按话题在原子库里找：id、标题，或者去掉符号后互相包含（「tool call」也认得「函数调用（tool_calls 协议）」）。 */
  function findAtom(topic: string): Atom | undefined {
    const key = normalize(topic);
    if (key === "") return undefined;
    const atoms = [...options.graph.atoms.values()];
    return (
      atoms.find((a) => a.id === topic || a.id === `ka/${topic}`) ??
      atoms.find((a) => normalize(a.title).includes(key)) ??
      atoms.find((a) => {
        const title = normalize(a.title);
        return title.length >= 2 && key.includes(title);
      })
    );
  }

  /** 最近的作答还站得住吗：陪学的上下文里要带「他刚才是怎么答的」。 */
  function recentAnswer(threadKey: string, memory: Awaited<ReturnType<Workspace["tutorMemory"]>>): TutorOpening["last"] {
    const m = memory[threadKey];
    if (
      m === undefined ||
      m.answer === undefined ||
      m.feedback === undefined ||
      m.settledAt === undefined ||
      (m.verdict !== "pass" && m.verdict !== "fail") ||
      nowMs() - Date.parse(m.settledAt) > RECENT_ANSWER_MS
    ) {
      return undefined;
    }
    return { answer: m.answer, verdict: m.verdict, feedback: m.feedback };
  }

  /** 「讲讲这一块」说的是哪一块：带话题的按话题找；是指代或没说，就是这个话题上最近问的那道题；
   *  话题认不出来但这个话题上刚有过题，多半是在追问它。都认不出来返回 undefined。 */
  async function resolveStudyAtom(threadKey: string, topic: string | undefined): Promise<Atom | undefined> {
    const asked = (await workspace.tutorMemory())[threadKey];
    const last = asked === undefined ? undefined : options.graph.atoms.get(asked.atomId);
    if (topic === undefined || THIS.has(topic)) return last;
    return findAtom(topic) ?? last;
  }

  /** 已沉淀的教材章节（done 的原子才有）：讲解以它为准，剥掉本地材料路径与自动生成尾注。 */
  async function settledChapter(atom: Atom): Promise<string | undefined> {
    try {
      const raw = await readFile(settledChapterPath(atom, join(options.atomsDir, "..", "content")), "utf8");
      const body = raw
        .replace(/^---[\s\S]*?---\s*/u, "")
        .replace(/\n## 材料[\s\S]*$/u, "")
        .replace(/\n> 由 LearnLoop[\s\S]*$/u, "")
        .trim();
      return body.length > 4000 ? `${body.slice(0, 4000)}…` : body;
    } catch {
      return undefined;
    }
  }

  /** 陪学开场：把这个知识点讲清楚。这个话题上还有题在等的话先收掉——看过讲解再答就不算数了。 */
  async function study(threadKey: string, atom: Atom, question?: string, voice = false): Promise<void> {
    const open = (await workspace.threadRoutes())[threadKey];
    if (open !== undefined) {
      await abortIfPresent(open.taskId);
      await clearRoute(threadKey, open.taskId);
    }
    const memory = await workspace.tutorMemory();
    const last = recentAnswer(threadKey, memory);
    const material = await settledChapter(atom);
    const opening: TutorOpening = {
      masteryLine: buildMasteryLine((await workspace.mastery())[atom.id]),
      ...(question === undefined ? {} : { question }),
      ...(material === undefined ? {} : { material }),
      // 上下文里的作答必须是在讲同一个知识点时留下的
      ...(last === undefined || memory[threadKey]?.atomId !== atom.id ? {} : { last }),
    };
    const putAway = open !== undefined ? "原题目已收起（看过讲解后不再计分）。" : "";
    const cardTitle = atom.title;
    const cardSubtitle = `陪学讲解 · ${atom.tags[0] ?? "基础"}`;
    const cardActions = voice
      ? [{ id: "again", label: "开始检验", primary: true }]
      : [
          { id: "again", label: "开始检验", primary: true },
          { id: "study_voice", label: "语音听讲" },
        ];
    const cardNote = `${putAway}继续发送问题即可深入追问；准备好检验时点击「开始检验」。`;

    // 通道支持流式卡片（飞书 CardKit 2.0）时开启打字机效果，失败或不支持自动回退普通卡片
    const stream =
      options.channel.startStream === undefined
        ? undefined
        : await options.channel.startStream(
            threadKey,
            { title: cardTitle, subtitle: cardSubtitle, tone: "neutral", body: "正在整理讲解思路…", atomId: atom.id },
            lastInboundId.get(threadKey),
          );

    let text: string;
    try {
      text = await deps.tutorOpening(
        atom,
        opening,
        stream === undefined
          ? undefined
          : (acc) => {
              void stream.update(acc);
            },
      );
    } catch (e) {
      const msg = `讲解暂时拿不到（${describeError(e)}）。稍后再说一次「讲解」。`;
      if (stream !== undefined) await stream.abort(msg);
      else await say(threadKey, msg);
      return;
    }
    tutoring.set(threadKey, {
      atom,
      startedAt: nowMs(),
      history: [
        { role: "user", content: question ?? "给我讲讲这块。" },
        { role: "assistant", content: text },
      ],
      summary: EMPTY_SUMMARY,
    });
    const finalCard: OutboundCard = {
      title: cardTitle,
      subtitle: cardSubtitle,
      tone: "neutral",
      body: text,
      atomId: atom.id,
      actions: cardActions,
      note: cardNote,
    };
    if (stream !== undefined) {
      await stream.finish(finalCard);
      log(`→ [${threadKey}] ${cardTitle}（流式卡片）`);
      if (voice) await speakText(threadKey, text);
    } else {
      await sayCard(threadKey, finalCard, voice);
    }
  }

  /** 陪学中的一轮答疑：使用卡片 2.0 渲染 Markdown（支持流式打字机），避免纯文本暴露源码。 */
  async function sendTutorTurn(threadKey: string, t: Tutoring, asked: string, voice: boolean): Promise<void> {
    const { recent, state } = await condenseHistory(options.llm, t.history, t.summary);
    t.summary = state;
    const masteryLine = buildMasteryLine((await workspace.mastery())[t.atom.id]);
    const cardTitle = t.atom.title;
    const cardSubtitle = "陪学答疑";
    const cardActions = voice
      ? [{ id: "again", label: "开始检验", primary: true }]
      : [
          { id: "again", label: "开始检验", primary: true },
          { id: "study_voice", label: "语音听讲" },
        ];
    const stream =
      options.channel.startStream === undefined
        ? undefined
        : await options.channel.startStream(
            threadKey,
            { title: cardTitle, subtitle: cardSubtitle, tone: "neutral", body: "正在组织回答…", atomId: t.atom.id },
            lastInboundId.get(threadKey),
          );
    let reply: string;
    try {
      reply = await deps.tutorFollowUp(
        t.atom,
        recent,
        asked,
        masteryLine,
        t.summary.summary,
        stream === undefined
          ? undefined
          : (acc) => {
              void stream.update(acc);
            },
      );
    } catch (e) {
      const msg = `导师这次没答上来（${describeError(e)}）。再发一次，或者换个问法。`;
      if (stream !== undefined) await stream.abort(msg);
      else await say(threadKey, msg);
      return;
    }
    const turns: LlmMessage[] = [...t.history, { role: "user", content: asked }, { role: "assistant", content: reply }];
    t.history = turns.length > 24 ? turns.slice(-24) : turns;
    const finalCard: OutboundCard = {
      title: cardTitle,
      subtitle: cardSubtitle,
      tone: "neutral",
      body: reply,
      atomId: t.atom.id,
      actions: cardActions,
      note: "可继续追问；准备好检验时点击「开始检验」。",
    };
    if (stream !== undefined) {
      await stream.finish(finalCard);
      log(`→ [${threadKey}] ${cardTitle}（答疑流式卡片）`);
      if (voice) await speakText(threadKey, reply);
    } else {
      await sayCard(threadKey, finalCard, voice);
    }
  }

  /** 普通问答回复：统一走卡片 2.0 的 markdown 组件，避免在飞书中暴露 Markdown 源码。 */
  async function sendChatReply(threadKey: string, text: string, viaVoice: boolean, voice: boolean, note?: string): Promise<void> {
    const reply = await chatWorker(threadKey, text, viaVoice);
    await sayCard(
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
  async function startMicro(threadKey: string): Promise<void> {
    const open = (await workspace.threadRoutes())[threadKey];
    if (open !== undefined) await abortIfPresent(open.taskId);
    // 先记下来：出了题，这段陪学就结束了
    const tutored = (await activeTutoring(threadKey))?.atom;
    tutoring.delete(threadKey);
    const mastery = await workspace.mastery();
    const states = deriveStates(options.graph, directOf(mastery));
    const plan = planFragment({ graph: options.graph, states, mastery, minutes: MICRO_MINUTES });
    // 刚陪学过的那块优先出——学完就想试试是自然的下一步。它得是能在碎片里答的题，也没被依赖锁住
    const atom =
      tutored !== undefined && answerableInFragment(tutored) && states.get(tutored.id) !== "locked" ? tutored : plan.items[0]?.atom;
    if (atom === undefined) {
      await say(threadKey, "眼下没有适合碎片时间做的检验。在电脑前用 learnloop plan 看今天的计划，或丢个链接给我拆成候选原子。");
      return;
    }
    await createMicroCheck({ threadKey, atom, proactive: false });
  }

  async function stopAsk(threadKey: string): Promise<void> {
    tutoring.delete(threadKey);
    const open = (await workspace.threadRoutes())[threadKey];
    if (open === undefined) {
      await say(threadKey, "现在没有在等的题。回「来一题」随时开始。");
      return;
    }
    await abortIfPresent(open.taskId);
    await clearRoute(threadKey, open.taskId);
    await say(threadKey, "好，这道题先放着。");
  }

  /** 路由并分派。返回「回答投给了哪道题」（没有则是 undefined）。 */
  async function process(threadKey: string, text: string, rerouted: boolean, viaVoice: boolean): Promise<TaskId | undefined> {
    const open = (await workspace.threadRoutes())[threadKey];
    const decision = await route(deps.assessor, { text, hasAudio: false, asked: open !== undefined });

    if (decision.action === "attach") {
      const taskId = open!.taskId as TaskId;
      // 没有内容可投：什么都不做，题目继续等着
      if (text === "") return taskId;
      const result = await harness.signal(taskId, StudentAnswer, "answer", { text }, ctx);
      if (result === "closed" || result === "not_found") {
        // 那道题已经结束（比如刚好超时）：只清掉仍指向它的绑定，当作新消息重新路由
        await harness.commit(async (tx) => {
          const routes = await tx.doc(ThreadRouteDoc);
          if (routes[threadKey]?.taskId === open!.taskId) delete routes[threadKey];
        }, ctx);
        if (!rerouted) return process(threadKey, text, true, viaVoice);
        return undefined;
      }
      if (result === "duplicate") await say(threadKey, "这道题已经收到回答了，正在判。");
      return taskId;
    }
    if (decision.action === "ignore") return undefined;

    const { intent } = decision;
    switch (intent.kind) {
      case "micro":
        await startMicro(threadKey);
        break;
      case "plan":
        await say(threadKey, composePlan(options.graph, await workspace.mastery()));
        break;
      case "status":
        await say(threadKey, composeStatus(options.graph, await workspace.mastery(), await workspace.unjudged()));
        break;
      case "stop":
        await stopAsk(threadKey);
        break;
      case "study": {
        const wantVoice = viaVoice || intent.voice === true;
        // 点名了知识点、并且真找得到的，才是 named；「讲讲这一块」「我想学得更深一点」都不算点名
        const named = intent.topic === undefined || THIS.has(intent.topic) ? undefined : findAtom(intent.topic);
        const active = await activeTutoring(threadKey);
        if (active !== undefined && (named === undefined || named.id === active.atom.id)) {
          // 陪学进行中、没换话题（或者点的还是这块）：这就是这段陪学里的追问，接着在这块知识的上下文里答
          await sendTutorTurn(threadKey, active, text, wantVoice);
          break;
        }
        // 没在陪学（或者点了别的知识点）：开一段新的陪学
        const atom = named ?? (await resolveStudyAtom(threadKey, intent.topic));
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
        await study(threadKey, atom, named === undefined ? text : undefined, wantVoice);
        break;
      }
      case "chat": {
        const active = await activeTutoring(threadKey);
        if (active === undefined) await sendChatReply(threadKey, text, viaVoice, viaVoice);
        else await sendTutorTurn(threadKey, active, text, viaVoice);
        break;
      }
      case "ingest":
        await say(threadKey, await deps.ingest(intent.url));
        break;
    }
    return undefined;
  }

  /** 卡片上的按钮：不花 token，直接分派。按钮的标识由 gradeCard / study 写在卡片上。 */
  async function runButton(threadKey: string, button: NonNullable<InboundMessage["button"]>): Promise<void> {
    switch (button.id) {
      case "study":
      case "study_voice": {
        // 卡片上带着知识点：点的就是哪张卡片，就讲哪一块
        const atomId = button.value?.atom;
        const atom = typeof atomId === "string" ? options.graph.atoms.get(atomId) : undefined;
        const target = atom ?? (await resolveStudyAtom(threadKey, undefined));
        if (target === undefined) await say(threadKey, "想学哪一块？回「讲解 <知识点名字>」；不知道名字就先回「来一题」。");
        else await study(threadKey, target, undefined, button.id === "study_voice");
        return;
      }
      case "again":
        await startMicro(threadKey);
        return;
      case "stop":
        await stopAsk(threadKey);
        return;
      default:
        log(`不认识的按钮：${button.id}`);
    }
  }

  /** 显式配置过的去向优先；否则学生第一次从「主场」会话发来消息时记住它。 */
  async function rememberHome(threadKey: string): Promise<void> {
    if (home0 !== "" || threadKey === "") return;
    if ((await workspace.rhythm()).homeThreadKey !== undefined) return;
    await workspace.setRhythm({ homeThreadKey: threadKey });
    log(`记住主动触达的去处：${threadKey}`);
  }

  /** 等当前在跑的任务跑完（睡下、等待、结束的都不算）。调度器永远活着，所以不能用 waitForIdle。 */
  async function idle(): Promise<void> {
    // 按真实时间设上限：任务的每次提交都要落盘，空转固定次数在真实时钟下不够用
    const deadline = Date.now() + IDLE_TIMEOUT_MS;
    for (;;) {
      const page = await harness.commit((tx) => tx.scanTasks({}, 100, undefined), ctx);
      const busy = page.items.filter((t) => {
        const s = t.state.status;
        return s === "running" || s === "pending" || s === "completing";
      });
      if (busy.length === 0) return;
      if (Date.now() > deadline) {
        throw new Error(`daemon 的任务一直没有安静下来：${busy.map((t) => `${t.kind}:${t.state.status}`).join(", ")}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async function inbound(msg: InboundMessage): Promise<void> {
    if (seen.includes(msg.id)) return;
    seen.push(msg.id);
    if (seen.length > SEEN_LIMIT) seen.splice(0, seen.length - SEEN_LIMIT);
    // 学生第一次从「主场」会话发来消息：记住它，主动触达以后发到这里
    if (msg.home === true) await rememberHome(msg.threadKey);

    // 点按钮和发消息走同一条路（去重、串行、收尾都一样），只是不用过 Router
    if (msg.button !== undefined) {
      voiceThreads.delete(msg.threadKey);
      try {
        await runButton(msg.threadKey, msg.button);
      } catch (e) {
        log(`处理按钮出错：${describeError(e)}`);
        await say(msg.threadKey, `点这个按钮时出了点问题：${(e as Error).message}`);
      }
      await finish();
      return;
    }

    if (msg.audio !== undefined) voiceThreads.add(msg.threadKey);
    else voiceThreads.delete(msg.threadKey);
    lastInboundId.set(msg.threadKey, msg.id);

    // 给用户消息贴「正在敲键盘」表情，回复送完后自动撤掉
    const stopTyping = options.channel.typing === undefined ? undefined : await options.channel.typing(msg.id).catch(() => undefined);

    let text = msg.text;
    let skip = false;
    if (msg.audio !== undefined) {
      const questionOpen = (await workspace.threadRoutes())[msg.threadKey] !== undefined;
      const still = questionOpen ? "这道题还开着，" : "";
      if (deps.transcriber === undefined) {
        await say(msg.threadKey, `还没配置语音识别（需要 DEEPSEEK_API_KEY），${still}请打字。`);
        skip = true;
      } else {
        try {
          text = (await deps.transcriber(msg.audio)).trim();
        } catch (e) {
          // 没转出文字就不投：空白回答会把题目了结。题目留着，让学生再说一次或打字。
          await say(msg.threadKey, `这段语音没听清（${(e as Error).message}）。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip && text === "") {
          await say(msg.threadKey, `这段语音里没有听出文字。${still}再发一次，或直接打字。`);
          skip = true;
        }
        if (!skip) await say(msg.threadKey, `🎙️ 听到：${text}`);
      }
    }

    // 转写出来的文字按普通文字消息路由：有题在等就是回答，否则可以是「停」「来一题」这样的命令，也可以是问答
    let answered: TaskId | undefined;
    try {
      if (!skip) answered = await process(msg.threadKey, text, false, msg.audio !== undefined);
    } catch (e) {
      log(`处理消息出错：${(e as Error).message}`);
      await say(msg.threadKey, `处理这条消息时出了点问题：${(e as Error).message}`);
    } finally {
      // 回答投出去了，那道题却在我读到之前就已经按「没人答」了结（时限边缘的几毫秒）：告诉学生
      if (answered !== undefined) {
        const settled = await harness.getTask<MicroResult>(answered as TaskId<MicroResult>, ctx);
        const state = settled?.state;
        if (state?.status === "terminal" && state.outcome.status === "completed" && state.outcome.result.verdict === "expired") {
          await say(msg.threadKey, "你来晚了一步：这道题刚好过期，回答没有被判定。回「来一题」再答一次。");
        }
      }
      await finish();
      await stopTyping?.();
    }
  }

  /** 一条消息处理完的收尾：等任务安静下来，再把回复送出去。不管上面顺不顺利都要走到这里。 */
  async function finish(): Promise<void> {
    try {
      await idle();
    } catch (e) {
      log(`${(e as Error).message}`);
    }
    await flush().catch((e: unknown) => log(`发件箱投递出错：${(e as Error).message}`));
  }

  // 入站串行处理：两条消息几乎同时到（聊天通道里很常见）时，后一条等前一条处理完再走，
  // 免得两个回答抢同一道题，或者两条回复挤在一起送丢一条。
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (msg: InboundMessage): Promise<void> => {
    const run = chain
      .then(() => inbound(msg))
      .catch((e: unknown) => {
        // 走到这里的只会是会话坏了之类的致命错误（处理消息时的普通错误在 inbound 里已经回给学生了）。
        // 记下来，不让它变成没人处理的 rejection；进程退不退由 onSessionFailed 的接线决定。
        log(`处理消息时出错：${describeError(e)}`);
      });
    chain = run;
    return run;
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
  await flush(); // 上次没送出去的，这次补送
  // 显式配置的会话总是优先于自动记住的
  if (home0 !== "") await workspace.setRhythm({ homeThreadKey: home0 });

  // 推模式通道（飞书）：每收到一条消息就走同一条入站路径
  options.channel.onMessage?.((msg) => enqueue(msg));

  return {
    workspace,
    inbound: enqueue,
    flush,
    idle,
    close: async () => {
      cancelRetry?.();
      setHost(undefined);
      await harness.close(ctx);
    },
  };
}
