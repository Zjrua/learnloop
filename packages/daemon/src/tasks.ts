/** durable task：碎片检验（问一道题、等回答、判分）与调度器（到期即达）。
 *
 * 任务定义是模块级的（defineTask），拿不到 daemon 的运行时对象；daemon 启动时把当次的依赖
 * 登记进来（setHost），任务阶段里经 requireHost() 取。一个进程只跑一个 daemon。
 *
 * 为什么用 durable task 而不是 setTimeout：睡眠本身存进库，进程可以退出；到点、或收到回答的
 * 信号，从检查点续跑。判分之后的证据与任务的终态在同一个 commit 里落库，重启不会重复记证据。 */

import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineSignal, defineTask } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { localDate, type Atom, type Graph, type Verdict } from "@learnloop/core";
import { runCheck, type CheckContext, type CheckOutcome } from "@learnloop/agent";
import {
  OutboxDoc,
  RhythmDoc,
  RHYTHM_LOG_LIMIT,
  ThreadRouteDoc,
  Workspace,
  cardAsText,
  commitAsked,
  commitEvidence,
  commitInterestSignal,
  commitOutbox,
  commitSettled,
  commitUnjudged,
  type InterestValue,
  type MasteryValue,
  type OutboundCard,
  type PushRecord,
} from "@learnloop/durable";
import { SETTLE_GRACE_MS, canPush } from "./rhythm.ts";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";

/** 学生对一道题的回答（语音由 daemon 转写成文字后再投递）。 */
export const StudentAnswer = defineSignal({
  name: "learnloop.student-answer",
  version: 1,
  schema: obj({ text: str() }),
});

export type DueCandidate = { readonly at: number; readonly atomId: string; readonly reason: string };

/** daemon 启动时登记进来的运行时依赖。 */
export type Host = {
  readonly rootId: ConversationId;
  readonly graph: Graph;
  readonly workspace: Workspace;
  readonly judge: NonNullable<CheckContext["judge"]>;
  /** 一道题等回答的时限（毫秒） */
  readonly ttlMs: number;
  /** 下一个到期的碎片检验（at 已过去 = 已逾期）；没有则 undefined */
  nextDue(mastery: MasteryValue, now: Date, interest?: InterestValue): DueCandidate | undefined;
  /** 发件箱里可能有了新东西，送出去 */
  flush(): Promise<void>;
  /** 阶段日志（daemon 打到 stderr） */
  log(line: string): void;
  /** 一次通过让原子变成 done 之后的事（沉淀教材）。判定与证据此时已经落库，这里失败不影响它们 */
  settle?(atom: Atom): Promise<void>;
  /** 这个话题最近一条回答是不是语音（或要求语音回复）：是的话判分卡片顺带发语音点评 */
  wantsVoice?(threadKey: string): boolean;
};

let host: Host | undefined;

export const setHost = (next: Host | undefined): void => {
  host = next;
};

const requireHost = (): Host => {
  if (host === undefined) throw new Error("daemon 没有启动：任务拿不到运行时依赖");
  return host;
};

export const MICRO_CHECK = "learnloop.micro-check";
export const SCHEDULER = "learnloop.scheduler";

export type MicroCheckInput = {
  readonly threadKey: string;
  /** 出题时的原子定义。判分用它，不依赖之后原子库怎么改 */
  readonly atom: Atom;
  /** 主动触达（到期复习推送）还是学生自己要的题；只有主动触达受节奏门禁约束 */
  readonly proactive: boolean;
  /** 等回答的时限（毫秒） */
  readonly ttlMs: number;
};

type MicroState = { phase: "ask" } | { phase: "grade" };
/** expired = 超时没人答；题目根本没送到时也是它（主动触达的记录里会记成 undelivered） */
export type MicroResult = { readonly verdict: Verdict | "expired" };

/** 把记录裁到上限（最新在末尾）。 */
function trim<T>(log: T[]): T[] {
  return log.length > RHYTHM_LOG_LIMIT ? log.slice(log.length - RHYTHM_LOG_LIMIT) : log;
}

/** 出题卡片：纯文字标题与固定纵向按钮，避免移动端截断。 */
export function questionCard(atom: Atom): OutboundCard {
  const line = atom.tags[0] ?? "基础";
  return {
    title: atom.title,
    subtitle: `检验 · ${line} · ${atom.check.type} · 约 ${atom.estimateMin} 分钟`,
    tone: "ask",
    body: atom.check.prompt,
    atomId: atom.id,
    actions: [
      { id: "study", label: "看讲解" },
      { id: "study_voice", label: "语音讲解" },
      { id: "stop", label: "暂不作答" },
    ],
    note: "直接回复文字或语音作答；需要帮助可点击上方按钮。",
  };
}

export function microQuestion(atom: Atom): string {
  return cardAsText(questionCard(atom));
}

/** 判分结果的卡片。固定按钮文案，去冗余表情。 */
export function gradeCard(outcome: CheckOutcome, atomId: string, atomTitle?: string): OutboundCard {
  if (outcome.verdict === "unavailable") {
    return {
      title: "判分故障（未记录证据）",
      ...(atomTitle === undefined ? {} : { subtitle: atomTitle }),
      tone: "warn",
      body: `${outcome.detail}\n\n稍后重新作答即可，本次不记录证据。`,
      atomId,
      actions: [{ id: "again", label: "重新检验", primary: true }],
    };
  }
  const body = outcome.detail === "" ? "（本次无额外反馈）" : outcome.detail;
  return outcome.verdict === "pass"
    ? {
        title: "回答正确",
        ...(atomTitle === undefined ? {} : { subtitle: `${atomTitle} · 已记入掌握证据` }),
        tone: "pass",
        body,
        atomId,
        actions: [
          { id: "again", label: "下一题", primary: true },
          { id: "study", label: "查看讲解" },
        ],
      }
    : {
        title: "回答尚有欠缺，看看差在哪",
        ...(atomTitle === undefined ? {} : { subtitle: `${atomTitle} · 建议先看讲解再复测` }),
        tone: "fail",
        body,
        atomId,
        actions: [
          { id: "study", label: "看讲解", primary: true },
          { id: "study_voice", label: "语音讲解" },
          { id: "again", label: "重新作答" },
        ],
      };
}

/** 文字形态（终端通道、日志）。 */
export const gradeReply = (outcome: CheckOutcome, atomId: string): string => cardAsText(gradeCard(outcome, atomId));

/** 这道题了结了：解掉话题绑定（只在绑定还指向这道题时）；撤回还没送出去的题目；给主动触达的记录补上结果。
 *  题目根本没送到学生手里时记成 undelivered——那不是「没理会」，不该触发退避。 */
async function settleAsk(
  tx: Tx,
  threadKey: string,
  taskId: number,
  pushOutcome: PushRecord["outcome"] | undefined,
): Promise<void> {
  const routes = await tx.doc(ThreadRouteDoc);
  if (routes[threadKey]?.taskId === taskId) delete routes[threadKey];

  const outbox = await tx.doc(OutboxDoc);
  const undelivered = outbox.items.some((item) => item.id === `ask:${taskId}`);
  outbox.items = outbox.items.filter((item) => item.id !== `ask:${taskId}`);

  if (pushOutcome === undefined) return;
  const rhythm = await tx.doc(RhythmDoc);
  // 按任务找记录：别的任务的记录（哪怕还没了结）不能被这道题改掉
  for (let i = rhythm.pushes.length - 1; i >= 0; i--) {
    const push = rhythm.pushes[i];
    if (push !== undefined && push.outcome === undefined && push.taskId === taskId) {
      push.outcome = undelivered ? "undelivered" : pushOutcome;
      break;
    }
  }
}

const askId = (taskId: number): string => `ask:${taskId}`;
const expired: MicroResult = { verdict: "expired" };

export const MicroCheck = defineTask<MicroCheckInput, MicroState, MicroResult>({
  name: MICRO_CHECK,
  version: 1,
  initial: () => ({ phase: "ask" }),
  phases: {
    // 出题 → 等回答。消息、话题绑定、睡眠三者在同一个 commit 里落库。
    ask: async (task, runtime, context) => {
      const host = requireHost();
      const { threadKey, atom, proactive, ttlMs } = task.input;
      const now = runtime.now();

      // 这个话题上已经有一道题在等回答（多半是学生自己要的）：主动推送不能抢它的位置，
      // 否则学生随后的回答会被判到别的题上。调度器那头也查过，这里再拦一道。
      if (proactive) {
        const open = (await host.workspace.threadRoutes())[threadKey];
        if (open !== undefined && open.taskId !== task.id && Date.parse(open.askedAt) + ttlMs > now) {
          host.log(`${threadKey} 上还有一道题在等回答，这次推送作废`);
          await runtime.commit(
            async (tx) => {
              await settleAsk(tx, threadKey, task.id, "undelivered");
              return { status: "terminal", outcome: { status: "completed", result: expired } };
            },
            context,
          );
          return;
        }
      }

      await runtime.commit(
        async (tx) => {
          const card = questionCard(atom);
          await commitOutbox(tx, {
            id: askId(task.id),
            threadKey,
            text: cardAsText(card),
            card,
            createdAt: new Date(now).toISOString(),
            kind: "ask",
            taskId: task.id,
            proactive,
            expiresAt: now + ttlMs,
          });
          (await tx.doc(ThreadRouteDoc))[threadKey] = {
            taskId: task.id,
            atomId: atom.id,
            askedAt: new Date(now).toISOString(),
          };
          // 陪学要知道这个话题在问哪道题：学生答完说「讲讲这一块」，说的就是它
          await commitAsked(tx, threadKey, atom.id, new Date(now).toISOString());
          return {
            status: "sleeping",
            signals: [StudentAnswer.key("answer")],
            until: now + ttlMs,
            checkpoint: { phase: "grade" },
          };
        },
        context,
      );
      await host.flush();
    },
    grade: async (task, runtime, context) => {
      const host = requireHost();
      const { threadKey, atom, proactive } = task.input;
      const signal = await runtime.readSignal(StudentAnswer, "answer", context);
      // undefined = 没有回答信号（超时）；"" = 有信号但没有文字
      const answer = signal !== undefined && "value" in signal ? signal.value.text.trim() : undefined;
      const now = runtime.now();
      const at = localDate(new Date(now));
      const createdAt = new Date(now).toISOString();
      const timeout = expired;

      if (answer === undefined) {
        // 超时没人答（题目如果根本没送到，settleAsk 会把这次触达记成没送到）：不纠缠，记一笔就走
        await runtime.commit(
          async (tx) => {
            await settleAsk(tx, threadKey, task.id, proactive ? "ignored" : undefined);
            return { status: "terminal", outcome: { status: "completed", result: timeout } };
          },
          context,
        );
        return;
      }
      if (answer === "") {
        // 收到了回答信号却没有文字：没有产生判定。按判分故障记，这道题了结，并告诉学生怎么办。
        await runtime.commit(
          async (tx) => {
            await settleAsk(tx, threadKey, task.id, proactive ? "ignored" : undefined);
            await commitUnjudged(tx, atom.id, atom.check.type, "nothing_to_answer", "回答里没有文字（语音可能没转出来）", at);
            await commitOutbox(tx, {
              id: `grade:${task.id}`,
              threadKey,
              text: "这段回答里没有听到文字，这次没有判分（也没记证据）。题目已经结束了：回「来一题」重新开始，或直接打字回答。",
              createdAt,
            });
            return { status: "terminal", outcome: { status: "completed", result: { verdict: "unavailable" as const } } };
          },
          context,
        );
        await host.flush();
        return;
      }

      const outcome = await runCheck(atom, {
        cwd: process.cwd(),
        judge: host.judge,
        answer,
      });
      await runtime.commit(
        async (tx) => {
            await settleAsk(tx, threadKey, task.id, proactive ? "answered" : undefined);
          // 留给学生之后说「讲讲这一块」：他刚才是怎么答的、判分说了什么
          await commitSettled(tx, threadKey, { answer, verdict: outcome.verdict, feedback: outcome.detail }, createdAt);
          if (outcome.verdict === "unavailable") {
            await commitUnjudged(tx, atom.id, atom.check.type, outcome.reason, outcome.detail, at);
          } else {
            await commitEvidence(
              tx,
              host.rootId,
              atom.id,
              atom.check.type,
              outcome.verdict === "pass",
              outcome.detail.slice(0, 200),
              at,
            );
            if (outcome.verdict === "fail") {
              const detail = outcome.detail.trim().slice(0, 120);
              await commitInterestSignal(tx, {
                at: createdAt,
                source: "check-fail",
                summary: detail === "" ? `${atom.title}：检验未通过` : `${atom.title}：${detail}`,
                relatedAtomId: atom.id,
                tags: atom.tags,
                weightDelta: 2,
              });
            }
          }
          const card = gradeCard(outcome, atom.id, atom.title);
          const voice = host.wantsVoice?.(threadKey) === true;
          await commitOutbox(tx, {
            id: `grade:${task.id}`,
            threadKey,
            text: cardAsText(card),
            card,
            ...(voice ? { voice: true } : {}),
            createdAt,
          });
          return { status: "terminal", outcome: { status: "completed", result: { verdict: outcome.verdict } } };
        },
        context,
      );
      await host.flush();

      // 这次通过让原子变成 done：和 CLI 的检验一样沉淀教材。判定与证据已经落库，这一步失败不影响它们。
      if (outcome.verdict === "pass" && host.settle !== undefined) {
        const record = (await host.workspace.mastery())[atom.id];
        if (record?.state === "done") await host.settle(atom).catch(() => {});
      }
    },
  },
  abort: async (task, runtime, context) => {
    await runtime.commit(
      async (tx) => {
        await settleAsk(
          tx,
          task.input.threadKey,
          task.id,
          task.input.proactive ? "stopped" : undefined,
        );
        return { status: "terminal", outcome: { status: "aborted" } };
      },
      context,
    );
  },
});

/** threadKey 为空串表示建调度器时还不知道发到哪，推送时看库里记住的（RhythmDoc.homeThreadKey）。 */
export type SchedulerInput = { readonly threadKey: string; readonly ttlMs: number };
type SchedulerState = { phase: "plan" } | { phase: "nudge"; atomId: string; reason: string };

/** 影子触达过了一道题的等回答时限还没了结的，当作没人理会——取保守：真实情况不会比影子更爱找人。 */
function ageShadow(shadow: readonly PushRecord[] | undefined, ttlMs: number, nowMs: number): PushRecord[] {
  return (shadow ?? []).map((p) => (p.outcome === undefined && Date.parse(p.at) + ttlMs <= nowMs ? { ...p, outcome: "ignored" as const } : p));
}

/** 没有到期项时多久回头看一次：证据在别处（CLI）被写入后，最多这么久之后被发现 */
export const RECHECK_MS = 10 * 60_000;

export const Scheduler = defineTask<SchedulerInput, SchedulerState, null>({
  name: SCHEDULER,
  version: 1,
  initial: () => ({ phase: "plan" }),
  phases: {
    // 算出下一个该找人的时刻，睡到那时：min(最近的到期时刻, 一段固定间隔)。
    plan: async (_task, runtime, context) => {
      const host = requireHost();
      const next = host.nextDue(await host.workspace.mastery(), new Date(runtime.now()), await host.workspace.interest());
      const until = Math.min(next?.at ?? Number.POSITIVE_INFINITY, runtime.now() + RECHECK_MS);
      host.log(`scheduler: 下一个到期 ${next === undefined ? "无" : `${next.atomId}（${new Date(next.at).toISOString()}）`}，睡到 ${new Date(until).toISOString()}`);
      await runtime.commit(
        () => ({
          status: "sleeping",
          until,
          checkpoint: { phase: "nudge", atomId: next?.atomId ?? "", reason: next?.reason ?? "" },
        }),
        context,
      );
    },
    nudge: async (task, runtime, context) => {
      const host = requireHost();
      const { atomId, reason } = task.state.checkpoint;
      const ttlMs = task.input.ttlMs;
      const now = new Date(runtime.now());
      const nowMs = now.getTime();
      const stamp = now.toISOString();
      const backToPlan = { status: "running" as const, checkpoint: { phase: "plan" as const } };
      const sleepUntil = (until: number) =>
        runtime.commit(() => ({ status: "sleeping", until, checkpoint: task.state.checkpoint }), context);

      // 影子决策（本会推送 / 不推及原因）记一笔，顺便把过期的影子触达结清，然后睡到 until：同一个 commit
      const observe = async (decision: string, until: number): Promise<void> =>
        runtime.commit(
          async (tx) => {
            const r = await tx.doc(RhythmDoc);
            r.shadow = ageShadow(r.shadow, ttlMs, nowMs);
            r.observed = trim([...r.observed, { at: stamp, atomId, reason: decision }]);
            return { status: "sleeping" as const, until, checkpoint: task.state.checkpoint };
          },
          context,
        );

      // 醒来时重新算一遍：证据可能在这期间变了
      const next = host.nextDue(await host.workspace.mastery(), now, await host.workspace.interest());
      const atom = atomId === "" ? undefined : host.graph.atoms.get(atomId);
      if (next === undefined || next.atomId !== atomId || next.at > nowMs || atom === undefined) {
        await runtime.commit(() => backToPlan, context);
        return;
      }

      const rhythm = await host.workspace.rhythm();
      // 发到哪里：库里记住的会话优先于建调度器时的配置；空串 = 还不知道
      const threadKey = rhythm.homeThreadKey ?? task.input.threadKey;
      if (threadKey === "") {
        host.log("scheduler: 想推送，但还不知道发到哪个会话——等学生在通道里发来一条消息");
        await sleepUntil(runtime.now() + RECHECK_MS);
        return;
      }

      // 这个会话上已经有一道题在等回答（多半是学生自己要的）：不抢位置，等它到时限。
      // 门禁只看主动触达的记录，看不见学生自己要的题，所以在这里单独查话题绑定。
      const open = (await host.workspace.threadRoutes())[threadKey];
      if (open !== undefined) {
        // 留出结清的余量：那道题的判分提交可能紧跟着超时的那一刻
        const until = Date.parse(open.askedAt) + ttlMs + SETTLE_GRACE_MS;
        if (until > nowMs) {
          host.log(`scheduler: ${threadKey} 上还有一道题在等回答，不推；${new Date(until).toISOString()} 再看`);
          if (rhythm.mode === "observe") await observe(`不推：这个会话上已有一道题在等回答`, until);
          else await sleepUntil(until);
          return;
        }
      }

      if (rhythm.mode === "auto") {
        const gate = canPush(rhythm, now, ttlMs);
        if (!gate.allowed) {
          host.log(`scheduler: 不推——${gate.reason}；${new Date(gate.retryAt).toISOString()} 再看`);
          await sleepUntil(gate.retryAt);
          return;
        }
        host.log(`scheduler: 推送 ${atomId}（${reason}）`);
        // 触达记录与任务在同一个 commit 里落库，调度器不会为同一道题连推两次。
        await runtime.commit(
          async (tx) => {
            const taskId = await tx.createTask(
              MicroCheck,
              { threadKey, atom, proactive: true, ttlMs },
              { ownership: { kind: "conversation" }, conversationId: host.rootId },
            );
            const r = await tx.doc(RhythmDoc);
            r.pushes = trim([...r.pushes, { at: stamp, atomId, taskId }]);
            return backToPlan;
          },
          context,
        );
        return;
      }
      if (rhythm.mode !== "observe") {
        // 模式值不认识：宁可什么都不做。宁可少推，不可乱推。
        host.log(`scheduler: 不认识的主动触达模式「${String(rhythm.mode)}」，暂不推送`);
        await sleepUntil(runtime.now() + RECHECK_MS);
        return;
      }

      // 影子模式：不真推，但按 auto 的同一套规则在影子记录上走一遍——影子触达同样占着「等回答」的
      // 时限、每日上限、冷却与退避（每条都当作没人理会来算，取保守）。这样看到的频率，就是切到
      // auto 之后的频率。人看过觉得对了再切。
      const shadow = ageShadow(rhythm.shadow, ttlMs, nowMs);
      const gate = canPush({ ...rhythm, pushes: shadow }, now, ttlMs);
      if (!gate.allowed) {
        host.log(`scheduler: observe——不推（${gate.reason}）`);
        await observe(`不推：${gate.reason}`, gate.retryAt);
        return;
      }
      host.log(`scheduler: observe——本会推送 ${atomId}（${reason}）`);
      await runtime.commit(
        async (tx) => {
          const r = await tx.doc(RhythmDoc);
          r.shadow = trim([...shadow, { at: stamp, atomId }]);
          r.observed = trim([...r.observed, { at: stamp, atomId, reason: `本会推送：${reason}` }]);
          // 影子触达也占着等回答的时限：到它「超时结清」为止不再看
          return { status: "sleeping" as const, until: nowMs + ttlMs + SETTLE_GRACE_MS, checkpoint: task.state.checkpoint };
        },
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

/** 装进 registry 的扩展：pi-durable 只认装进来的任务定义。 */
export const LoopTasks = defineExtension({ name: "learnloop", tasks: [MicroCheck, Scheduler] });
