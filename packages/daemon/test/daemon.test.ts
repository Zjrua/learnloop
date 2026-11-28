import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { buildGraph, parseAtom } from "@learnloop/core";
import {
  InterestDoc,
  OutboxDoc,
  RhythmDoc,
  ThreadRouteDoc,
  TutorDoc,
  UnjudgedDoc,
  Workspace,
  openWritableWorkspace,
  type OutboundCard,
  type OutboxItem,
  type RhythmValue,
} from "@learnloop/durable";
import type { JudgeResult, LlmConfig, LlmMessage, TutorOpening } from "@learnloop/agent";
import { MAX_SEND_ATTEMPTS, startDaemon, type Daemon } from "../src/daemon.ts";
import type { Channel, InboundMessage } from "../src/channel.ts";
import { IGNORED_COOLDOWN_MS, SETTLE_GRACE_MS } from "../src/rhythm.ts";
import { MicroCheck } from "../src/tasks.ts";

/** 假时钟：时间只在 advance() 时流动，定时器到点才触发。 */
class FakeClock {
  private t = START;
  private timers: { at: number; cb: () => void }[] = [];
  now = (): number => this.t;
  setTimer = (cb: () => void, delayMs: number): (() => void) => {
    const timer = { at: this.t + Math.max(0, delayMs), cb };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  };
  clear = (): void => {
    this.timers = [];
  };
  /** 推进到某个绝对时刻（已经过了就不动） */
  advanceTo(t: number): Promise<void> {
    return this.advance(Math.max(0, t - this.t));
  }
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (let guard = 0; guard < 500; guard++) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (next === undefined || next.at > target) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.cb();
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    }
    this.t = target;
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
}

/** 时钟起点：2026-11-23 02:00Z */
const START = Date.parse("2026-11-23T02:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
/** 一道题等回答的时限 */
const TTL = 60 * MIN;
const THREAD = "test:default";

const A = parseAtom({ id: "ka/due-a", title: "到期 A", kind: "concept", check: { type: "feynman", prompt: "讲清 A" } });
const B = parseAtom({ id: "ka/learn-b", title: "学习 B", kind: "concept", check: { type: "quiz", prompt: "B 是什么", answer: "B" } });
const graph = buildGraph([A, B]);
const LLM: LlmConfig = { baseUrl: "http://unused", apiKey: "unused", model: "unused" };

class FakeChannel implements Channel {
  readonly name = "fake";
  readonly sent: { threadKey: string; text: string; card?: OutboundCard }[] = [];
  /** 设了它：每次发送都先等它返回的 promise（模拟通道很慢） */
  wait: (() => Promise<void>) | undefined;
  async send(threadKey: string, msg: { text: string; card?: OutboundCard }): Promise<void> {
    await this.wait?.();
    this.sent.push({ threadKey, text: msg.text, ...(msg.card === undefined ? {} : { card: msg.card }) });
  }
  texts(): string[] {
    return this.sent.map((s) => s.text);
  }
}

/** 桩判定器：回答里带「对」算通过，「坏」算判分故障，其余不通过。 */
const stubJudge = async (_q: string, _ref: string, answer: string): Promise<JudgeResult> => {
  if (answer.includes("坏")) return { verdict: "unavailable", reason: "model_error", detail: "LLM 502" };
  return answer.includes("对") ? { verdict: "pass", feedback: "很好" } : { verdict: "fail", feedback: "再想想" };
};

/** 语音转写桩：none = 没配 DEEPSEEK_API_KEY 那样没有转写 */
type VoiceStub = "none" | (() => Promise<string>);
const VOICE_STUB: VoiceStub = async () => "对的回答";
/** 转不出文字的三种情形：没配、服务出错、转出来是空白 */
const VOICE_FAILURES: readonly (readonly [string, VoiceStub, string])[] = [
  ["没配语音识别", "none", "还没配置语音识别"],
  ["转写服务出错", async () => { throw new Error("ASR 502"); }, "这段语音没听清（ASR 502）"],
  ["转出来是空白", async () => "   ", "这段语音里没有听出文字"],
];

const dirs: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function fixture(): Promise<{
  dir: string;
  db: string;
  clock: FakeClock;
  channel: FakeChannel;
  logs: string[];
  /** 发件箱送失败后的重试定时器（默认实现是 setTimeout；这里由 fire() 手动触发） */
  retry: { armed(): number; fire(): Promise<number | undefined> };
  /** voice：none = 没配语音识别；否则是转写桩 */
  open(opts?: { unknownHome?: boolean; ttlMs?: number; voice?: VoiceStub }): Promise<Daemon>;
  /** 问答每次收到的消息（含 system） */
  chatInputs: readonly (readonly LlmMessage[])[];
  /** 陪学开场每次收到的：讲哪个原子、带着什么上下文 */
  tutorOpenings: readonly { readonly atom: string; readonly opening: TutorOpening }[];
  /** 陪学答疑每一轮收到的 */
  tutorFollowUps: readonly { readonly atom: string; readonly asked: string }[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-daemon-"));
  dirs.push(dir);
  const db = join(dir, "loop.sqlite");
  const clock = new FakeClock();
  const channel = new FakeChannel();
  const logs: string[] = [];
  const chatInputs: LlmMessage[][] = [];
  const tutorOpenings: { atom: string; opening: TutorOpening }[] = [];
  const tutorFollowUps: { atom: string; asked: string }[] = [];

  // 先用普通的 Workspace 铺一个「A 已掌握且到期、B 学过没通过」的库
  const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
  await ws.recordEvidence(A.id, "feynman", true, "first", "2026-10-01");
  await ws.setState(A.id, "done");
  await ws.recordEvidence(B.id, "quiz", false, "wrong", "2026-11-10");
  // 免打扰时段挪到离当前钟点很远的小时，测试不依赖机器时区
  const hour = new Date(clock.now()).getHours();
  await ws.setRhythm({ quietHours: { start: (hour + 3) % 24, end: (hour + 4) % 24 } });
  await ws.close();

  /** 重试定时器挂在假时钟上：fire() 把时钟拨过去，它照常触发 */
  const retryTimers: { cb: () => void; delayMs: number }[] = [];
  let latest: Daemon | undefined;
  const retry = {
    armed: (): number => retryTimers.length,
    /** 把时钟拨到最早的那个重试定时器上（它照常触发），等那一轮投递结束；返回它当初设的延迟 */
    fire: async (): Promise<number | undefined> => {
      const timer = retryTimers[0];
      if (timer === undefined) return undefined;
      await clock.advance(timer.delayMs);
      await latest?.flush();
      return timer.delayMs;
    },
  };

  const open = async (opts: { unknownHome?: boolean; ttlMs?: number; voice?: VoiceStub } = {}): Promise<Daemon> => {
    const voice: VoiceStub = opts.voice ?? VOICE_STUB;
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: opts.ttlMs ?? TTL,
      defaultThreadKey: opts.unknownHome ? "" : THREAD,
      onLog: (line) => logs.push(line),
      overrides: {
        judge: stubJudge,
        chat: async (messages) => {
          chatInputs.push([...messages]);
          return `答：${messages.at(-1)?.content ?? ""}`;
        },
        assessor: async (text) => ({ intent: text.includes("学") ? "learn" : "chat", reason: "stub" }),
        ingest: async (url) => `已拆解 ${url}`,
        tutorOpening: async (atom, opening) => {
          tutorOpenings.push({ atom: atom.id, opening });
          return `讲解 ${atom.title}：核心思想是……`;
        },
        tutorFollowUp: async (atom, _history, asked) => {
          tutorFollowUps.push({ atom: atom.id, asked });
          return `答疑 ${atom.title}：${asked}`;
        },
        ...(voice === "none" ? {} : { transcriber: voice }),
      },
      setRetryTimer: (cb, delayMs) => {
        const timer = { cb: () => {
          // 触发过的不再算「还上着」
          const i = retryTimers.indexOf(timer);
          if (i >= 0) retryTimers.splice(i, 1);
          cb();
        }, delayMs };
        retryTimers.push(timer);
        const cancel = clock.setTimer(timer.cb, delayMs);
        return () => {
          cancel();
          const i = retryTimers.indexOf(timer);
          if (i >= 0) retryTimers.splice(i, 1);
        };
      },
    });
    daemons.push(daemon);
    latest = daemon;
    return daemon;
  };
  return { dir, db, clock, channel, logs, retry, open, chatInputs, tutorOpenings, tutorFollowUps };
}

const msg = (id: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({ id, threadKey: THREAD, text, ...extra });
const VOICE = { bytes: new Uint8Array([1]), filename: "a.ogg" };
/** 一次卡片按钮点击 */
const click = (id: string, button: NonNullable<InboundMessage["button"]>): InboundMessage => ({ id, threadKey: THREAD, text: "", button });

const outboxOf = async (daemon: Daemon): Promise<OutboxItem[]> =>
  ((await daemon.workspace.session.snapshot(OutboxDoc, BACKGROUND_CONTEXT)) ?? { items: [] }).items;

/** 绕过 worker，直接往发件箱里塞一条（模拟「写进去了、还没送」）。 */
const putOutbox = (daemon: Daemon, item: OutboxItem): Promise<unknown> =>
  daemon.workspace.session.commit(async (tx) => {
    (await tx.doc(OutboxDoc)).items.push(item);
  }, BACKGROUND_CONTEXT);

const tick = async (daemon: Daemon): Promise<void> => {
  await daemon.idle();
  await daemon.flush();
};

describe("daemon：学生主动来（不受门禁约束）", () => {
  it("来一题 → 出题 → 回答 → 判分落库 → 回复", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.idle();

    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toHaveLength(1);
    expect(channel.texts()[0]).toContain("到期 A");
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });

    await daemon.inbound(msg("m2", "这是对的回答"));
    expect(channel.texts()[1]).toContain("回答正确");
    const record = (await daemon.workspace.mastery())["ka/due-a"];
    expect(record?.evidence).toHaveLength(2);
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect(await daemon.workspace.unjudged()).toEqual({});
  });

  it("判分故障不落证据，记为未判定", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "来一题"));
    await daemon.inbound(msg("m2", "回答坏了"));
    expect(channel.texts()[1]).toContain("判分故障");
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(1);
    expect((await daemon.workspace.unjudged())["ka/due-a"]).toHaveLength(1);
  });

  it("语音回答：先转写，再当作回答", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "来一题"));
    await daemon.inbound(msg("m2", "", { audio: VOICE }));
    expect(channel.texts().slice(1)).toEqual(["🎙️ 听到：对的回答", expect.stringContaining("回答正确")]);
  });

  it.each(VOICE_FAILURES)("语音没转出文字（%s）：题目不因此了结，之后打字照样判分", async (_name, voice, notice) => {
    const { open, channel } = await fixture();
    const daemon = await open({ voice });
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("v1", "", { audio: VOICE }));
    // 告诉学生题还开着，并且这道题没有被一个空回答了结
    expect(channel.texts().at(-1)).toContain(notice);
    expect(channel.texts().at(-1)).toContain("这道题还开着");
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });

    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.texts().at(-1)).toContain("回答正确");
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(await daemon.workspace.unjudged()).toEqual({});
  });

  it("没有题在等时收到转不出来的语音：也回一句，不静默", async () => {
    const { open, channel } = await fixture();
    const daemon = await open({ voice: "none" });
    await daemon.inbound(msg("v1", "", { audio: VOICE }));
    expect(channel.texts()).toEqual([expect.stringContaining("还没配置语音识别")]);
    expect(channel.texts()[0]).not.toContain("这道题还开着");
  });

  it("没有题在等时收到语音：转写出来的话进问答，并告诉模型这是语音（别让它以为自己没收到）", async () => {
    const { open, channel, chatInputs } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("v1", "", { audio: VOICE }));
    await daemon.inbound(msg("t1", "你能收到我的语音吗"));
    expect(channel.texts().slice(0, 2)).toEqual(["🎙️ 听到：对的回答", expect.stringContaining("答：对的回答")]);

    expect(chatInputs).toHaveLength(2);
    const notes = (messages: readonly LlmMessage[]): string[] =>
      messages.filter((m) => m.role === "system").map((m) => m.content);
    expect(notes(chatInputs[0]!).some((c) => /voice/i.test(c))).toBe(true);
    // 打字发来的不带这条说明，且系统提示词不泄露内部品牌或通道名词
    expect(notes(chatInputs[1]!).some((c) => /voice/i.test(c))).toBe(false);
    expect(notes(chatInputs[1]!).join("\n")).toContain("Chinese");
    expect(notes(chatInputs[1]!).join("\n")).not.toContain("LearnLoop");
    expect(notes(chatInputs[1]!).join("\n")).not.toContain("聊天通道");
  });

  it("「停」放弃这道题；重复的消息 id 只处理一次", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "来一题"));
    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toHaveLength(1);
    await daemon.inbound(msg("m2", "停"));
    expect(channel.texts().at(-1)).toContain("这道题先放着");
    expect(await daemon.workspace.threadRoutes()).toEqual({});
  });

  it("话题绑着的那道题其实早就结束了：下一条消息照常处理，绑定顺手清掉", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    const stale = { taskId: 424242, atomId: A.id, askedAt: new Date(clock.now()).toISOString() };
    const bindStale = () =>
      daemon.workspace.session.commit(async (tx) => {
        (await tx.doc(ThreadRouteDoc))[THREAD] = stale;
      }, BACKGROUND_CONTEXT);

    await bindStale();
    await daemon.inbound(msg("m1", "这是我的回答"));
    // 那道题早就不在了：回答投不进去，绑定清掉，这句话当作一条新消息（交给问答）
    expect(channel.texts()).toEqual([expect.stringContaining("答：这是我的回答")]);
    expect(await daemon.workspace.threadRoutes()).toEqual({});

    await bindStale();
    await daemon.inbound(msg("m2", "停"));
    expect(channel.texts().at(-1)).toContain("这道题先放着");
    expect(await daemon.workspace.threadRoutes()).toEqual({});
  });

  it("链接交给异步摄取（先回执、完成后汇报）；其余交给问答", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "https://example.com/p/1"));
    await daemon.idle();
    await daemon.inbound(msg("m2", "哈希表为什么平均 O(1)"));
    expect(channel.texts()).toEqual([
      expect.stringContaining("正在后台拆解"),
      "已拆解 https://example.com/p/1",
      expect.stringContaining("答：哈希表为什么平均 O(1)"),
    ]);
  });
});

describe("daemon：M10a 话题分片并发与异步摄取", () => {
  it("线程 A 的慢摄取立刻回执，且不阻塞线程 B、卡片按钮与线程 A 后续消息；idle() 确定性等待后台完成", async () => {
    const { dir, db, clock, channel } = await fixture();
    let releaseIngest: (v: string) => void = () => {};
    let ingestEntered: () => void = () => {};
    const ingestStarted = new Promise<void>((r) => {
      ingestEntered = r;
    });

    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      overrides: {
        judge: stubJudge,
        chat: async (messages) => `答：${messages.at(-1)?.content ?? ""}`,
        assessor: async (text) => ({ intent: text.includes("学") ? "learn" : "chat", reason: "stub" }),
        ingest: async (url) => {
          ingestEntered();
          return new Promise<string>((resolve) => {
            releaseIngest = resolve;
          }).then((suffix) => `已拆解 ${url} ${suffix}`);
        },
        tutorOpening: async (atom) => `讲解 ${atom.title}`,
        tutorFollowUp: async (atom, _h, asked) => `答疑 ${atom.title}：${asked}`,
      },
    });
    daemons.push(daemon);

    // 线程 A 发 URL：立刻收到回执，inbound 不阻塞等待慢摄取
    await daemon.inbound({ id: "u1", threadKey: "thread:A", text: "https://example.com/slow" });
    await ingestStarted;
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]).toMatchObject({ threadKey: "thread:A" });
    expect(channel.sent[0]?.text).toContain("正在后台拆解");

    // 慢摄取仍在后台执行时，线程 B 的消息与按钮点击、线程 A 的后续命令都立刻响应
    await daemon.inbound({ id: "b1", threadKey: "thread:B", text: "状态" });
    await daemon.inbound({
      id: "b2",
      threadKey: "thread:B",
      text: "",
      button: { id: "study", value: { act: "study", atom: "ka/learn-b" } },
    });
    await daemon.inbound({ id: "a2", threadKey: "thread:A", text: "计划" });

    expect(channel.sent.filter((m) => m.threadKey === "thread:B").map((m) => m.text)).toEqual([
      expect.stringContaining("2 原子"),
      expect.stringContaining("讲解 学习 B"),
    ]);
    expect(channel.sent.filter((m) => m.threadKey === "thread:A").map((m) => m.text)).toEqual([
      expect.stringContaining("正在后台拆解"),
      expect.stringContaining("今日计划"),
    ]);

    // 释放慢摄取后，idle() 等后台任务完成并投递最终汇报
    releaseIngest("OK");
    await daemon.idle();
    expect(channel.sent.filter((m) => m.threadKey === "thread:A").map((m) => m.text)).toEqual([
      expect.stringContaining("正在后台拆解"),
      expect.stringContaining("今日计划"),
      "已拆解 https://example.com/slow OK",
    ]);
  });

  it("后台摄取抛错时不会未捕获异常，而是异步通知失败原因", async () => {
    const { dir, db, clock, channel } = await fixture();
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      overrides: {
        judge: stubJudge,
        chat: async () => "ok",
        assessor: async () => ({ intent: "chat", reason: "stub" }),
        ingest: async () => {
          throw new Error("fetch timeout");
        },
      },
    });
    daemons.push(daemon);

    await daemon.inbound(msg("err1", "https://example.com/bad"));
    await daemon.idle();
    expect(channel.texts()).toEqual([
      expect.stringContaining("正在后台拆解"),
      expect.stringContaining("摄取失败（https://example.com/bad）：fetch timeout"),
    ]);
  });

  it("不同 threadKey 并发执行互不阻塞，同一 threadKey 严格 FIFO，重复 msg.id 在入队时同步去重", async () => {
    const { dir, db, clock, channel } = await fixture();
    const order: string[] = [];
    let enteredSlowA: () => void = () => {};
    let releaseSlowA: () => void = () => {};
    const slowAStarted = new Promise<void>((r) => {
      enteredSlowA = r;
    });

    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      overrides: {
        judge: stubJudge,
        assessor: async () => ({ intent: "chat", reason: "stub" }),
        chat: async (messages) => {
          const content = messages.at(-1)?.content ?? "";
          order.push(`start:${content}`);
          if (content === "slow-A") {
            enteredSlowA();
            await new Promise<void>((r) => {
              releaseSlowA = r;
            });
          }
          order.push(`end:${content}`);
          return `答：${content}`;
        },
      },
    });
    daemons.push(daemon);

    const pA1 = daemon.inbound({ id: "a1", threadKey: "thread:A", text: "slow-A" });
    // 同 id 重复消息在第一条尚未完成前就被同步拦截
    const pA1Dup = daemon.inbound({ id: "a1", threadKey: "thread:A", text: "slow-A" });
    const pA2 = daemon.inbound({ id: "a2", threadKey: "thread:A", text: "second-A" });
    await slowAStarted;

    // 线程 B 不受线程 A 阻塞，立即完成；此时线程 A 的 second-A 尚未开始（同线程严格 FIFO）
    await daemon.inbound({ id: "b1", threadKey: "thread:B", text: "fast-B" });
    expect(order).toEqual(["start:slow-A", "start:fast-B", "end:fast-B"]);

    releaseSlowA();
    await Promise.all([pA1, pA1Dup, pA2]);
    expect(order).toEqual([
      "start:slow-A",
      "start:fast-B",
      "end:fast-B",
      "end:slow-A",
      "start:second-A",
      "end:second-A",
    ]);
  });

  it("线程 A 的慢判分任务不阻塞线程 B 的消息与按钮", async () => {
    const { dir, db, clock, channel } = await fixture();
    let enteredJudge: () => void = () => {};
    let releaseJudge: () => void = () => {};
    const judgeStarted = new Promise<void>((r) => {
      enteredJudge = r;
    });

    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      overrides: {
        judge: async () => {
          enteredJudge();
          await new Promise<void>((r) => {
            releaseJudge = r;
          });
          return { verdict: "pass", feedback: "很好" };
        },
        chat: async (messages) => `答：${messages.at(-1)?.content ?? ""}`,
        assessor: async () => ({ intent: "chat", reason: "stub" }),
      },
    });
    daemons.push(daemon);

    await daemon.inbound({ id: "qA", threadKey: "thread:A", text: "来一题" });
    const pGrade = daemon.inbound({ id: "ansA", threadKey: "thread:A", text: "我的回答" });
    await judgeStarted;

    // 线程 A 正在判分中：线程 B 的状态查询仍可立即返回
    await daemon.inbound({ id: "stB", threadKey: "thread:B", text: "状态" });
    expect(channel.sent.some((m) => m.threadKey === "thread:B" && m.text.includes("2 原子"))).toBe(true);

    releaseJudge();
    await pGrade;
    expect(channel.sent.some((m) => m.threadKey === "thread:A" && m.text.includes("回答正确"))).toBe(true);
  });
});

describe("daemon：学（陪学）与卡片按钮", () => {
  it("没答上来后说「讲讲这一块」：讲这块知识（带着刚才的作答），不是再出一遍题", async () => {
    const { open, channel, tutorOpenings } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));

    // 判分结果是张卡片：标题不写成判官宣判，按钮让学生不用打字就能看讲解
    const grade = channel.sent.at(-1)?.card;
    expect(grade).toMatchObject({
      tone: "fail",
      atomId: "ka/due-a",
      actions: [{ id: "study", primary: true }, { id: "study_voice" }, { id: "again" }],
    });
    expect(grade?.title).not.toContain("未通过");
    expect(channel.texts().at(-1)).toContain("回「看讲解」或「语音讲解」或「重新作答」也行");

    await daemon.inbound(msg("s1", "那你能给我讲讲这一块吗？"));
    expect(tutorOpenings).toHaveLength(1);
    expect(tutorOpenings[0]?.atom).toBe("ka/due-a");
    expect(tutorOpenings[0]?.opening.last).toEqual({ answer: "我不太清楚", verdict: "fail", feedback: "再想想" });
    // 是一张讲解卡片，不是又一道题
    expect(channel.sent.at(-1)?.card).toMatchObject({
      title: "到期 A",
      tone: "neutral",
      actions: [{ id: "again", primary: true }, { id: "study_voice" }],
    });
    expect(channel.texts().at(-1)).toContain("讲解 到期 A：核心思想是……");
    expect(await daemon.workspace.threadRoutes()).toEqual({});
  });

  it("答对了也是卡片：先能再来一题，也能再讲讲", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.sent.at(-1)?.card).toMatchObject({
      title: "回答正确",
      tone: "pass",
      actions: [{ id: "again", primary: true }, { id: "study" }],
    });
  });

  it("陪学进行中接着追问：在这块知识的上下文里答；「来一题」出的就是刚学的那块", async () => {
    const { open, channel, tutorOpenings, tutorFollowUps, chatInputs } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));
    await daemon.inbound(msg("s1", "讲解"));
    expect(tutorOpenings).toHaveLength(1);

    // 评估器没判出「想学」也没关系：这个话题上正在陪学，追问交给导师
    await daemon.inbound(msg("f1", "那第二步是为什么？"));
    expect(tutorFollowUps).toHaveLength(1);
    expect(tutorFollowUps[0]).toMatchObject({ atom: "ka/due-a", asked: "那第二步是为什么？" });
    expect(channel.texts().at(-1)).toContain("答疑 到期 A：那第二步是为什么？");

    // 评估器判成「想学」、又没点名别的知识点：还是这段陪学里的追问，不重新讲一遍
    await daemon.inbound(msg("f2", "我想学得更深一点"));
    expect(tutorFollowUps).toHaveLength(2);
    expect(tutorOpenings).toHaveLength(1);

    await daemon.inbound(msg("q2", "来一题"));
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    // 出了题，这段陪学就结束了：之后的话按普通消息走
    await daemon.inbound(msg("a2", "停"));
    await daemon.inbound(msg("c1", "随便聊聊"));
    expect(channel.texts().at(-1)).toContain("答：随便聊聊");
    expect(chatInputs.some((m) => m.at(-1)?.content === "随便聊聊")).toBe(true);
  });

  it("这个话题上还有题在等时说「讲解」：先收掉那道题——看过讲解再答就不算数", async () => {
    const { open, channel, tutorOpenings } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    expect(await daemon.workspace.threadRoutes()).not.toEqual({});

    await daemon.inbound(msg("s1", "讲解"));
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(1);
    expect(tutorOpenings[0]?.opening.last).toBeUndefined();
    expect(channel.sent.at(-1)?.card?.note).toContain("原题目已收起");
  });

  it("陪学过了很久之后的「讲解」不再提当年那次作答", async () => {
    const { open, clock, tutorOpenings } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));
    await clock.advance(3 * HOUR);
    await daemon.inbound(msg("s1", "讲解"));
    expect(tutorOpenings[0]?.opening.last).toBeUndefined();
  });

  it("「讲讲 <知识点>」按名字找；认不出来就当普通提问回答，并提示怎么说", async () => {
    const { open, channel, tutorOpenings } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("s1", "给我讲讲学习 B"));
    expect(tutorOpenings[0]?.atom).toBe("ka/learn-b");

    // 点名了一个库里没有的：先按普通提问答，再提示怎么说才认得出（不硬扯一个不相干的知识点来讲）
    await daemon.inbound(msg("x1", "停"));
    await daemon.inbound(msg("s2", "讲讲量子纠缠是什么"));
    expect(tutorOpenings).toHaveLength(1);
    expect(channel.texts().at(-1)).toContain("答：讲讲量子纠缠是什么");
    expect(channel.texts().at(-1)).toContain("库里没有对应的知识点");
  });

  it("点名的知识点之后改学别的：陪学换成新的那块", async () => {
    const { open, channel, tutorOpenings, tutorFollowUps } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("s1", "给我讲讲学习 B"));
    await daemon.inbound(msg("s2", "讲讲到期 A"));
    expect(tutorOpenings.map((t) => t.atom)).toEqual(["ka/learn-b", "ka/due-a"]);
    expect(channel.sent.at(-1)?.card?.title).toBe("到期 A");
    // 换了话题之后，追问就归新的那块
    await daemon.inbound(msg("f1", "再展开说说"));
    expect(tutorFollowUps.at(-1)?.atom).toBe("ka/due-a");
    expect(channel.texts().at(-1)).toContain("答疑 到期 A：再展开说说");
  });

  it("卡片按钮：点「看讲解」讲卡片上说的那块；点「再来一题」出题；同一次点击只算一次", async () => {
    const { open, channel, tutorOpenings } = await fixture();
    const daemon = await open();
    const studyB = click("card:om_1:ou_me:study", { id: "study", value: { act: "study", atom: "ka/learn-b", thread: THREAD } });
    await daemon.inbound(studyB);
    await daemon.inbound(studyB);
    expect(tutorOpenings).toHaveLength(1);
    expect(tutorOpenings[0]?.atom).toBe("ka/learn-b");
    // 不花 token：评估器不会被调用
    expect(channel.texts().at(-1)).toContain("讲解 学习 B");

    await daemon.inbound(click("card:om_2:ou_me:again", { id: "again", value: { act: "again" } }));
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/learn-b" } });
  });

  it("卡片上的按钮过去了很久才点、那道题早就不在了：点「再来一题」照常出题，不报错", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(click("card:om_9:ou_me:again", { id: "again", value: { act: "again", atom: "ka/due-a" } }));
    expect(channel.texts()).toHaveLength(1);
    expect(channel.texts()[0]).toContain("到期 A");
  });
});

describe("daemon：主动找人（先 observe 后 auto）", () => {
  it("observe 模式只记影子决策，不推", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    await clock.advance(0);
    await daemon.idle();
    await daemon.flush();

    expect(channel.sent).toEqual([]);
    const rhythm = await daemon.workspace.rhythm();
    expect(rhythm.mode).toBe("observe");
    expect(rhythm.observed).toEqual([expect.objectContaining({ atomId: "ka/due-a" })]);
    expect(rhythm.pushes).toEqual([]);
  });

  it("observe 按 auto 的规则推演：影子题同样占着等回答的时限、触发冷却与退避", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    const reasons = async (): Promise<string[]> => (await daemon.workspace.rhythm()).observed.map((o) => o.reason);

    await clock.advance(0);
    await daemon.idle();
    expect(await reasons()).toEqual([expect.stringContaining("本会推送")]);

    // 影子题「在等回答」：时限之内调度器不做任何决定
    await clock.advance(TTL - 1);
    await daemon.idle();
    expect(await reasons()).toHaveLength(1);

    // 过了时限：按没人理会算，于是缓一小时
    await clock.advance(1 + SETTLE_GRACE_MS);
    await daemon.idle();
    expect(await reasons()).toEqual([expect.stringContaining("本会推送"), "不推：上一道题没人理，缓一缓再找"]);
    expect((await daemon.workspace.rhythm()).shadow).toMatchObject([{ outcome: "ignored" }]);

    // 冷却结束：第二道影子题
    await clock.advance(IGNORED_COOLDOWN_MS);
    await daemon.idle();
    expect(await reasons()).toHaveLength(3);
    expect((await reasons())[2]).toContain("本会推送");

    // 第二道也没人理：冷却，然后连续两次没理会 → 退避
    await clock.advance(TTL + SETTLE_GRACE_MS);
    await daemon.idle();
    expect((await reasons())[3]).toBe("不推：上一道题没人理，缓一缓再找");
    await clock.advance(IGNORED_COOLDOWN_MS);
    await daemon.idle();
    expect((await reasons())[4]).toBe("不推：连续两次没理会，退避 24 小时");

    // 始终没真推
    expect(channel.sent).toEqual([]);
    expect((await daemon.workspace.rhythm()).pushes).toEqual([]);
  });

  it("auto 模式：到期推一道题 → 没人答就过期 → 连续两次没理后退避", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    await daemon.workspace.setRhythm({ mode: "auto" });

    await clock.advance(0);
    await daemon.idle();
    await daemon.flush();
    expect(channel.texts()).toEqual([expect.stringContaining("到期 A")]);
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    // 在等回答期间不会再推
    await clock.advance(10 * MIN);
    await daemon.idle();
    expect(channel.texts()).toHaveLength(1);

    // 超时没人答：记录为「没理会」，话题解绑，不再追问
    await clock.advance(TTL);
    await daemon.idle();
    await daemon.flush();
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "ignored" }]);

    // 上一道没人理：从它超时算起缓一小时。到点前一毫秒还不推，到点才推第二道
    const secondPushAt = START + TTL + IGNORED_COOLDOWN_MS;
    await clock.advanceTo(secondPushAt - 1);
    await daemon.idle();
    await daemon.flush();
    expect(channel.texts()).toHaveLength(1);
    await clock.advanceTo(secondPushAt);
    await daemon.idle();
    await daemon.flush();
    expect(channel.texts()).toHaveLength(2);
    await clock.advance(TTL);
    await daemon.idle();

    // 连续两次没理会：退避 24 小时，期间不再推
    const pushes = (await daemon.workspace.rhythm()).pushes;
    expect(pushes.map((p) => p.outcome)).toEqual(["ignored", "ignored"]);
    await clock.advance(6 * HOUR);
    await daemon.idle();
    await daemon.flush();
    expect(channel.texts()).toHaveLength(2);
  });

  it("学生自己要的题还在等回答：主动推送不抢它的位置，等它了结再说", async () => {
    const { open, channel, clock, logs } = await fixture();
    // 启动时还不知道主动触达发到哪：调度器先按十分钟一次的节奏回头看，不会一上来就推
    const daemon = await open({ unknownHome: true });
    await daemon.workspace.setRhythm({ mode: "auto" });
    await clock.advance(0);
    await tick(daemon);
    expect((await daemon.workspace.rhythm()).pushes).toEqual([]);

    await daemon.inbound(msg("q1", "来一题", { home: true }));
    expect(channel.texts()).toHaveLength(1);
    const askedAt = clock.now();

    // 调度器回头看时想推（A 到期），但这个话题上有题在等：不推，也不留触达记录
    await clock.advance(10 * MIN);
    await tick(daemon);
    expect(channel.texts()).toHaveLength(1);
    expect((await daemon.workspace.rhythm()).pushes).toEqual([]);
    expect(logs.some((l) => l.includes("上还有一道题在等回答，不推"))).toBe(true);

    // 学生的题超时了结（没人答）：绑定解开
    await clock.advanceTo(askedAt + TTL);
    await daemon.idle();
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect(channel.texts()).toHaveLength(1);

    // 结清的余量过了，调度器才推
    await clock.advanceTo(askedAt + TTL + SETTLE_GRACE_MS);
    await tick(daemon);
    expect(channel.texts()).toHaveLength(2);
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a" }]);
  });

  it("调度器之外建出来的主动检验，碰上学生自己要的题也让位：不占话题，也不改动别的触达记录", async () => {
    const { open, channel, clock, logs } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    const mine = (await daemon.workspace.threadRoutes())[THREAD];
    expect(mine).toBeDefined();

    // 一条还没了结的主动触达记录，属于别的任务
    await daemon.workspace.session.commit(async (tx) => {
      (await tx.doc(RhythmDoc)).pushes.push({ at: new Date(clock.now()).toISOString(), atomId: B.id, taskId: 424242 });
    }, BACKGROUND_CONTEXT);
    await daemon.workspace.session.commit(
      (tx) =>
        tx.createTask(
          MicroCheck,
          { threadKey: THREAD, atom: A, proactive: true, ttlMs: TTL },
          { ownership: { kind: "conversation" }, conversationId: daemon.workspace.rootConversationId },
        ),
      BACKGROUND_CONTEXT,
    );
    await clock.advance(0);
    await tick(daemon);

    expect(channel.texts()).toHaveLength(1);
    expect(logs).toContain(`${THREAD} 上还有一道题在等回答，这次推送作废`);
    // 学生的题还开着，别的触达记录没被动过
    expect((await daemon.workspace.threadRoutes())[THREAD]).toMatchObject({ taskId: mine?.taskId });
    const pushes = (await daemon.workspace.rhythm()).pushes;
    expect(pushes).toMatchObject([{ atomId: B.id, taskId: 424242 }]);
    expect(pushes[0]?.outcome).toBeUndefined();
  });

  it("不知道该发到哪时：学生第一次发来消息的会话，成为主动触达的去处", async () => {
    const { open, channel, clock, logs } = await fixture();
    const daemon = await open({ unknownHome: true });
    await daemon.workspace.setRhythm({ mode: "auto" });

    // 想推，但不知道发给谁：不推，也不留触达记录
    await clock.advance(0);
    await daemon.idle();
    await daemon.flush();
    expect(channel.sent).toEqual([]);
    expect((await daemon.workspace.rhythm()).pushes).toEqual([]);
    expect(logs.some((l) => l.includes("还不知道发到哪个会话"))).toBe(true);

    // 学生从单聊发来第一条消息
    await daemon.inbound({ id: "h1", threadKey: "feishu:chat:oc_me", text: "状态", home: true });
    expect((await daemon.workspace.rhythm()).homeThreadKey).toBe("feishu:chat:oc_me");
    expect(logs).toContain("记住主动触达的去处：feishu:chat:oc_me");

    await clock.advance(10 * MIN + 1);
    await daemon.idle();
    await daemon.flush();
    expect(channel.sent.at(-1)).toMatchObject({ threadKey: "feishu:chat:oc_me" });
    expect(channel.sent.at(-1)?.text).toContain("到期 A");
  });

  it("主动触达的模式值不认识：宁可什么都不做", async () => {
    const { open, channel, clock, logs } = await fixture();
    const daemon = await open();
    await daemon.workspace.session.commit(async (tx) => {
      (await tx.doc(RhythmDoc)).mode = "yolo" as RhythmValue["mode"];
    }, BACKGROUND_CONTEXT);
    await clock.advance(0);
    await tick(daemon);
    expect(channel.sent).toEqual([]);
    const rhythm = await daemon.workspace.rhythm();
    expect(rhythm.pushes).toEqual([]);
    expect(rhythm.observed).toEqual([]);
    expect(logs.some((l) => l.includes("不认识的主动触达模式"))).toBe(true);
  });

  it("auto 模式推的题被回答后：落证据、记为已回答", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    await daemon.workspace.setRhythm({ mode: "auto" });
    await clock.advance(0);
    await daemon.idle();
    await daemon.flush();
    await daemon.inbound(msg("a1", "对的"));
    expect(channel.texts().at(-1)).toContain("回答正确");
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "answered" }]);
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
  });
});

describe("daemon：发件箱投递", () => {
  function brokenChannel(channel: FakeChannel): { fix(): void } {
    const realSend = channel.send.bind(channel);
    let broken = true;
    channel.send = async (threadKey, m) => {
      if (broken) throw new Error("飞书接口 230001：invalid receive_id");
      await realSend(threadKey, m);
    };
    return { fix: () => (broken = false) };
  }

  it("送不出去的消息留着下次再送：不挡住后面的消息，不让调用方报错，也不跟着后面的消息立刻重试", async () => {
    const { open, channel, retry } = await fixture();
    const daemon = await open();
    const { fix } = brokenChannel(channel);

    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.sent).toEqual([]);
    expect(await outboxOf(daemon)).toMatchObject([{ kind: "ask", attempts: 1 }]);
    expect(retry.armed()).toBe(1);

    fix();
    await daemon.inbound(msg("m2", "计划"));
    // 后面的消息照送；送失败的那条在等自己的退避，没被捎带着重试
    expect(channel.texts()).toEqual([expect.stringContaining("今日计划")]);
    expect(await outboxOf(daemon)).toMatchObject([{ kind: "ask", attempts: 1 }]);

    // 重试定时器到点（拨过 5 秒的退避）：补送
    expect(await retry.fire()).toBe(5_000);
    expect(channel.texts()).toEqual([expect.stringContaining("今日计划"), expect.stringContaining("到期 A")]);
    expect(await outboxOf(daemon)).toEqual([]);
    expect(retry.armed()).toBe(0);
  });

  it("一直送不出去的题：越试越稀，到上限就放弃——话题解绑，触达记成「没送到」而不是「没理会」", async () => {
    const { open, channel, clock, logs, retry } = await fixture();
    const daemon = await open();
    await daemon.workspace.setRhythm({ mode: "auto" });
    const { fix } = brokenChannel(channel);
    await clock.advance(0);
    await tick(daemon);
    expect(await outboxOf(daemon)).toMatchObject([{ kind: "ask", attempts: 1 }]);
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });

    const delays: number[] = [];
    for (let attempt = 2; attempt < MAX_SEND_ATTEMPTS; attempt++) {
      delays.push((await retry.fire()) ?? -1);
      await daemon.idle();
      expect((await outboxOf(daemon))[0]).toMatchObject({ kind: "ask", attempts: attempt });
      expect(retry.armed()).toBe(1);
    }
    expect(delays).toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 300_000]);

    // 第 MAX_SEND_ATTEMPTS 次：放弃这条消息，那道题也不用再等回答了
    await retry.fire();
    await daemon.idle();
    expect(await outboxOf(daemon)).toEqual([]);
    expect(retry.armed()).toBe(0);
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "undelivered" }]);
    expect(logs.some((l) => l.includes(`连续 ${MAX_SEND_ATTEMPTS} 次送不出去`))).toBe(true);

    // 通道恢复后，学生自己要题不受影响
    fix();
    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toEqual([expect.stringContaining("到期 A")]);
  });

  it("题目没送到就到了时限：同样记成「没送到」，题目撤回、话题解绑", async () => {
    const { open, channel, clock } = await fixture();
    // 时限只有一分钟：退避重试还没用完，题就到时限了
    const daemon = await open({ ttlMs: MIN });
    await daemon.workspace.setRhythm({ mode: "auto" });
    brokenChannel(channel);
    await clock.advance(0);
    await tick(daemon);
    expect(await outboxOf(daemon)).toHaveLength(1);

    await clock.advance(MIN);
    await daemon.idle();
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "undelivered" }]);
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    expect(await outboxOf(daemon)).toEqual([]);
  });

  it("投递进行中又进来了消息：合上来的 flush 会再清一轮，不把新消息落下", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    let entered: () => void = () => {};
    let release: () => void = () => {};
    // 只有第一次发送会卡住
    channel.wait = () => {
      channel.wait = undefined;
      entered();
      return new Promise<void>((r) => {
        release = r;
      });
    };

    const first = daemon.inbound(msg("m1", "计划"));
    await new Promise<void>((r) => {
      entered = r;
    }); // 第一轮投递卡在通道上
    // 这时候 worker 又写了一条进发件箱（第一轮的快照里没有它），并且有人调了 flush
    await putOutbox(daemon, { id: "late", threadKey: THREAD, text: "后进来的", createdAt: "2026-11-23T00:00:00.000Z" });
    const joined = daemon.flush();
    release();
    await joined;
    await first;

    expect(channel.texts()).toEqual([expect.stringContaining("今日计划"), "后进来的"]);
    expect(await outboxOf(daemon)).toEqual([]);
  });
});

describe("daemon 与终端里的命令共用一个库（单写者代理）", () => {
  it("终端里学了习、记了证据：经单写者代理写入，daemon 立刻看到且之后记证据不撞号、不覆盖", async () => {
    const { open, channel, db } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("s0", "状态")); // daemon 先读过一遍证据链

    // 终端里的 learnloop study / check 经 openWritableWorkspace 转发到 daemon 唯一会话
    const cli = await openWritableWorkspace(db);
    const study = await cli.newConversation();
    await cli.appendEntry(study, "turn", [{ role: "user", content: "讲一下 A" }]);
    await cli.recordEvidence(A.id, "feynman", true, "终端里通过", "2026-10-15");
    await cli.close();
    expect((await daemon.workspace.mastery())[A.id]?.evidence.map((e) => e.note)).toEqual(["first", "终端里通过"]);

    // daemon 照常出题、判分：发的 id 不和终端里的会话撞，证据接在终端那条后面
    await daemon.inbound(msg("q1", "来一题"));
    expect(channel.texts().at(-1)).toContain("到期 A");
    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.texts().at(-1)).toContain("回答正确");

    const after = await openWritableWorkspace(db);
    expect((await after.mastery())[A.id]?.evidence.map((e) => e.note)).toEqual(["first", "终端里通过", "很好"]);
    await after.close();
  });

  it("daemon 启动时把 learnloop 自己的文档一次建齐", async () => {
    const { open, db } = await fixture();
    await open();
    const plain = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    expect((await plain.session.snapshot(RhythmDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(ThreadRouteDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(OutboxDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(UnjudgedDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(TutorDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(InterestDoc, BACKGROUND_CONTEXT))).toBeDefined();
    await plain.close();
  });

  it("同一个库同一时刻只能有一个 daemon：第二个起不来，并说清楚是谁占着", async () => {
    const { open } = await fixture();
    const first = await open();
    await expect(open()).rejects.toThrow(/另一个 daemon 正在用这个库/);
    await first.close();
    daemons.pop();
    await open(); // 第一个关掉之后就能起了
  });

  it("会话报废（存储层出了事）：说清楚原因、通知接线的一方，处理消息不留下没人接的异常", async () => {
    const { dir, db, channel, logs } = await fixture();
    // 存储层从某一刻起每次写入都出错：pi-durable 把这当作致命错误，会话随之报废
    let broken = false;
    const real = await openNodeSqliteStorage(db);
    const storage = new Proxy(real, {
      get(target, property) {
        if (property === "commit" && broken) {
          return async () => {
            throw new Error("disk I/O error");
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failed: unknown[] = [];
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      storage,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      onLog: (line) => logs.push(line),
      onSessionFailed: (error) => failed.push(error),
      overrides: {
        judge: stubJudge,
        chat: async (messages) => `答：${messages.at(-1)?.content ?? ""}`,
        assessor: async (text) => ({ intent: text.includes("学") ? "learn" : "chat", reason: "stub" }),
        ingest: async (url) => `已拆解 ${url}`,
      },
    });
    daemons.push(daemon);

    broken = true;
    await daemon.inbound(msg("m1", "计划"));
    // 只动发件箱的提交是延迟落盘的（pi-durable 最多压一秒）：存储层的错误要等它真的去写时才冒出来
    for (let i = 0; i < 200 && failed.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(failed).toHaveLength(1);
    expect(logs.some((l) => l.includes("daemon 的会话坏了") && l.includes("disk I/O error"))).toBe(true);
    await expect(daemon.inbound(msg("m2", "状态"))).resolves.toBeUndefined();
    expect(failed).toHaveLength(1);
  });
});

describe("daemon：重启之后", () => {
  it("睡着的检验与话题绑定都在：重启后回答照样判分落库", async () => {
    const { open, channel, clock } = await fixture();
    const first = await open();
    await first.workspace.setRhythm({ mode: "auto" });
    await clock.advance(0);
    await first.idle();
    await first.flush();
    expect(channel.texts()).toHaveLength(1);
    await first.close();
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    // 重启不会把同一道题再推一遍
    expect(channel.texts()).toHaveLength(1);
    await second.inbound(msg("a1", "对的"));
    expect(channel.texts().at(-1)).toContain("回答正确");
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect((await second.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "answered" }]);
  });

  it("daemon 跑过之后，普通的 Workspace 仍找得到同一个根会话", async () => {
    const { open, db } = await fixture();
    const first = await open();
    await first.inbound(msg("m1", "来一题"));
    await first.inbound(msg("m2", "对的"));
    await first.close();
    daemons.pop();
    // 不经 Harness，像 CLI 的 study / check 那样直接开一个普通会话
    const plain = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    expect((await plain.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    await plain.close();
  });

  it("没送出去的消息，重启后补送", async () => {
    const { db, channel, open } = await fixture();
    // 直接往发件箱里塞一条，模拟「写进去了、还没送就崩了」
    const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    await putOutbox({ workspace: ws } as Daemon, { id: "leftover", threadKey: THREAD, text: "上次没送出去的", createdAt: "2026-11-23T00:00:00.000Z" });
    await ws.close();

    await open();
    expect(channel.texts()).toEqual(["上次没送出去的"]);
  });

  it("答完题、重启之后说「讲解」：还记得刚才问的是哪道题", async () => {
    const { open, channel, clock, tutorOpenings } = await fixture();
    const first = await open();
    await first.inbound(msg("q1", "来一题"));
    await first.inbound(msg("a1", "我不太清楚"));
    await first.close();
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    await second.inbound(msg("s1", "讲解"));
    expect(tutorOpenings[0]?.opening.last).toEqual({ answer: "我不太清楚", verdict: "fail", feedback: "再想想" });
    expect(channel.sent.at(-1)?.card?.title).toBe("到期 A");
  });

  it("「计划」「状态」与发件箱时间戳严格走注入时钟（不偷用系统时钟）", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    await daemon.idle();

    // 假时钟起点是 2026-11-23T02:00:00Z（东八区 2026-11-23 10:00）
    await daemon.inbound(msg("p1", "计划"));
    expect(channel.texts().at(-1)).toContain("今日计划（2026-11-23）");

    // 拨到 2026-11-23T17:00:00Z（东八区 2026-11-24 01:00）：本地日期已跨零点，应显示 2026-11-24
    await clock.advance(15 * HOUR);
    await daemon.inbound(msg("p2", "计划"));
    expect(channel.texts().at(-1)).toContain("今日计划（2026-11-24）");
  });

  it("auto 模式下有题在等时：调度器静默让位，不污染 observed / shadow 影子日志", async () => {
    const { open, clock } = await fixture();
    const daemon = await open();
    await daemon.workspace.setRhythm({ mode: "auto" });
    await daemon.inbound(msg("q1", "来一题"));

    await clock.advance(0);
    await daemon.idle();

    const r = await daemon.workspace.rhythm();
    expect(r.observed).toEqual([]);
    expect(r.shadow).toEqual([]);
  });
});

describe("daemon：M11 文档异步摄取与手写推导图片 OCR", () => {
  it("文档消息：立刻回执、后台异步拆解并挂接既有图谱 deps，不阻塞其他话题", async () => {
    const dir = mkdtempSync(join(tmpdir(), "learnloop-daemon-doc-"));
    dirs.push(dir);
    const db = join(dir, "loop.sqlite");
    const clock = new FakeClock();
    const channel = new FakeChannel();

    let releaseParse!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });

    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      parseDocument: async (file) => {
        markStarted();
        await new Promise<void>((r) => {
          releaseParse = r;
        });
        return { filename: file.filename, text: "基于到期 A 推导注意力缩放因子。" };
      },
      overrides: {
        judge: stubJudge,
        chat: async (messages) => {
          const system = messages[0]?.content ?? "";
          // 确认正式原子图目录已注入提示词，允许候选 deps 挂接 ka/due-a
          expect(system).toContain("ka/due-a");
          return JSON.stringify([
            {
              id: "ka/ml-scaled-attn",
              title: "缩放点积注意力",
              kind: "derivation",
              deps: ["ka/due-a"],
              tags: ["ml"],
              estimateMin: 15,
              check: { type: "derivation", prompt: "推导为何除以 sqrt(d_k)" },
            },
          ]);
        },
        assessor: async () => ({ intent: "chat", reason: "stub" }),
      },
    });
    daemons.push(daemon);

    // 1. 发送文档：立即收到回执，inbound 立刻返回（不等 parseDocument）
    await daemon.inbound({
      id: "doc-1",
      threadKey: THREAD,
      text: "",
      file: { bytes: new Uint8Array([1, 2, 3]), filename: "notes.pdf", mimeType: "application/pdf" },
    });
    expect(channel.texts()).toEqual([expect.stringContaining("⏳ 已收到 notes.pdf，正在后台拆解")]);
    await started;

    // 2. 后台解析仍阻塞时，另一个话题的消息照常秒回
    await daemon.inbound({ id: "other-1", threadKey: "test:other", text: "状态" });
    expect(channel.sent.at(-1)).toMatchObject({ threadKey: "test:other", text: expect.stringContaining("2 原子") });

    // 3. 放行后台解析，等 idle 收尾：候选 YAML 已落盘且 deps 指向既有图谱 ka/due-a
    releaseParse();
    await daemon.idle();
    const finalReply = channel.sent.filter((s) => s.threadKey === THREAD).at(-1)?.text ?? "";
    expect(finalReply).toContain("已拆出 1 个候选原子");
    const match = /候选在 (.+\.yaml)/.exec(finalReply);
    expect(match?.[1]).toBeDefined();
    const yamlContent = readFileSync(match![1]!, "utf8");
    expect(yamlContent).toContain("ka/ml-scaled-attn");
    expect(yamlContent).toContain("ka/due-a");
  });

  it("fileError：友好提示且不中断话题或关闭进行中的检验", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound({ id: "fe-1", threadKey: THREAD, text: "", fileError: "文件超过大小上限" });
    expect(channel.texts().at(-1)).toContain("这个文件没能下载下来：文件超过大小上限");
    // 进行中的题目仍然开着
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
  });

  it("手写推导图片：OCR 转写后投递给进行中的 derivation 检验，触发三态判分与辩证卡片", async () => {
    const deriv = parseAtom({
      id: "ka/deriv-softmax",
      title: "Softmax 梯度推导",
      kind: "derivation",
      estimateMin: 5,
      check: { type: "derivation", prompt: "推导 Softmax + Cross-Entropy 对 logits 的梯度" },
    });
    const derivGraph = buildGraph([deriv]);
    const dir = mkdtempSync(join(tmpdir(), "learnloop-daemon-ocr-"));
    dirs.push(dir);
    const db = join(dir, "loop.sqlite");
    const clock = new FakeClock();
    const channel = new FakeChannel();

    let seenAnswer = "";
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph: derivGraph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      ocr: async () => ({ text: "dL/dz_i = p_i - y_i，步骤正确对", raw: "dL/dz_i = p_i - y_i", engine: "ocr" }),
      overrides: {
        judge: async (_q, _ref, answer) => {
          seenAnswer = answer;
          return { verdict: "pass", feedback: "**已掌握部分**：梯度推导完整。" };
        },
        chat: async () => "ok",
        assessor: async () => ({ intent: "chat", reason: "stub" }),
      },
    });
    daemons.push(daemon);

    await daemon.workspace.session.commit(
      (tx) =>
        tx.createTask(
          MicroCheck,
          { threadKey: THREAD, atom: deriv, proactive: false, ttlMs: TTL },
          { ownership: { kind: "conversation" }, conversationId: daemon.workspace.rootConversationId },
        ),
      BACKGROUND_CONTEXT,
    );
    await daemon.idle();
    await daemon.flush();
    expect(channel.texts().at(-1)).toContain("Softmax 梯度推导");

    await daemon.inbound({
      id: "img-1",
      threadKey: THREAD,
      text: "",
      image: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: "image/png", filename: "deriv.png" },
    });

    expect(seenAnswer).toContain("[手写推导识别]");
    expect(seenAnswer).toContain("dL/dz_i = p_i - y_i");
    expect(channel.texts().some((t) => t.includes("📷 [手写推导识别]"))).toBe(true);
    expect(channel.sent.at(-1)?.card?.title).toContain("回答正确");
    expect((await daemon.workspace.mastery())[deriv.id]?.evidence).toMatchObject([{ check: "derivation", passed: true }]);
  });

  it("图片 OCR 失败 / 返回空 / imageError：清晰提示学生且不关闭进行中的检验", async () => {
    const { dir, db, clock, channel } = await fixture();

    let ocrMode: "throw" | "empty" = "throw";
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: THREAD,
      ocr: async () => {
        if (ocrMode === "throw") throw new Error("OCR 503");
        return { text: "   ", raw: "", engine: "ocr" };
      },
      overrides: {
        judge: stubJudge,
        chat: async () => "ok",
        assessor: async () => ({ intent: "chat", reason: "stub" }),
      },
    });
    daemons.push(daemon);

    await daemon.inbound(msg("q1", "来一题"));
    const openAtom = (await daemon.workspace.threadRoutes())[THREAD]?.atomId;
    expect(openAtom).toBeDefined();

    // 1. imageError 不关题
    await daemon.inbound({ id: "ie-1", threadKey: THREAD, text: "", imageError: "下载超时" });
    expect(channel.texts().at(-1)).toContain("这张图片没能下载下来（下载超时）");
    expect(channel.texts().at(-1)).toContain("这道题还开着");
    expect((await daemon.workspace.threadRoutes())[THREAD]?.atomId).toBe(openAtom);

    // 2. OCR 抛错不关题
    await daemon.inbound({
      id: "ie-2",
      threadKey: THREAD,
      text: "",
      image: { bytes: new Uint8Array([1]), mimeType: "image/png" },
    });
    expect(channel.texts().at(-1)).toContain("这张图片没识别出来（OCR 503）");
    expect(channel.texts().at(-1)).toContain("这道题还开着");
    expect((await daemon.workspace.threadRoutes())[THREAD]?.atomId).toBe(openAtom);

    // 3. OCR 返回空白不关题
    ocrMode = "empty";
    await daemon.inbound({
      id: "ie-3",
      threadKey: THREAD,
      text: "",
      image: { bytes: new Uint8Array([1]), mimeType: "image/png" },
    });
    expect(channel.texts().at(-1)).toContain("这张图片里没有识别出文字或公式");
    expect(channel.texts().at(-1)).toContain("这道题还开着");
    expect((await daemon.workspace.threadRoutes())[THREAD]?.atomId).toBe(openAtom);

    // 4. 随后学生打字作答，题目正常判分通过
    await daemon.inbound(msg("a1", "对的答案"));
    expect(channel.texts().at(-1)).toContain("回答正确");
    expect((await daemon.workspace.threadRoutes())[THREAD]).toBeUndefined();
  });
});
