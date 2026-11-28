/** 陪学运行时（「学」的意图）：知识点解析、开场讲解与多轮追问答疑。
 *
 * 学生想弄懂一块知识时进来：导师先把这块讲清楚（他刚答过题就结合着讲），之后他在这个话题上接着问，
 * 都在这块知识的上下文里答。来一题、停、或者改学别的知识点，这段陪学就结束了。 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Atom, Graph } from "@learnloop/core";
import {
  TUTOR_HISTORY_LIMIT,
  type OutboundCard,
  type TutorSessionState,
  type TutorTurn,
  type Workspace,
} from "@learnloop/durable";
import {
  buildMasteryLine,
  condenseHistory,
  EMPTY_SUMMARY,
  settledChapterPath,
  type LlmConfig,
  type LlmMessage,
  type SummaryState,
  type TutorOpening,
} from "@learnloop/agent";
import type { Channel } from "./channel.ts";
import { describeError } from "./errors.ts";

/** 「讲讲这一块」里的指代词：说的是这个话题上最近问的那道题。 */
export const THIS_TOPIC = new Set([
  "这一块",
  "这块",
  "这个",
  "这道题",
  "这题",
  "刚才那道题",
  "刚才那个",
  "上面那个",
  "它",
  "刚才的",
  "这个知识点",
  "这块知识",
]);

/** 多久之内答过的题还算「刚才」：陪学开场会提到他当时怎么答的。 */
const RECENT_ANSWER_MS = 2 * 3_600_000;
/** 持久化在 TutorDoc 中的进行中陪学会话有效期（默认 24 小时）。 */
export const TUTOR_SESSION_TTL_MS = 24 * 3_600_000;

const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, "");

/** 按话题在原子库里找：id、标题，或者去掉符号后互相包含（「tool call」也认得「函数调用（tool_calls 协议）」）。 */
export function findAtom(graph: Graph, topic: string): Atom | undefined {
  const key = normalize(topic);
  if (key === "") return undefined;
  const atoms = [...graph.atoms.values()];
  return (
    atoms.find((a) => a.id === topic || a.id === `ka/${topic}`) ??
    atoms.find((a) => normalize(a.title).includes(key)) ??
    atoms.find((a) => {
      const title = normalize(a.title);
      return title.length >= 2 && key.includes(title);
    })
  );
}

/** 已沉淀的教材章节（done 的原子才有）：讲解以它为准，剥掉本地材料路径与自动生成尾注。 */
async function settledChapter(atom: Atom, atomsDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(settledChapterPath(atom, join(atomsDir, "..", "content")), "utf8");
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

export type Tutoring = { atom: Atom; startedAt: number; history: LlmMessage[]; summary: SummaryState };

export type TutoringDeps = {
  readonly graph: Graph;
  readonly atomsDir: string;
  readonly workspace: Workspace;
  readonly channel: Channel;
  readonly llm: LlmConfig;
  readonly tutorOpening: (atom: Atom, opening: TutorOpening, onDelta?: (accumulated: string) => void) => Promise<string>;
  readonly tutorFollowUp: (
    atom: Atom,
    history: readonly LlmMessage[],
    asked: string,
    masteryLine: string,
    summary?: string,
    onDelta?: (accumulated: string) => void,
  ) => Promise<string>;
  readonly nowMs: () => number;
  /** 进行中陪学会话的 TTL（毫秒），默认 24 小时 */
  readonly sessionTtlMs?: number;
  readonly lastInboundId: ReadonlyMap<string, string>;
  /** 话题上若有未了结的题，收掉它并返回 true */
  readonly closeOpenAsk: (threadKey: string) => Promise<boolean>;
  readonly say: (threadKey: string, text: string, voice?: boolean) => Promise<unknown>;
  readonly sayCard: (threadKey: string, card: OutboundCard, voice?: boolean) => Promise<unknown>;
  readonly speakText: (threadKey: string, rawText: string) => Promise<void>;
  readonly log: (line: string) => void;
};

export type TutoringRuntime = {
  active(threadKey: string): Promise<Tutoring | undefined>;
  clear(threadKey: string): Promise<void>;
  resolveAtom(threadKey: string, topic: string | undefined): Promise<Atom | undefined>;
  study(threadKey: string, atom: Atom, question?: string, voice?: boolean): Promise<void>;
  followUp(threadKey: string, t: Tutoring, asked: string, voice: boolean): Promise<void>;
};

function toSessionState(t: Tutoring): TutorSessionState {
  const history: TutorTurn[] = t.history
    .filter((m): m is TutorTurn => m.role === "user" || m.role === "assistant")
    .slice(-TUTOR_HISTORY_LIMIT)
    .map((m) => ({ role: m.role, content: m.content }));
  return {
    atomId: t.atom.id,
    startedAt: t.startedAt,
    history,
    ...(t.summary.summary === undefined ? {} : { summary: t.summary.summary }),
    summarizedCount: t.summary.summarizedCount,
  };
}

export function createTutoring(deps: TutoringDeps): TutoringRuntime {
  const {
    graph,
    atomsDir,
    workspace,
    channel,
    llm,
    tutorOpening,
    tutorFollowUp,
    nowMs,
    lastInboundId,
    closeOpenAsk,
    say,
    sayCard,
    speakText,
    log,
  } = deps;
  const sessionTtlMs = deps.sessionTtlMs ?? TUTOR_SESSION_TTL_MS;

  const sessions = new Map<string, Tutoring>();

  async function clear(threadKey: string): Promise<void> {
    sessions.delete(threadKey);
    await workspace.setTutorSession(threadKey, undefined);
  }

  /** 这个话题上还在进行的陪学。内存未命中时从 TutorDoc 懒恢复；超时或之后又出过题则自动作废。 */
  async function active(threadKey: string): Promise<Tutoring | undefined> {
    const memory = (await workspace.tutorMemory())[threadKey];
    const askedAt = memory?.askedAt;
    const askedMs = askedAt !== undefined && askedAt !== "" ? Date.parse(askedAt) : Number.NaN;
    const now = nowMs();

    const cached = sessions.get(threadKey);
    if (cached !== undefined) {
      if ((Number.isFinite(askedMs) && askedMs > cached.startedAt) || now - cached.startedAt > sessionTtlMs) {
        sessions.delete(threadKey);
        if (memory?.active !== undefined) await workspace.setTutorSession(threadKey, undefined);
        return undefined;
      }
      return cached;
    }

    const persisted = memory?.active;
    if (persisted === undefined) return undefined;
    if ((Number.isFinite(askedMs) && askedMs > persisted.startedAt) || now - persisted.startedAt > sessionTtlMs) {
      await workspace.setTutorSession(threadKey, undefined);
      return undefined;
    }
    const atom = graph.atoms.get(persisted.atomId);
    if (atom === undefined) {
      await workspace.setTutorSession(threadKey, undefined);
      return undefined;
    }
    const restored: Tutoring = {
      atom,
      startedAt: persisted.startedAt,
      history: persisted.history.slice(-TUTOR_HISTORY_LIMIT).map((turn) => ({
        role: turn.role,
        content: turn.content,
      })),
      summary: {
        summary: persisted.summary,
        summarizedCount: persisted.summarizedCount,
      },
    };
    sessions.set(threadKey, restored);
    return restored;
  }

  /** 最近的作答还站得住吗：陪学的上下文里要带「他刚才是怎么答的」。 */
  function recentAnswer(
    threadKey: string,
    memory: Awaited<ReturnType<Workspace["tutorMemory"]>>,
  ): TutorOpening["last"] {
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
  async function resolveAtom(threadKey: string, topic: string | undefined): Promise<Atom | undefined> {
    const asked = (await workspace.tutorMemory())[threadKey];
    // askedAt === "" 表示仅由直接讲解写入了 TutorDoc，之前并没有出过题
    const last = asked === undefined || asked.askedAt === "" ? undefined : graph.atoms.get(asked.atomId);
    if (topic === undefined || THIS_TOPIC.has(topic)) return last;
    return findAtom(graph, topic) ?? last;
  }

  /** 陪学开场：把这个知识点讲清楚。这个话题上还有题在等的话先收掉——看过讲解再答就不算数了。 */
  async function study(threadKey: string, atom: Atom, question?: string, voice = false): Promise<void> {
    const closedAsk = await closeOpenAsk(threadKey);
    const memory = await workspace.tutorMemory();
    const last = recentAnswer(threadKey, memory);
    const material = await settledChapter(atom, atomsDir);
    const opening: TutorOpening = {
      masteryLine: buildMasteryLine((await workspace.mastery())[atom.id]),
      ...(question === undefined ? {} : { question }),
      ...(material === undefined ? {} : { material }),
      // 上下文里的作答必须是在讲同一个知识点时留下的
      ...(last === undefined || memory[threadKey]?.atomId !== atom.id ? {} : { last }),
    };
    const putAway = closedAsk ? "原题目已收起（看过讲解后不再计分）。" : "";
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
      channel.startStream === undefined
        ? undefined
        : await channel.startStream(
            threadKey,
            { title: cardTitle, subtitle: cardSubtitle, tone: "neutral", body: "正在整理讲解思路…", atomId: atom.id },
            lastInboundId.get(threadKey),
          );

    let text: string;
    try {
      text = await tutorOpening(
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
    const now = nowMs();
    const session: Tutoring = {
      atom,
      startedAt: now,
      history: [
        { role: "user", content: question ?? "给我讲讲这块。" },
        { role: "assistant", content: text },
      ],
      summary: EMPTY_SUMMARY,
    };
    sessions.set(threadKey, session);
    await workspace.setTutorSession(threadKey, toSessionState(session));
    const trimmedQuestion = question?.trim();
    await workspace.recordInterestSignal({
      at: new Date(now).toISOString(),
      source: "tutor",
      summary:
        trimmedQuestion !== undefined && trimmedQuestion !== ""
          ? `${atom.title}：${trimmedQuestion.slice(0, 120)}`
          : `请求讲解：${atom.title}`,
      relatedAtomId: atom.id,
      tags: atom.tags,
      weightDelta: 1,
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
  async function followUp(threadKey: string, t: Tutoring, asked: string, voice: boolean): Promise<void> {
    const { recent, state } = await condenseHistory(llm, t.history, t.summary);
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
      channel.startStream === undefined
        ? undefined
        : await channel.startStream(
            threadKey,
            { title: cardTitle, subtitle: cardSubtitle, tone: "neutral", body: "正在组织回答…", atomId: t.atom.id },
            lastInboundId.get(threadKey),
          );
    let reply: string;
    try {
      reply = await tutorFollowUp(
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
    if (turns.length > TUTOR_HISTORY_LIMIT) {
      const dropped = turns.length - TUTOR_HISTORY_LIMIT;
      t.history = turns.slice(-TUTOR_HISTORY_LIMIT);
      t.summary = {
        summary: t.summary.summary,
        summarizedCount: Math.max(0, t.summary.summarizedCount - dropped),
      };
    } else {
      t.history = turns;
    }
    await workspace.setTutorSession(threadKey, toSessionState(t));
    const trimmedAsked = asked.trim();
    await workspace.recordInterestSignal({
      at: new Date(nowMs()).toISOString(),
      source: "tutor",
      summary: trimmedAsked === "" ? `追问：${t.atom.title}` : `${t.atom.title}：${trimmedAsked.slice(0, 120)}`,
      relatedAtomId: t.atom.id,
      tags: t.atom.tags,
      weightDelta: 1,
    });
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

  return {
    active,
    clear,
    resolveAtom,
    study,
    followUp,
  };
}
