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
import type { Atom, Graph, Verdict } from "@learnloop/core";
import {
  RhythmDoc,
  RHYTHM_LOG_LIMIT,
  ThreadRouteDoc,
  Workspace,
  commitEvidence,
  commitOutbox,
  commitUnjudged,
  type MasteryValue,
  type PushRecord,
} from "@learnloop/durable";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { runCheck, type CheckContext, type CheckOutcome } from "@learnloop/agent";
import { canPush } from "./rhythm.ts";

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
  nextDue(mastery: MasteryValue, now: Date): DueCandidate | undefined;
  /** 发件箱里可能有了新东西，送出去 */
  flush(): Promise<void>;
  /** 阶段日志（daemon 打到 stderr） */
  log(line: string): void;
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
export type MicroResult = { readonly verdict: Verdict };

export function microQuestion(atom: Atom): string {
  return `📖 ${atom.title}\n\n${atom.check.prompt}\n\n（回文字或发语音作答；回「停」放弃这道题）`;
}

export function gradeReply(outcome: CheckOutcome): string {
  if (outcome.verdict === "unavailable") {
    return `⚠️ 判分故障（没记证据）：${outcome.detail}\n稍后再答一次就好。`;
  }
  return `${outcome.verdict === "pass" ? "✅ 通过" : "❌ 未通过"}\n${outcome.detail}\n\n回「再来一题」继续。`;
}

/** 这道题了结了：解掉话题绑定；如果是主动触达，给那条记录补上结果。 */
async function settleAsk(
  tx: Tx,
  threadKey: string,
  taskId: number,
  pushOutcome: PushRecord["outcome"] | undefined,
): Promise<void> {
  const routes = await tx.doc(ThreadRouteDoc);
  if (routes[threadKey]?.taskId === taskId) delete routes[threadKey];
  if (pushOutcome === undefined) return;
  const rhythm = await tx.doc(RhythmDoc);
  for (let i = rhythm.pushes.length - 1; i >= 0; i--) {
    const push = rhythm.pushes[i];
    if (push !== undefined && push.outcome === undefined) {
      push.outcome = pushOutcome;
      break;
    }
  }
}

export const MicroCheck = defineTask<MicroCheckInput, MicroState, MicroResult>({
  name: MICRO_CHECK,
  version: 1,
  initial: () => ({ phase: "ask" }),
  phases: {
    // 出题 → 等回答。消息、话题绑定、睡眠三者在同一个 commit 里落库。
    ask: async (task, runtime, context) => {
      const { threadKey, atom, ttlMs } = task.input;
      const now = runtime.now();
      await runtime.commit(
        async (tx) => {
          await commitOutbox(tx, {
            id: `ask:${task.id}`,
            threadKey,
            text: microQuestion(atom),
            createdAt: new Date(now).toISOString(),
          });
          (await tx.doc(ThreadRouteDoc))[threadKey] = {
            taskId: task.id,
            atomId: atom.id,
            askedAt: new Date(now).toISOString(),
          };
          return {
            status: "sleeping",
            signals: [StudentAnswer.key("answer")],
            until: now + ttlMs,
            checkpoint: { phase: "grade" },
          };
        },
        context,
      );
      await requireHost().flush();
    },
    grade: async (task, runtime, context) => {
      const host = requireHost();
      const { threadKey, atom, proactive } = task.input;
      const signal = await runtime.readSignal(StudentAnswer, "answer", context);
      const answer = signal !== undefined && "value" in signal ? signal.value.text.trim() : "";
      const now = new Date(runtime.now()).toISOString();

      if (answer === "") {
        // 超时没人答：不纠缠，记一笔就走
        await runtime.commit(
          async (tx) => {
            await settleAsk(tx, threadKey, task.id, proactive ? "ignored" : undefined);
            return {
              status: "terminal",
              outcome: { status: "completed", result: { verdict: "unavailable" as const } },
            };
          },
          context,
        );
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
          if (outcome.verdict === "unavailable") {
            await commitUnjudged(tx, atom.id, atom.check.type, outcome.reason, outcome.detail);
          } else {
            await commitEvidence(
              tx,
              host.rootId,
              atom.id,
              atom.check.type,
              outcome.verdict === "pass",
              outcome.detail.slice(0, 200),
            );
          }
          await commitOutbox(tx, {
            id: `grade:${task.id}`,
            threadKey,
            text: gradeReply(outcome),
            createdAt: now,
          });
          return {
            status: "terminal",
            outcome: { status: "completed", result: { verdict: outcome.verdict } },
          };
        },
        context,
      );
      await host.flush();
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

/** 没有到期项时多久回头看一次：证据在别处（CLI）被写入后，最多这么久之后被发现 */
export const RECHECK_MS = 10 * 60_000;
/** observe 模式下，同一个原子一天只记一条影子决策；记完隔多久再看 */
const OBSERVE_REPEAT_MS = 30 * 60_000;

export const Scheduler = defineTask<SchedulerInput, SchedulerState, null>({
  name: SCHEDULER,
  version: 1,
  initial: () => ({ phase: "plan" }),
  phases: {
    // 算出下一个该找人的时刻，睡到那时：min(最近的到期时刻, 一段固定间隔)。
    plan: async (_task, runtime, context) => {
      const host = requireHost();
      const next = host.nextDue(await host.workspace.mastery(), new Date(runtime.now()));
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
      const now = new Date(runtime.now());
      const backToPlan = { status: "running" as const, checkpoint: { phase: "plan" as const } };

      // 醒来时重新算一遍：证据可能在这期间变了
      const next = host.nextDue(await host.workspace.mastery(), now);
      if (atomId === "" || next === undefined || next.atomId !== atomId || next.at > now.getTime()) {
        await runtime.commit(() => backToPlan, context);
        return;
      }
      const rhythm = await host.workspace.rhythm();
      const gate = canPush(rhythm, now, host.ttlMs);
      if (!gate.allowed) {
        host.log(`scheduler: 不推——${gate.reason}；${new Date(gate.retryAt).toISOString()} 再看`);
        await runtime.commit(
          () => ({ status: "sleeping", until: gate.retryAt, checkpoint: task.state.checkpoint }),
          context,
        );
        return;
      }
      const atom = host.graph.atoms.get(atomId);
      if (atom === undefined) {
        await runtime.commit(() => backToPlan, context);
        return;
      }

      if (rhythm.mode === "observe") {
        // 影子模式：只记「本会推送什么」，不打扰人；人看过日志觉得对了再切 auto
        const today = now.toISOString().slice(0, 10);
        if (!rhythm.observed.some((o) => o.atomId === atomId && o.at.slice(0, 10) === today)) {
          await runtime.commit(
            async (tx) => {
              const r = await tx.doc(RhythmDoc);
              r.observed.push({ at: now.toISOString(), atomId, reason: `本会推送：${reason}` });
              if (r.observed.length > RHYTHM_LOG_LIMIT) {
                r.observed.splice(0, r.observed.length - RHYTHM_LOG_LIMIT);
              }
              return undefined;
            },
            context,
          );
        }
        host.log(`scheduler: observe——本会推送 ${atomId}（${reason}）`);
        await runtime.commit(
          () => ({ status: "sleeping", until: runtime.now() + OBSERVE_REPEAT_MS, checkpoint: task.state.checkpoint }),
          context,
        );
        return;
      }

      // auto：真推。触达记录与任务在同一个 commit 里落库，调度器不会为同一道题连推两次。
      // 发到哪里：库里记住的会话优先于建调度器时的配置；空串 = 还不知道
      const threadKey = rhythm.homeThreadKey ?? task.input.threadKey;
      if (threadKey === "") {
        host.log("scheduler: 想推送，但还不知道发到哪个会话——等学生在通道里发来一条消息");
        await runtime.commit(
          () => ({ status: "sleeping", until: runtime.now() + RECHECK_MS, checkpoint: task.state.checkpoint }),
          context,
        );
        return;
      }
      host.log(`scheduler: 推送 ${atomId}（${reason}）`);
      await runtime.commit(
        async (tx) => {
          await tx.createTask(
            MicroCheck,
            { threadKey, atom, proactive: true, ttlMs: task.input.ttlMs },
            { ownership: { kind: "conversation" }, conversationId: host.rootId },
          );
          const r = await tx.doc(RhythmDoc);
          r.pushes.push({ at: now.toISOString(), atomId });
          if (r.pushes.length > RHYTHM_LOG_LIMIT) r.pushes.splice(0, r.pushes.length - RHYTHM_LOG_LIMIT);
          return backToPlan;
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
