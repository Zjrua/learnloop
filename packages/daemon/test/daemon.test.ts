import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { buildGraph, parseAtom } from "@learnloop/core";
import { OutboxDoc, Workspace } from "@learnloop/durable";
import type { JudgeResult, LlmConfig } from "@learnloop/agent";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { Channel, InboundMessage } from "../src/channel.ts";
import { IGNORED_COOLDOWN_MS } from "../src/rhythm.ts";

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
  readonly sent: { threadKey: string; text: string }[] = [];
  async send(threadKey: string, msg: { text: string }): Promise<void> {
    this.sent.push({ threadKey, text: msg.text });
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
  /** unknownHome：像没配 chat_id 的飞书通道那样，启动时还不知道主动触达发到哪 */
  open(opts?: { unknownHome?: boolean }): Promise<Daemon>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-daemon-"));
  dirs.push(dir);
  const db = join(dir, "loop.sqlite");
  const clock = new FakeClock();
  const channel = new FakeChannel();
  const logs: string[] = [];

  // 先用普通的 Workspace 铺一个「A 已掌握且到期、B 学过没通过」的库
  const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
  await ws.recordEvidence(A.id, "feynman", true, "first", "2026-10-01");
  await ws.setState(A.id, "done");
  await ws.recordEvidence(B.id, "quiz", false, "wrong", "2026-11-10");
  // 免打扰时段挪到离当前钟点很远的小时，测试不依赖机器时区
  const hour = new Date(clock.now()).getHours();
  await ws.setRhythm({ quietHours: { start: (hour + 3) % 24, end: (hour + 4) % 24 } });
  await ws.close();

  const open = async (opts: { unknownHome?: boolean } = {}): Promise<Daemon> => {
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      ttlMs: TTL,
      defaultThreadKey: opts.unknownHome ? "" : THREAD,
      onLog: (line) => logs.push(line),
      overrides: {
        judge: stubJudge,
        chat: async (messages) => `答：${messages.at(-1)?.content ?? ""}`,
        assessor: async (text) => ({ intent: text.includes("学") ? "learn" : "chat", reason: "stub" }),
        ingest: async (url) => `已拆解 ${url}`,
        transcriber: async () => "对的回答",
      },
    });
    daemons.push(daemon);
    return daemon;
  };
  return { dir, db, clock, channel, logs, open };
}

const msg = (id: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({ id, threadKey: THREAD, text, ...extra });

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
    expect(channel.texts()[1]).toContain("✅ 通过");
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
    await daemon.inbound(msg("m2", "", { audio: { bytes: new Uint8Array([1]), filename: "a.ogg" } }));
    expect(channel.texts().slice(1)).toEqual(["🎙️ 听到：对的回答", expect.stringContaining("✅ 通过")]);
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

  it("链接交给摄取；其余交给问答", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    await daemon.inbound(msg("m1", "https://example.com/p/1"));
    await daemon.inbound(msg("m2", "哈希表为什么平均 O(1)"));
    expect(channel.texts()).toEqual(["已拆解 https://example.com/p/1", expect.stringContaining("答：哈希表为什么平均 O(1)")]);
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

  it("通道送不出去的消息留在发件箱里下次再送，不挡住后面的消息，也不让调用方报错", async () => {
    const { open, channel } = await fixture();
    const daemon = await open();
    const realSend = channel.send.bind(channel);
    let broken = true;
    channel.send = async (threadKey, msg) => {
      if (broken) throw new Error("飞书接口 230001：invalid receive_id");
      await realSend(threadKey, msg);
    };

    await daemon.inbound(msg("m1", "来一题"));
    expect(channel.sent).toEqual([]);
    const pending = async () =>
      ((await daemon.workspace.session.snapshot(OutboxDoc, BACKGROUND_CONTEXT)) ?? { items: [] }).items.length;
    expect(await pending()).toBe(1);

    broken = false;
    await daemon.inbound(msg("m2", "计划"));
    expect(channel.texts()).toEqual([expect.stringContaining("到期 A"), expect.stringContaining("今日计划")]);
    expect(await pending()).toBe(0);
  });

  it("auto 模式推的题被回答后：落证据、记为已回答", async () => {
    const { open, channel, clock } = await fixture();
    const daemon = await open();
    await daemon.workspace.setRhythm({ mode: "auto" });
    await clock.advance(0);
    await daemon.idle();
    await daemon.flush();
    await daemon.inbound(msg("a1", "对的"));
    expect(channel.texts().at(-1)).toContain("✅ 通过");
    expect((await daemon.workspace.rhythm()).pushes).toMatchObject([{ atomId: "ka/due-a", outcome: "answered" }]);
    expect((await daemon.workspace.mastery())["ka/due-a"]?.evidence).toHaveLength(2);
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
    expect(channel.texts().at(-1)).toContain("✅ 通过");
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
    const { dir, db, clock, channel, open } = await fixture();
    // 直接往发件箱里塞一条，模拟「写进去了、还没送就崩了」
    const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    await ws.session.commit(async (tx) => {
      (await tx.doc(OutboxDoc)).items.push({ id: "leftover", threadKey: THREAD, text: "上次没送出去的", createdAt: "2026-11-23T00:00:00.000Z" });
    }, BACKGROUND_CONTEXT);
    await ws.close();
    void dir;

    await open();
    expect(channel.texts()).toEqual(["上次没送出去的"]);
  });
});
