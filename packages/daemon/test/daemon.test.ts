import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { buildGraph, parseAtom } from "@learnloop/core";
import {
  AssessorFailDoc,
  DeadLetterDoc,
  InboundSeenDoc,
  OutboxDoc,
  RhythmDoc,
  ThreadRouteDoc,
  TutorDoc,
  UnjudgedDoc,
  Workspace,
  type OutboundCard,
  type OutboxItem,
  type RhythmValue,
  type SeenEntry,
} from "@learnloop/durable";
import type { JudgeResult, LlmConfig, LlmMessage, TutorOpening } from "@learnloop/agent";
import { openWritable } from "../../cli/src/shared.ts";
import { MAX_SEND_ATTEMPTS, SEND_TIMEOUT_MS, startDaemon, type Daemon, type DaemonDeps } from "../src/daemon.ts";
import type { Channel, InboundMessage } from "../src/channel.ts";
import { IGNORED_COOLDOWN_MS, SETTLE_GRACE_MS } from "../src/rhythm.ts";
import type { Assessor } from "../src/router.ts";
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
  readonly sent: { threadKey: string; text: string; id?: string; card?: OutboundCard }[] = [];
  /** 设了它：每次发送都先等它返回的 promise（模拟通道很慢） */
  wait: (() => Promise<void>) | undefined;
  async send(threadKey: string, msg: { text: string; id?: string; card?: OutboundCard }): Promise<void> {
    await this.wait?.();
    this.sent.push({ threadKey, text: msg.text, ...(msg.id === undefined ? {} : { id: msg.id }), ...(msg.card === undefined ? {} : { card: msg.card }) });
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
  /** voice：none = 没配语音识别；否则是转写桩。assessor：默认的意图桩之外可以按用例覆盖。
   *  storage：换一个存储层（比如在某次提交上出事的代理）；不传就开 db */
  open(opts?: {
    unknownHome?: boolean;
    ttlMs?: number;
    voice?: VoiceStub;
    assessor?: Assessor;
    storage?: Storage;
    /** 最后合进去的依赖覆盖（比如让陪学答疑停在半路） */
    overrides?: Partial<DaemonDeps>;
  }): Promise<Daemon>;
  /** 问答每次收到的消息（含 system） */
  chatInputs: readonly (readonly LlmMessage[])[];
  /** 陪学开场每次收到的：讲哪个原子、带着什么上下文 */
  tutorOpenings: readonly { readonly atom: string; readonly opening: TutorOpening }[];
  /** 陪学答疑每一轮收到的 */
  /** 陪学答疑每一轮收到的（history / summary 用来验证上下文有没有接上） */
  tutorFollowUps: readonly { readonly atom: string; readonly asked: string; readonly history: readonly LlmMessage[]; readonly summary?: string }[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-daemon-"));
  dirs.push(dir);
  const db = join(dir, "loop.sqlite");
  const clock = new FakeClock();
  const channel = new FakeChannel();
  const logs: string[] = [];
  const chatInputs: LlmMessage[][] = [];
  const tutorOpenings: { atom: string; opening: TutorOpening }[] = [];
  const tutorFollowUps: { atom: string; asked: string; history: LlmMessage[]; summary?: string }[] = [];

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

  const open = async (
    opts: { unknownHome?: boolean; ttlMs?: number; voice?: VoiceStub; assessor?: Assessor; storage?: Storage; overrides?: Partial<DaemonDeps> } = {},
  ): Promise<Daemon> => {
    const voice: VoiceStub = opts.voice ?? VOICE_STUB;
    const daemon = await startDaemon({
      db,
      ...(opts.storage === undefined ? {} : { storage: opts.storage }),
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
        assessor: opts.assessor ?? (async (text) => ({ intent: text.includes("学") ? "learn" : "chat", reason: "stub" })),
        ingest: async (url) => `已拆解 ${url}`,
        tutorOpening: async (atom, opening) => {
          tutorOpenings.push({ atom: atom.id, opening });
          return `讲解 ${atom.title}：核心思想是……`;
        },
        tutorFollowUp: async (atom, history, asked, _masteryLine, summary) => {
          tutorFollowUps.push({ atom: atom.id, asked, history: [...history], ...(summary === undefined ? {} : { summary }) });
          return `答疑 ${atom.title}：${asked}`;
        },
        ...(voice === "none" ? {} : { transcriber: voice }),
        ...opts.overrides,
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

/** 存储层代理：crash.on 开着时，命中 crash.match 的那次提交让进程「崩了」——会话随之报废，它之前的提交都已落盘。
 *  默认那次提交不执行（崩在效果落库之前）；after = true 时先落库再崩（崩在效果落库之后、处理走完之前）。 */
function crashingStorage(
  real: Storage,
  crash: { on: boolean; match: (batch: string) => boolean; after?: boolean },
): Storage {
  return new Proxy(real, {
    get(target, property) {
      if (property === "commit") {
        return async (...args: Parameters<Storage["commit"]>) => {
          if (crash.on && crash.match(JSON.stringify(args[0]))) {
            if (crash.after === true) await target.commit(...args);
            throw new Error("进程崩了");
          }
          return target.commit(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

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
    expect(channel.texts()[1]).toContain("✅ 答对了");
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
    expect(channel.texts().slice(1)).toEqual(["🎙️ 听到：对的回答", expect.stringContaining("✅ 答对了")]);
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
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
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
    expect(channel.texts().slice(0, 2)).toEqual(["🎙️ 听到：对的回答", "答：对的回答"]);

    expect(chatInputs).toHaveLength(2);
    const notes = (messages: readonly LlmMessage[]): string[] =>
      messages.filter((m) => m.role === "system").map((m) => m.content);
    expect(notes(chatInputs[0]!).some((c) => c.includes("语音"))).toBe(true);
    // 打字发来的不带这条说明
    expect(notes(chatInputs[1]!).some((c) => c.includes("语音"))).toBe(false);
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
    expect(channel.texts()).toEqual(["答：这是我的回答"]);
    expect(await daemon.workspace.threadRoutes()).toEqual({});

    await bindStale();
    await daemon.inbound(msg("m2", "停"));
    expect(channel.texts().at(-1)).toContain("这道题先放着");
    expect(await daemon.workspace.threadRoutes()).toEqual({});
  });

  it("链接交给摄取；其余交给问答", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "https://example.com/p/1"));
    await daemon.inbound(msg("m2", "哈希表为什么平均 O(1)"));
    expect(channel.texts()).toEqual(["已拆解 https://example.com/p/1", expect.stringContaining("答：哈希表为什么平均 O(1)")]);
  });

  it("评估器故障：降级为问答回复并留痕，不静默", async () => {
    const { open, channel } = await fixture();
    const daemon = await open({ assessor: async () => ({ intent: "chat", reason: "stub", degraded: "model_error" }) });
    await daemon.inbound(msg("m1", "哈希表为什么平均 O(1)"));
    // 学生照常收到 chat 的回复
    expect(channel.texts()).toEqual([expect.stringContaining("答：哈希表为什么平均 O(1)")]);
    // 留痕一条：什么时候、什么原因、说的是什么
    const fails = (await daemon.workspace.assessorFailures()).items;
    expect(fails).toHaveLength(1);
    expect(fails[0]).toMatchObject({ reason: "model_error" });
    expect(fails[0]?.text).toContain("哈希表为什么平均 O(1)");
    // status 里并入「丢信/留痕」那行的计数
    await daemon.inbound(msg("m2", "状态"));
    expect(channel.texts().at(-1)).toContain("丢信/留痕 1 条");
  });

  it("出题后的反问不当回答送去判分：不落证据、题继续等；真作答照常判分", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("f1", "你能给我个提示吗"));
    // 反问进了问答，mastery 没有新证据；话题绑定还在，题继续等
    expect(channel.texts().at(-1)).toBe("答：你能给我个提示吗");
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(1);
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });

    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(await daemon.workspace.threadRoutes()).toEqual({});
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
    expect(grade).toMatchObject({ tone: "fail", atomId: "ka/due-a", actions: [{ id: "study", primary: true }, { id: "again" }] });
    expect(grade?.title).not.toContain("未通过");
    expect(channel.texts().at(-1)).toContain("回「看讲解」或「再试一次」也行");

    await daemon.inbound(msg("s1", "那你能给我讲讲这一块吗？"));
    expect(tutorOpenings).toHaveLength(1);
    expect(tutorOpenings[0]?.atom).toBe("ka/due-a");
    expect(tutorOpenings[0]?.opening.last).toEqual({ answer: "我不太清楚", verdict: "fail", feedback: "再想想" });
    // 是一张讲解卡片，不是又一道题
    expect(channel.sent.at(-1)?.card).toMatchObject({ title: "📖 讲解：到期 A", tone: "neutral", actions: [{ id: "again", primary: true }] });
    expect(channel.texts().at(-1)).toContain("讲解 到期 A：核心思想是……");
    expect(await daemon.workspace.threadRoutes()).toEqual({});
  });

  it("答对了也是卡片：先能再来一题，也能再讲讲", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.sent.at(-1)?.card).toMatchObject({
      title: "✅ 答对了",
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
    expect(channel.texts().at(-1)).toBe("答疑 到期 A：那第二步是为什么？");

    // 评估器判成「想学」、又没点名别的知识点：还是这段陪学里的追问，不重新讲一遍
    await daemon.inbound(msg("f2", "我想学得更深一点"));
    expect(tutorFollowUps).toHaveLength(2);
    expect(tutorOpenings).toHaveLength(1);

    await daemon.inbound(msg("q2", "来一题"));
    expect(await daemon.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    // 出了题，这段陪学就结束了：之后的话按普通消息走
    await daemon.inbound(msg("a2", "停"));
    await daemon.inbound(msg("c1", "随便聊聊"));
    expect(channel.texts().at(-1)).toBe("答：随便聊聊");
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
    expect(channel.sent.at(-1)?.card?.note).toContain("刚才那道题已经收起来了");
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
    expect(channel.sent.at(-1)?.card?.title).toBe("📖 讲解：到期 A");
    // 换了话题之后，追问就归新的那块
    await daemon.inbound(msg("f1", "再展开说说"));
    expect(tutorFollowUps.at(-1)?.atom).toBe("ka/due-a");
    expect(channel.texts().at(-1)).toBe("答疑 到期 A：再展开说说");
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
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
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
    // 放弃的消息留了痕：丢信文档里对得上是哪道题、为什么、试了几次
    const pushes = (await daemon.workspace.rhythm()).pushes;
    const dead = (await daemon.workspace.deadLetters()).items;
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({
      kind: "ask",
      threadKey: THREAD,
      taskId: pushes[0]?.taskId,
      attempts: MAX_SEND_ATTEMPTS,
    });
    expect(dead[0]?.reason).toContain(`连续 ${MAX_SEND_ATTEMPTS} 次送不出去`);

    // 通道恢复后，学生自己要题不受影响
    fix();
    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toEqual([expect.stringContaining("到期 A")]);
    // status 里也看得到丢了信
    await daemon.inbound(msg("m9", "状态"));
    expect(channel.texts().at(-1)).toContain("丢信/留痕 1 条");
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

  it("发件箱里过期的题被撤回时也留痕（免打扰时段撤回同一条路径、原因各自不同）", async () => {
    const { open, clock } = await fixture();
    const daemon = await open();
    // 模拟「写进发件箱、一直没送出去、题目到时限了」：投递那一轮看到它已过期就撤回
    await putOutbox(daemon, {
      id: "ask:424242",
      threadKey: THREAD,
      text: "📖 到期 A\n\n讲清 A",
      createdAt: new Date(clock.now() - 2 * MIN).toISOString(),
      kind: "ask",
      taskId: 424242,
      expiresAt: clock.now() - 1,
    });
    await daemon.flush();
    expect(await outboxOf(daemon)).toEqual([]);
    const dead = (await daemon.workspace.deadLetters()).items;
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ kind: "ask", threadKey: THREAD, id: "ask:424242", taskId: 424242 });
    expect(dead[0]?.reason).toContain("题目已经过期");
  });

  it("同一条消息每次重试带着同一个幂等键：投递超时后通道真的送成了也不会重复落地（由通道按 uuid 去重）", async () => {
    const { open, channel, retry } = await fixture();
    const daemon = await open();
    const attempts: (string | undefined)[] = [];
    const realSend = channel.send.bind(channel);
    let broken = true;
    channel.send = async (threadKey, m) => {
      attempts.push(m.id);
      if (broken) throw new Error("飞书接口 502");
      await realSend(threadKey, m);
    };

    await daemon.inbound(msg("m1", "计划"));
    broken = false;
    expect(await retry.fire()).toBe(5_000);
    // 每次尝试（失败的那次与补送成功的那次）都是同一个 outbox id
    expect(attempts.length).toBe(2);
    expect(attempts.every((x) => x === attempts[0])).toBe(true);
    expect(attempts[0]).toContain("say:");
    expect(await outboxOf(daemon)).toEqual([]);
  });

  it("发送一直不返回：到超时就按失败重入队，不挡住后面的条目", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    let entered: () => void = () => {};
    // 只有第一次发送会卡住，并且永不返回（网络黑洞）
    channel.wait = () => {
      channel.wait = undefined;
      entered();
      return new Promise<void>(() => {});
    };
    const first = daemon.inbound(msg("m1", "计划"));
    await new Promise<void>((r) => {
      entered = r;
    }); // 第一轮投递卡在通道上
    await putOutbox(daemon, { id: "late", threadKey: THREAD, text: "后进来的", createdAt: "2026-11-23T00:00:00.000Z" });

    // 推进假时钟过发送上限：第一条按失败重入队（幂等键保证它后来真送成了也不重复落地）
    await clock.advance(SEND_TIMEOUT_MS + 1);
    await first;
    expect(channel.sent).toEqual([]);
    const stuck = (await outboxOf(daemon)).find((i) => i.id !== "late");
    expect(stuck).toMatchObject({ attempts: 1, retryAt: expect.any(Number) });

    // 后面的条目不被堵：再清一轮，「后进来的」送出去了
    await daemon.flush();
    expect(channel.texts()).toEqual(["后进来的"]);
    // 卡住的那条到自己的退避点后补送成功
    await clock.advance(5_000);
    await daemon.flush();
    expect(channel.texts()).toEqual(["后进来的", expect.stringContaining("今日计划")]);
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

describe("daemon 与终端里的命令共用一个库", () => {
  /** 让出事件循环：daemon 用完文档就丢（documentRetentionMs: 0），丢的动作在事件循环的空档里做 */
  const breathe = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  it("终端里学了习、记了证据：daemon 读到的是新的，它之后记的证据不盖掉终端里的", async () => {
    const { open, channel, db } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("s0", "状态")); // daemon 先读过一遍证据链

    // 终端里的 learnloop study / check 是另一个进程：新建学习对话、追加 entry（各占一个 id）、记证据
    const cli = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    const study = await cli.newConversation();
    await cli.appendEntry(study, "turn", [{ role: "user", content: "讲一下 A" }]);
    await cli.recordEvidence(A.id, "feynman", true, "终端里通过", "2026-10-15");
    await cli.close();
    await breathe();
    expect((await daemon.workspace.mastery())[A.id]?.evidence.map((e) => e.note)).toEqual(["first", "终端里通过"]);

    // daemon 照常出题、判分：发的 id 不和终端里的会话撞，证据接在终端那条后面
    await daemon.inbound(msg("q1", "来一题"));
    expect(channel.texts().at(-1)).toContain("到期 A");
    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");

    const after = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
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
    expect((await plain.session.snapshot(InboundSeenDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(DeadLetterDoc, BACKGROUND_CONTEXT))).toBeDefined();
    expect((await plain.session.snapshot(AssessorFailDoc, BACKGROUND_CONTEXT))).toBeDefined();
    await plain.close();
  });

  it("真正走 CLI 的 openWritable 与 daemon 交替写：不撞号、不互相盖、会话不报废", async () => {
    const { open, channel, db, dir } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("s0", "状态")); // daemon 先读过一遍证据链

    // 终端里 learnloop check：真正走 CLI 的 openWritable（与 daemon 同一套共用库的打开方式）
    const cli = await openWritable({ rest: [], atomsDir: dir, db, graph });
    await cli.recordEvidence(A.id, "feynman", true, "终端第一条", "2026-10-20");
    await cli.close();
    await breathe();

    // daemon 出题判分：发的 id 不和终端里的会话撞，证据接在终端那条后面
    await daemon.inbound(msg("q1", "来一题"));
    expect(channel.texts().at(-1)).toContain("到期 A");
    await daemon.inbound(msg("a1", "这是对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");

    // 终端里又学了一次（study：新建学习对话、追加 entry）并记了证据
    const again = await openWritable({ rest: [], atomsDir: dir, db, graph });
    const study = await again.newConversation();
    await again.appendEntry(study, "turn", [{ role: "user", content: "讲一下 B" }]);
    await again.recordEvidence(B.id, "quiz", false, "终端第二条", "2026-10-21");
    await again.close();
    await breathe();

    // daemon 再出一题、判分
    await daemon.inbound(msg("q2", "来一题"));
    await daemon.inbound(msg("a2", "对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");

    // 第三个全新 Workspace 读回：两边的证据都在、顺序正确、会话数正确
    const after = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    expect((await after.mastery())[A.id]?.evidence.map((e) => e.note)).toEqual(["first", "终端第一条", "很好"]);
    expect((await after.mastery())[B.id]?.evidence.map((e) => e.note)).toEqual(["wrong", "终端第二条", "很好"]);
    const raw = await openNodeSqliteStorage(db);
    expect((await raw.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT)).items).toHaveLength(2);
    await after.close();

    // 全程不抛、daemon 的会话没报废：正常关掉，结束时不是 failed
    await daemon.close();
    daemons.pop();
    await expect(daemon.workspace.session.closed).resolves.toMatchObject({ kind: "closed" });
  });

  it("同一个库同一时刻只能有一个 daemon：第二个起不来（报错说的是被另一个 daemon 挡了，不带 PID），第一个关掉之后就能起", async () => {
    // open() 不注入 storage：startDaemon 真的认领库旁边的锁、真的开业务库
    const { open } = await fixture();
    const first = await open();
    await expect(open()).rejects.toThrow("另一个 daemon 正在用这个库。一个库同一时刻只能有一个 daemon。");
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
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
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

  it("同一事件 id 重启后重投：不新建题、不重复判分；不同的事件 id 照常处理", async () => {
    const { open, channel, clock } = await fixture();
    const first = await open();
    await first.inbound(msg("m1", "来一题"));
    await first.inbound(msg("m2", "这是对的回答"));
    expect(channel.texts()).toHaveLength(2);
    await first.close();
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    // 重投「来一题」的同一事件 id：不再走一遍 Router，不新建题
    await second.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toHaveLength(2);
    expect(await second.workspace.threadRoutes()).toEqual({});
    // 重投「回答」的同一事件 id：不重复判分，证据条数不变
    await second.inbound(msg("m2", "这是对的回答"));
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(channel.texts()).toHaveLength(2);
    // 不同的事件 id 照常处理
    await second.inbound(msg("m3", "状态"));
    expect(channel.texts()).toHaveLength(3);
    expect(channel.texts().at(-1)).toContain("到期复习");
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
    expect(channel.sent.at(-1)?.card?.title).toBe("📖 讲解：到期 A");
  });

  it("陪学进行中重启：追问仍接原话题，收到的 history 带着重启前的对话", async () => {
    const { open, channel, clock, tutorOpenings, tutorFollowUps } = await fixture();
    const first = await open();
    await first.inbound(msg("q1", "来一题"));
    await first.inbound(msg("a1", "我不太清楚"));
    await first.inbound(msg("s1", "讲解"));
    await first.inbound(msg("f1", "那第二步是为什么？"));
    // 重启前：追问收到的 history 带着开场那两轮
    expect(tutorFollowUps.at(-1)?.history.some((m) => m.role === "assistant" && m.content.includes("讲解 到期 A"))).toBe(true);

    await first.close();
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    await second.inbound(msg("f2", "再展开说说"));
    // 重启后：没有重新开讲，还是原原子；history 里带着重启前的对话
    expect(tutorOpenings).toHaveLength(1);
    const last = tutorFollowUps.at(-1)!;
    expect(last.atom).toBe("ka/due-a");
    expect(last.asked).toBe("再展开说说");
    expect(last.history.some((m) => m.role === "user" && m.content.includes("那第二步是为什么？"))).toBe(true);
    expect(last.history.some((m) => m.role === "assistant" && m.content.includes("讲解 到期 A"))).toBe(true);
    expect(channel.texts().at(-1)).toBe("答疑 到期 A：再展开说说");
  });

  it("陪学追问的 history、回复、标 done 同一次提交：刚落库就崩 → 重启重投，不重复追加历史、回复只发一次", async () => {
    const { open, channel, clock, db, logs, tutorOpenings, tutorFollowUps } = await fixture();
    // 「落了库才崩」：提交落盘了、进程在得知成功之前死掉——重投进来重放的就是这个窗口。
    // TutorDoc 的更新提交里认不出文档 kind（只有数字 id 和 delta ops），靠追问原文认出这次提交
    const crash = { on: false, after: true, match: (batch: string) => batch.includes("那第二步是为什么？") };
    const first = await open({ storage: crashingStorage(await openNodeSqliteStorage(db), crash) });
    await first.inbound(msg("q1", "来一题"));
    await first.inbound(msg("a1", "我不太清楚"));
    await first.inbound(msg("s1", "讲解"));
    expect(tutorOpenings).toHaveLength(1);
    expect((await first.workspace.tutorMemory())[THREAD]?.session?.history).toHaveLength(2);

    // 追问的这一轮（history 落库、回复入箱、标 done）刚落库就崩：效果都在，进程没等到回执
    crash.on = true;
    await first.inbound(msg("f1", "那第二步是为什么？"));
    expect(logs.some((l) => l.includes("进程崩了"))).toBe(true);
    await first.close().catch(() => {});
    daemons.pop();
    clock.clear();

    // 重启：崩溃前那条回复还在发件箱里，启动补送——只送这一次
    const second = await open();
    await second.idle();
    expect(channel.texts().filter((t) => t.includes("答疑"))).toEqual(["答疑 到期 A：那第二步是为什么？"]);

    // 飞书重投同一条事件：三样效果已经一起落库（done），直接丢弃——导师不再跑一轮，history 不重复追加
    await second.inbound(msg("f1", "那第二步是为什么？"));
    expect(tutorFollowUps).toHaveLength(1);
    const memory = (await second.workspace.tutorMemory())[THREAD];
    // 开场两轮 + 这一次的问与答
    expect(memory?.session?.history).toHaveLength(4);
    expect(channel.texts().filter((t) => t.includes("答疑"))).toHaveLength(1);
    const entry = (
      (await second.workspace.session.snapshot(InboundSeenDoc, BACKGROUND_CONTEXT)) ?? { items: [] as SeenEntry[] }
    ).items.find((e) => e.id === "f1");
    expect(entry).toMatchObject({ status: "done" });
  });

  it("崩溃在答案信号提交之前 → 重启 → 话题上换了新题：重投的旧答案只投原题，不改投到新题", async () => {
    const { open, channel, clock, db, logs } = await fixture();
    const crash = { on: false, match: (batch: string) => batch.includes("learnloop.student-answer") };
    const first = await open({ storage: crashingStorage(await openNodeSqliteStorage(db), crash) });
    await first.inbound(msg("q1", "来一题"));
    expect(channel.texts()).toHaveLength(1);

    // 学生答了，但「把回答投给那道题」的那次提交没执行（进程在这一刻崩了）：
    // 判分还没发生，路由仍指着第一题，这条事件的去重记录还是 pending
    crash.on = true;
    await first.inbound(msg("a1", "这是对的回答"));
    expect(logs.some((l) => l.includes("进程崩了"))).toBe(true);
    await first.close().catch(() => {});
    daemons.pop();
    clock.clear();

    // 把 A 的到期推到将来（题过期没答不会推它的复习日期，不推的话第二道题还是 A）：
    // 第二道题落在另一个原子 B 上，才看得出「旧答案没有写进新题的原子」
    const push = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    await push.recordEvidence(A.id, "feynman", true, "again", new Date().toISOString().slice(0, 10));
    await push.close();

    // 判分器只在第二段里数：第一段崩在判分之前，本来就不该判
    let judged = 0;
    const countingJudge = async (q: string, ref: string, answer: string) => {
      judged += 1;
      return stubJudge(q, ref, answer);
    };

    // 重启：第一题还开着，拨过 TTL 让它按「没人答」了结
    const second = await open({ overrides: { judge: countingJudge } });
    await second.idle();
    expect(await second.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    await clock.advance(TTL + MIN);
    await second.idle();
    await second.flush();
    expect(await second.workspace.threadRoutes()).toEqual({});
    expect(judged).toBe(0);

    // 「来一题」出第二道题：另一个原子、另一个 taskId
    await second.inbound(msg("q2", "来一题"));
    const routes = await second.workspace.threadRoutes();
    expect(routes).toMatchObject({ [THREAD]: { atomId: "ka/learn-b" } });
    const newTaskId = routes[THREAD]!.taskId;
    const evidenceBefore = (await second.workspace.mastery())["ka/learn-b"]?.evidence ?? [];

    // 飞书重投同一条旧事件：上一次绑的是第一题（已经了结）——只投原题，不碰新题
    await second.inbound(msg("a1", "这是对的回答"));
    expect((await second.workspace.mastery())["ka/learn-b"]?.evidence ?? []).toHaveLength(evidenceBefore.length);
    expect(await second.workspace.threadRoutes()).toMatchObject({ [THREAD]: { taskId: newTaskId } });
    expect(judged).toBe(0);
    expect(channel.texts().at(-1)).toContain("已经收");
    const entry = (
      (await second.workspace.session.snapshot(InboundSeenDoc, BACKGROUND_CONTEXT)) ?? { items: [] as SeenEntry[] }
    ).items.find((e) => e.id === "a1");
    expect(entry).toMatchObject({ status: "done" });
    expect(entry?.taskId).toBeDefined();
    expect(entry?.taskId).not.toBe(newTaskId);

    // 再答新题（新的事件 id）：照常判分落库
    await second.inbound(msg("a2", "对的回答"));
    expect(judged).toBe(1);
    expect((await second.workspace.mastery())["ka/learn-b"]?.evidence ?? []).toHaveLength(evidenceBefore.length + 1);
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
  });
});

describe("daemon：入站去重是两段式的（登记 → 处理 → 标 done）", () => {
  const seenOf = async (daemon: Daemon): Promise<SeenEntry[]> =>
    ((await daemon.workspace.session.snapshot(InboundSeenDoc, BACKGROUND_CONTEXT)) ?? { items: [] }).items;

  /** 模拟「效果已经落库、去重记录还没标成 done 就崩了」：把这条记录拨回 pending。 */
  const crashBeforeDone = (daemon: Daemon, id: string): Promise<unknown> =>
    daemon.workspace.session.commit(async (tx) => {
      const entry = (await tx.doc(InboundSeenDoc)).items.find((e) => e.id === id);
      if (entry !== undefined) entry.status = "pending";
    }, BACKGROUND_CONTEXT);

  const reopen = async (daemon: Daemon): Promise<void> => {
    await daemon.close();
    daemons.pop();
  };

  it("登记之后、回答投出去之前崩了：重启后重投同一事件，回答不丢——恰好记一条证据、只回一次", async () => {
    const { open, channel, clock, db, logs } = await fixture();
    const crash = { on: false, match: (batch: string) => batch.includes("learnloop.student-answer") };
    const first = await open({ storage: crashingStorage(await openNodeSqliteStorage(db), crash) });
    await first.inbound(msg("q1", "来一题"));
    expect(channel.texts()).toHaveLength(1);

    // 学生答了，但「把回答投给那道题」的那次提交没执行（进程在这一刻崩了）：登记已经落盘，回答没有
    crash.on = true;
    await first.inbound(msg("a1", "这是对的回答"));
    expect(logs.some((l) => l.includes("进程崩了"))).toBe(true);
    await first.close().catch(() => {});
    daemons.pop();
    clock.clear();
    const after = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    expect((await after.mastery())["ka/due-a"]?.evidence).toHaveLength(1);
    expect(await after.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    await after.close();
    expect(channel.texts()).toHaveLength(1);

    // 重启，飞书把同一事件重投进来：重新处理，不丢
    const second = await open();
    await second.idle();
    await second.inbound(msg("a1", "这是对的回答"));
    expect(channel.texts().filter((t) => t.includes("✅ 答对了"))).toHaveLength(1);
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(await second.workspace.threadRoutes()).toEqual({});
    expect((await seenOf(second)).find((e) => e.id === "a1")).toMatchObject({ status: "done" });

    // 处理完之后再重投（同进程）：丢弃，证据数不变、没有第二次回复
    await second.inbound(msg("a1", "这是对的回答"));
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(channel.texts()).toHaveLength(2);
    await reopen(second);

    // 重启后重投：同样丢弃
    const third = await open();
    await third.idle();
    await third.inbound(msg("a1", "这是对的回答"));
    expect((await third.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
    expect(channel.texts()).toHaveLength(2);
  });

  it("旧库的去重记录（只有 id、没有状态字段）读进来当作处理过：不重放历史，也不报错", async () => {
    const { open, channel, db } = await fixture();
    // 升级之前的版本写下的记录：只有 id 和时刻
    const old = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    await old.session.commit(async (tx) => {
      (await tx.doc(InboundSeenDoc)).items.push({ id: "m1", at: "2026-11-01T00:00:00.000Z" });
    }, BACKGROUND_CONTEXT);
    await old.close();

    const daemon = await open();
    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.texts()).toEqual([]);
    expect(await daemon.workspace.threadRoutes()).toEqual({});
    // 没见过的照常处理
    await daemon.inbound(msg("m2", "来一题"));
    expect(channel.texts()).toHaveLength(1);
    expect((await seenOf(daemon)).map((e) => [e.id, e.status])).toEqual([
      ["m1", undefined],
      ["m2", "done"],
    ]);
  });

  it("回复已经发出去、去重记录还没标成 done 就崩了：重启后重投，不重复回复", async () => {
    const { open, channel, clock } = await fixture();
    const first = await open();
    await first.inbound(msg("m1", "计划"));
    expect(channel.texts()).toEqual([expect.stringContaining("今日计划")]);
    await crashBeforeDone(first, "m1");
    await reopen(first);
    clock.clear();

    const second = await open();
    await second.inbound(msg("m1", "计划"));
    expect(channel.texts()).toHaveLength(1);
    expect(await seenOf(second)).toMatchObject([{ id: "m1", status: "done" }]);
    // 只挡重投的那一条：新的照常回
    await second.inbound(msg("m2", "计划"));
    expect(channel.texts()).toHaveLength(2);
  });

  it("重新处理时只挡「上次发过的一字不差的那条」：内容不同的回复（比如这次才答上来）照常发", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("v1", "问题一"));
    expect(channel.texts()).toEqual(["答：问题一"]);
    expect(await seenOf(daemon)).toMatchObject([{ id: "v1", status: "done", replies: [expect.stringMatching(/^[0-9a-f]{40}$/)] }]);

    // 上次发过的是「问题一」的回答；重投进来重新处理，这次要发的是另一条回复：不能被挡
    await crashBeforeDone(daemon, "v1");
    await daemon.inbound(msg("v1", "问题二"));
    expect(channel.texts()).toEqual(["答：问题一", "答：问题二"]);

    // 一字不差的才挡：上次已经发过「问题一」的回答，不再发第二遍
    await crashBeforeDone(daemon, "v1");
    await daemon.inbound(msg("v1", "问题一"));
    expect(channel.texts()).toEqual(["答：问题一", "答：问题二"]);
    expect(await seenOf(daemon)).toMatchObject([{ id: "v1", status: "done" }]);
  });

  it("回复还在发件箱里没送出去时重投：不重复放第二条，通道恢复后只送一次", async () => {
    const { open, channel, retry } = await fixture();
    const daemon = await open();
    let broken = true;
    const realSend = channel.send.bind(channel);
    channel.send = async (threadKey, m) => {
      if (broken) throw new Error("飞书接口 502");
      await realSend(threadKey, m);
    };
    await daemon.inbound(msg("m1", "计划"));
    expect(await outboxOf(daemon)).toHaveLength(1);
    await crashBeforeDone(daemon, "m1");

    await daemon.inbound(msg("m1", "计划"));
    expect(await outboxOf(daemon)).toHaveLength(1);

    broken = false;
    await retry.fire();
    expect(channel.texts()).toEqual([expect.stringContaining("今日计划")]);
    expect(await outboxOf(daemon)).toEqual([]);
  });

  it("回答信号刚落库就崩了（还没开始判）：重启后题照常判分，重投不再处理——证据不多不少、不重复回复", async () => {
    const { open, channel, clock, db, logs } = await fixture();
    // 信号与「这条事件处理完了」要是同一次提交：它落库之后进程崩了，两样都在，重投进来是 done
    const crash = { on: false, after: true, match: (batch: string) => batch.includes("learnloop.student-answer") };
    const first = await open({ storage: crashingStorage(await openNodeSqliteStorage(db), crash) });
    await first.inbound(msg("q1", "来一题"));
    crash.on = true;
    await first.inbound(msg("a1", "这是对的回答"));
    expect(logs.some((l) => l.includes("进程崩了"))).toBe(true);
    await first.close().catch(() => {});
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    // 那道题从检查点续跑：判分、回复
    expect(channel.texts()).toHaveLength(2);
    expect(channel.texts()[1]).toContain("✅ 答对了");
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);

    // 重投同一事件：处理过了，丢弃——不会把这份回答当成新消息再路由一遍
    await second.inbound(msg("a1", "这是对的回答"));
    expect(channel.texts()).toHaveLength(2);
    expect((await second.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
  });

  it("建题的那次提交刚落库就崩了：重启后题照常发出，重投「来一题」不再建一道", async () => {
    const { open, channel, clock, db, logs } = await fixture();
    const crash = { on: false, after: true, match: (batch: string) => batch.includes("learnloop.micro-check") };
    const first = await open({ storage: crashingStorage(await openNodeSqliteStorage(db), crash) });
    crash.on = true;
    await first.inbound(msg("q1", "来一题"));
    expect(logs.some((l) => l.includes("进程崩了"))).toBe(true);
    await first.close().catch(() => {});
    daemons.pop();
    clock.clear();

    const second = await open();
    await second.idle();
    expect(channel.texts()).toHaveLength(1);

    // 重投同一事件：处理过了（与建题同一次提交），丢弃
    await second.inbound(msg("q1", "来一题"));
    expect(channel.texts()).toHaveLength(1);
    expect(await second.workspace.threadRoutes()).toMatchObject({ [THREAD]: { atomId: "ka/due-a" } });
    await second.inbound(msg("a1", "对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
  });
});

describe("daemon：陪学与调度器交叠", () => {
  it("导师还在回话时调度器出了新题：新题保留、旧陪学不盖上去；重启后也不复活", async () => {
    const { open, channel, clock, tutorOpenings } = await fixture();
    // 导师这次回话停在半路：等调度器出了题再放行
    let followUps = 0;
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const inTurn = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const daemon = await open({
      overrides: {
        tutorFollowUp: async (atom, history, asked, _masteryLine, summary) => {
          void [history, summary];
          followUps += 1;
          entered();
          await gate;
          return `答疑 ${atom.title}：${asked}`;
        },
      },
    });
    // 调度器（observe）记完一次影子决策后睡到影子题超时；那之后切 auto，它一醒就会推
    await clock.advance(0);
    await daemon.idle();
    await daemon.workspace.setRhythm({ mode: "auto" });
    const wakeAt = clock.now() + TTL + SETTLE_GRACE_MS;

    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));
    await daemon.inbound(msg("s1", "讲解"));
    expect(tutorOpenings).toHaveLength(1);
    expect((await daemon.workspace.tutorMemory())[THREAD]?.session).toBeDefined();

    // 学生追问，导师还在回话（停在半路）
    const turn = daemon.inbound(msg("f1", "那第二步是为什么？"));
    await inTurn;

    // 这时调度器醒了，出一道新题
    await clock.advanceTo(wakeAt + 1);
    await daemon.idle();
    await daemon.flush();
    const fresh = (await daemon.workspace.threadRoutes())[THREAD];
    expect(fresh).toMatchObject({ atomId: "ka/due-a" });
    const askedAfter = (await daemon.workspace.tutorMemory())[THREAD]?.askedAt;
    expect(askedAfter).toBeDefined();
    expect((await daemon.workspace.tutorMemory())[THREAD]?.session).toBeUndefined();
    expect(channel.texts().at(-1)).toContain("到期 A");

    // 导师回话到了：这段旧陪学已经过去，不写回去
    release();
    await turn;
    const memory = (await daemon.workspace.tutorMemory())[THREAD];
    expect(memory).toMatchObject({ atomId: "ka/due-a", askedAt: askedAfter });
    expect(memory?.session).toBeUndefined();
    // 新题还在等着
    expect((await daemon.workspace.threadRoutes())[THREAD]?.taskId).toBe(fresh?.taskId);
    expect(channel.texts().at(-1)).toBe("答疑 到期 A：那第二步是为什么？");

    // 重启：旧陪学不复活
    await daemon.close();
    daemons.pop();
    clock.clear();
    const second = await open();
    await second.idle();
    expect((await second.workspace.tutorMemory())[THREAD]).toEqual(memory);
    await second.inbound(msg("a2", "这是对的"));
    expect(channel.texts().at(-1)).toContain("✅ 答对了");
    // 新题答完之后随便聊一句：走的是普通问答，不是陪学答疑
    await second.inbound(msg("c1", "随便聊聊"));
    expect(channel.texts().at(-1)).toBe("答：随便聊聊");
    expect(followUps).toBe(1);
  });

  it("陪学开场之后同一毫秒出了新题：时间戳比不出先后，旧陪学不盖上去", async () => {
    const { open, channel, clock } = await fixture();
    // 导师这次回话停在半路：等新题落库再放行
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const inTurn = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const daemon = await open({
      overrides: {
        tutorFollowUp: async (atom, history, asked, _masteryLine, summary) => {
          void [atom, history, summary];
          entered();
          await gate;
          return `答疑：${asked}`;
        },
      },
    });
    // 调度器（observe）记完一次影子决策后睡到未来，不再干扰这一段
    await clock.advance(0);
    await daemon.idle();

    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));
    await daemon.inbound(msg("s1", "讲解"));
    expect((await daemon.workspace.tutorMemory())[THREAD]?.session).toBeDefined();

    // 学生追问，导师还在回话（停在半路）
    const turn = daemon.inbound(msg("f1", "那第二步是为什么？"));
    await inTurn;

    // 同一毫秒出了一道新题（时钟一步都没走：commitAsked 的 askedAt 与陪学的 startedAt 是同一个值）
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
    await daemon.idle();
    await daemon.flush();
    const fresh = (await daemon.workspace.threadRoutes())[THREAD];
    expect(fresh).toMatchObject({ atomId: "ka/due-a" });
    expect((await daemon.workspace.tutorMemory())[THREAD]?.session).toBeUndefined();

    // 导师回话到了：这段旧陪学在时间上分不出先后，但 taskId 分得出——不写回去
    release();
    await turn;
    const memory = (await daemon.workspace.tutorMemory())[THREAD];
    expect(memory?.session).toBeUndefined();
    expect(memory?.taskId).toBe(fresh?.taskId);
    expect((await daemon.workspace.threadRoutes())[THREAD]?.taskId).toBe(fresh?.taskId);
    expect(channel.texts().at(-1)).toBe("答疑：那第二步是为什么？");
  });

  it("陪学开场还在半路时调度器出了新题：开场卡片照常发，旧陪学不盖到新题上", async () => {
    const { open, channel, clock } = await fixture();
    // 导师的开场停在半路：等调度器出了题再放行
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const inOpening = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const daemon = await open({
      overrides: {
        tutorOpening: async (atom, opening) => {
          void [atom, opening];
          entered();
          await gate;
          return "讲解：核心思想是……";
        },
      },
    });
    await clock.advance(0);
    await daemon.idle();
    await daemon.workspace.setRhythm({ mode: "auto" });
    const wakeAt = clock.now() + TTL + SETTLE_GRACE_MS;

    await daemon.inbound(msg("q1", "来一题"));
    await daemon.inbound(msg("a1", "我不太清楚"));
    // 学生要讲解，开场停在半路
    const opening = daemon.inbound(msg("s1", "讲解"));
    await inOpening;

    // 这时调度器醒了，出一道新题
    await clock.advanceTo(wakeAt + 1);
    await daemon.idle();
    await daemon.flush();
    const fresh = (await daemon.workspace.threadRoutes())[THREAD];
    expect(fresh).toMatchObject({ atomId: "ka/due-a" });
    expect(channel.texts().at(-1)).toContain("到期 A");

    // 放行开场：卡片照常发；陪学开始于出题之后（时间戳又撞在同一毫秒），不写回去
    release();
    await opening;
    expect(channel.texts().at(-1)).toContain("讲解：核心思想");
    expect((await daemon.workspace.threadRoutes())[THREAD]?.taskId).toBe(fresh?.taskId);
    const memory = (await daemon.workspace.tutorMemory())[THREAD];
    expect(memory?.session).toBeUndefined();
    expect(memory?.taskId).toBe(fresh?.taskId);
  });
});
