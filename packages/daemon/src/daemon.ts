/** 把 Router、Worker、durable task 和通道接起来：一个常驻进程。
 *
 * 单库：Harness（pi-durable 的会话 + 任务调度）同时就是 Workspace 的 Session——证据、节奏、
 * 话题路由都在同一个 SQLite 文件里。
 *
 * 消息怎么走：
 *   通道 → 去重 →（语音先转写）→ Router（先 Gate，判不了才 Assessor）→ Worker
 *   Worker 不直接回话，只写发件箱；daemon 把发件箱投递回通道。
 * 主动找人（到期复习）只由 Scheduler 发起，默认 observe：只记影子决策，不真推。 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { Storage, TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { deriveStates, type Atom, type Graph } from "@learnloop/core";
import { OutboxDoc, ThreadRouteDoc, Workspace, type MasteryValue, type UnjudgedValue } from "@learnloop/durable";
import {
  answerableInFragment,
  chat,
  deepseekAsr,
  fetchPageText,
  judge,
  planDay,
  planFragment,
  scheduleOf,
  webChat,
  type CheckContext,
  type LlmConfig,
  type LlmMessage,
  type Transcriber,
  type VoiceConfig,
} from "@learnloop/agent";
import { llmAssessor } from "./assessor.ts";
import type { Channel, InboundMessage } from "./channel.ts";
import { ingestReply, ingestUrl } from "./ingest.ts";
import { route, type Assessor } from "./router.ts";
import {
  LoopTasks,
  MICRO_CHECK,
  SCHEDULER,
  Scheduler,
  StudentAnswer,
  MicroCheck,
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

export type DaemonDeps = {
  readonly judge: NonNullable<CheckContext["judge"]>;
  readonly chat: (messages: readonly LlmMessage[]) => Promise<string>;
  readonly assessor: Assessor;
  /** 一条链接 → 给学生的汇报 */
  readonly ingest: (url: string) => Promise<string>;
  readonly transcriber?: Transcriber;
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
  /** 一道题等回答的时限，默认 30 分钟 */
  readonly ttlMs?: number;
  /** 主动触达发到哪个话题。不传表示还不知道：学生第一次从通道发来「主场」会话的消息后记住 */
  readonly defaultThreadKey?: string;
  readonly onLog?: (line: string) => void;
};

export type Daemon = {
  readonly workspace: Workspace;
  /** 一条外部消息进来 */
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
    ...(voice === undefined ? {} : { transcriber: deepseekAsr(voice) }),
  };
  return { ...defaults, ...options.overrides };
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const ctx = BACKGROUND_CONTEXT;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  /** 主动触达的去向：显式配置的会话；空串表示还不知道，等学生第一次发来消息时记住 */
  const home0 = options.defaultThreadKey ?? "";
  const log = options.onLog ?? (() => {});

  if (options.storage === undefined) await mkdir(dirname(options.db), { recursive: true });
  const storage = options.storage ?? (await openNodeSqliteStorage(options.db));
  const registry = createRegistry();
  registry.install(LoopTasks);
  const harness = await Harness.open(
    storage,
    {
      models: createModels(),
      registry,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    },
    ctx,
  );
  const workspace = await Workspace.open(harness, ctx);
  const deps = makeDeps(options);
  const rootId = workspace.rootConversationId;

  // ---- 发件箱：同一时刻只投一轮，避免任务阶段与入站处理同时送同一条 ----
  let flushing: Promise<void> | undefined;
  const flush = (): Promise<void> => {
    if (flushing !== undefined) return flushing;
    flushing = (async () => {
      const outbox: { items: readonly { id: string; threadKey: string; text: string }[] } =
        (await harness.snapshot(OutboxDoc, ctx)) ?? { items: [] };
      const delivered: string[] = [];
      for (const item of outbox.items) {
        try {
          await options.channel.send(item.threadKey, { text: item.text });
        } catch (e) {
          // 送不出去的留在发件箱里下次再送，也不挡住后面的消息：通道的故障不该拖垮任务
          log(`有一条消息送不出去，稍后重试（${(e as Error).message}）：${item.text.split("\n")[0] ?? ""}`);
          continue;
        }
        delivered.push(item.id);
        log(`→ [${item.threadKey}] ${item.text.split("\n")[0] ?? ""}`);
      }
      if (delivered.length > 0) {
        await harness.commit(async (tx) => {
          const doc = await tx.doc(OutboxDoc);
          doc.items = doc.items.filter((i) => !delivered.includes(i.id));
        }, ctx);
      }
    })().finally(() => {
      flushing = undefined;
    });
    return flushing;
  };

  const say = async (threadKey: string, text: string): Promise<void> => {
    await harness.commit(async (tx) => {
      (await tx.doc(OutboxDoc)).items.push({
        id: `say:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        threadKey,
        text,
        createdAt: new Date().toISOString(),
      });
    }, ctx);
  };

  setHost({
    rootId,
    graph: options.graph,
    workspace,
    judge: deps.judge,
    ttlMs,
    nextDue: (mastery, now) => nextDue(mastery, options.graph, now),
    flush,
    log,
  });

  const createMicroCheck = (input: { threadKey: string; atom: Atom; proactive: boolean }): Promise<unknown> =>
    harness.commit(
      (tx) =>
        tx.createTask(
          MicroCheck,
          { ...input, ttlMs },
          { ownership: { kind: "conversation" }, conversationId: rootId },
        ),
      ctx,
    );

  // ---- 入站 ----
  const seen: string[] = [];
  const chatHistory = new Map<string, LlmMessage[]>();
  const CHAT_SYSTEM =
    "你是 LearnLoop 的学习助手，在聊天通道里陪学生。用中文回答，简洁直接；不确定就说不确定。" +
    "学生想做题、看计划、丢链接时，提醒可以用命令：「来一题」「计划」「状态」，或直接发链接。";

  async function chatWorker(threadKey: string, text: string): Promise<string> {
    const history = chatHistory.get(threadKey) ?? [];
    const messages: LlmMessage[] = [
      { role: "system", content: CHAT_SYSTEM },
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

  /** 学生自己要一道题：按 5 分钟的碎片挑。同一话题上还有题在等就先撤掉它。 */
  async function startMicro(threadKey: string): Promise<void> {
    const open = (await workspace.threadRoutes())[threadKey];
    if (open !== undefined) await harness.abortTask(open.taskId as TaskId, ctx);
    const mastery = await workspace.mastery();
    const states = deriveStates(options.graph, directOf(mastery));
    const plan = planFragment({ graph: options.graph, states, mastery, minutes: MICRO_MINUTES });
    const first = plan.items[0];
    if (first === undefined) {
      await say(threadKey, "眼下没有适合碎片时间做的检验。在电脑前用 learnloop plan 看今天的计划，或丢个链接给我拆成候选原子。");
      return;
    }
    await createMicroCheck({ threadKey, atom: first.atom, proactive: false });
  }

  async function stopAsk(threadKey: string): Promise<void> {
    const open = (await workspace.threadRoutes())[threadKey];
    if (open === undefined) {
      await say(threadKey, "现在没有在等的题。回「来一题」随时开始。");
      return;
    }
    await harness.abortTask(open.taskId as TaskId, ctx);
    await say(threadKey, "好，这道题先放着。");
  }

  async function process(threadKey: string, text: string, hasAudio: boolean, rerouted: boolean): Promise<void> {
    const open = (await workspace.threadRoutes())[threadKey];
    const decision = await route(deps.assessor, { text, hasAudio, asked: open !== undefined });

    if (decision.action === "attach") {
      const result = await harness.signal(open!.taskId as TaskId, StudentAnswer, "answer", { text }, ctx);
      if (result === "closed" || result === "not_found") {
        // 那道题已经结束（比如刚好超时）：清掉过期的绑定，当作新消息重新路由
        await harness.commit(async (tx) => {
          delete (await tx.doc(ThreadRouteDoc))[threadKey];
        }, ctx);
        if (!rerouted) await process(threadKey, text, hasAudio, true);
        return;
      }
      if (result === "duplicate") await say(threadKey, "这道题已经收到回答了，正在判。");
      return;
    }
    if (decision.action === "ignore") return;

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
      case "chat":
        await say(threadKey, await chatWorker(threadKey, text));
        break;
      case "ingest":
        await say(threadKey, await deps.ingest(intent.url));
        break;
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

    let text = msg.text;
    if (msg.audio !== undefined) {
      if (deps.transcriber === undefined) {
        await say(msg.threadKey, "还没配置语音识别（需要 DEEPSEEK_API_KEY），先打字回答吧。");
      } else {
        try {
          text = (await deps.transcriber(msg.audio)).trim();
          await say(msg.threadKey, `🎙️ 听到：${text}`);
        } catch (e) {
          await say(msg.threadKey, `这段语音没听清（${(e as Error).message}），再发一次或直接打字。`);
          text = "";
        }
      }
    }

    try {
      await process(msg.threadKey, text, msg.audio !== undefined, false);
    } catch (e) {
      log(`处理消息出错：${(e as Error).message}`);
      await say(msg.threadKey, `处理这条消息时出了点问题：${(e as Error).message}`);
    }
    await idle();
    await flush();
  }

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
  options.channel.onMessage?.(async (msg) => {
    try {
      await inbound(msg);
    } catch (e) {
      log(`处理消息出错：${(e as Error).message}`);
    }
  });

  return {
    workspace,
    inbound,
    flush,
    idle,
    close: async () => {
      setHost(undefined);
      await harness.close(ctx);
    },
  };
}
