/** 发件箱投递与退避重试：Worker 不直接回话，只往 OutboxDoc 写，由本模块统一投递、重试与语音播报。
 *
 * 同一时刻只跑一轮投递；送失败的消息按退避重试（5s 起），连续 MAX_SEND_ATTEMPTS 次放弃。
 * 放弃或过期的题目会回写 RhythmDoc 为 undelivered 并中止对应任务，避免学生回答撞到没看过的题。 */

import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import {
  OutboxDoc,
  RhythmDoc,
  cardAsText,
  type OutboundCard,
  type OutboxItem,
  type Workspace,
} from "@learnloop/durable";
import type { Synthesizer } from "@learnloop/agent";
import type { Channel } from "./channel.ts";
import { describeError } from "./errors.ts";
import { inQuietHours } from "./rhythm.ts";
import { splitForSpeech } from "./speech.ts";

/** 一条消息送不出去时，一次比一次等得久再重试 */
const RETRY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 连续这么多次送不出去就放弃这条消息 */
export const MAX_SEND_ATTEMPTS = 8;

export type OutboxDeps = {
  readonly harness: Harness;
  readonly ctx: Context;
  readonly workspace: Workspace;
  readonly channel: Channel;
  readonly synthesizer?: Synthesizer;
  readonly nowMs: () => number;
  readonly setRetryTimer: (callback: () => void, delayMs: number) => () => void;
  readonly lastInboundId: ReadonlyMap<string, string>;
  readonly log: (line: string) => void;
};

export type Outbox = {
  flush(): Promise<void>;
  post(threadKey: string, msg: { readonly text: string; readonly card?: OutboundCard; readonly voice?: boolean }): Promise<unknown>;
  say(threadKey: string, text: string, voice?: boolean): Promise<unknown>;
  sayCard(threadKey: string, card: OutboundCard, voice?: boolean): Promise<unknown>;
  speakText(threadKey: string, rawText: string): Promise<void>;
  stop(): void;
};

export function createOutbox(deps: OutboxDeps): Outbox {
  const { harness, ctx, workspace, channel, synthesizer, nowMs, setRetryTimer, lastInboundId, log } = deps;

  let draining: Promise<void> | undefined;
  let rerun = false;
  let cancelRetry: (() => void) | undefined;
  let said = 0;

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

  /** 合成并依次发送多段语音（文字/卡片已送达后再调用，失败只打日志不中断主流程）。 */
  async function speakText(threadKey: string, rawText: string): Promise<void> {
    if (synthesizer === undefined || channel.sendAudio === undefined) return;
    const segments = splitForSpeech(rawText);
    for (const seg of segments) {
      try {
        const audio = await synthesizer(seg);
        await channel.sendAudio(threadKey, audio);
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
            const stale =
              item.kind === "ask" && ((item.expiresAt !== undefined && item.expiresAt <= now) || (item.proactive === true && quiet));
            if (stale) {
              giveUp(item, item.proactive === true && quiet ? "此刻是免打扰时段" : "题目已经过期");
              continue;
            }
            try {
              const replyTo = item.proactive === true ? undefined : lastInboundId.get(item.threadKey);
              await channel.send(item.threadKey, {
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

  /** 写进发件箱。Worker 不直接回话，都从这里走。时间走注入时钟。 */
  const post: Outbox["post"] = (threadKey, msg) =>
    harness.commit(async (tx) => {
      const t = nowMs();
      (await tx.doc(OutboxDoc)).items.push({
        id: `say:${t}:${(said += 1)}`,
        threadKey,
        text: msg.text,
        ...(msg.card === undefined ? {} : { card: msg.card }),
        ...(msg.voice === true ? { voice: true } : {}),
        createdAt: new Date(t).toISOString(),
      });
    }, ctx);

  const say: Outbox["say"] = (threadKey, text, voice = false) =>
    post(threadKey, { text, ...(voice ? { voice: true } : {}) });

  const sayCard: Outbox["sayCard"] = (threadKey, card, voice = false) =>
    post(threadKey, { text: cardAsText(card), card, ...(voice ? { voice: true } : {}) });

  return {
    flush,
    post,
    say,
    sayCard,
    speakText,
    stop: () => {
      cancelRetry?.();
      cancelRetry = undefined;
    },
  };
}
