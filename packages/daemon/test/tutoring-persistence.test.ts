import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { buildGraph, deriveStates, parseAtom } from "@learnloop/core";
import { TutorDoc, Workspace, type OutboundCard } from "@learnloop/durable";
import { planFragment, type JudgeResult, type LlmConfig, type LlmMessage } from "@learnloop/agent";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { Channel, InboundMessage } from "../src/channel.ts";

const START = Date.parse("2026-11-23T02:00:00.000Z");
const HOUR = 3_600_000;
const THREAD = "test:tutor";
const LLM: LlmConfig = { baseUrl: "http://unused", apiKey: "unused", model: "unused" };

const A = parseAtom({
  id: "ka/due-ml",
  title: "反向传播",
  kind: "concept",
  tags: ["ml", "backprop"],
  check: { type: "feynman", prompt: "讲清反向传播" },
});
const B = parseAtom({
  id: "ka/learn-agent",
  title: "工具调用协议",
  kind: "concept",
  tags: ["agent", "tool-call"],
  check: { type: "quiz", prompt: "tool_calls 怎么工作", answer: "JSON schema" },
});
const C = parseAtom({
  id: "ka/ready-eval",
  title: "评测基线",
  kind: "concept",
  tags: ["eval", "baseline"],
  estimateMin: 5,
  check: { type: "quiz", prompt: "什么是基线", answer: "对照组" },
});
const graph = buildGraph([A, B, C]);

class FakeClock {
  private t = START;
  now = (): number => this.t;
  setTimer = (_cb: () => void, _delayMs: number): (() => void) => () => {};
  advance(ms: number): void {
    this.t += ms;
  }
}

class FakeChannel implements Channel {
  readonly name = "fake";
  readonly sent: { threadKey: string; text: string; card?: OutboundCard }[] = [];
  async send(threadKey: string, msg: { text: string; card?: OutboundCard }): Promise<void> {
    this.sent.push({ threadKey, text: msg.text, ...(msg.card === undefined ? {} : { card: msg.card }) });
  }
}

const stubJudge = async (_q: string, _ref: string, answer: string): Promise<JudgeResult> =>
  answer.includes("对")
    ? { verdict: "pass", feedback: "概念准确" }
    : { verdict: "fail", feedback: "缺少协议字段细节" };

const dirs: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setupDb(): Promise<{ dir: string; db: string }> {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-m10-"));
  dirs.push(dir);
  const db = join(dir, "loop.sqlite");
  const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
  // A 已掌握且逾期，B 学过未通过，C 为 5min ready
  await ws.recordEvidence(A.id, "feynman", true, "first", "2026-10-01");
  await ws.setState(A.id, "done");
  await ws.recordEvidence(B.id, "quiz", false, "init fail", "2026-11-10");
  await ws.close();
  return { dir, db };
}

const msg = (id: string, text: string, threadKey = THREAD): InboundMessage => ({ id, threadKey, text });

describe("M10b：陪学多轮上下文持久化与重启续接", () => {
  it("daemon 重启后懒恢复 TutorDoc.active：后续追问收到持久化 history 与 summary；显式停止/过期后清除", async () => {
    const { dir, db } = await setupDb();
    const clock = new FakeClock();
    const channel = new FakeChannel();

    const followUpCalls: { atom: string; history: readonly LlmMessage[]; asked: string; summary?: string }[] = [];
    const open = async (tutorSessionTtlMs?: number): Promise<Daemon> => {
      const daemon = await startDaemon({
        db,
        atomsDir: dir,
        graph,
        channel,
        llm: LLM,
        now: clock.now,
        setTimer: clock.setTimer,
        defaultThreadKey: THREAD,
        ...(tutorSessionTtlMs === undefined ? {} : { tutorSessionTtlMs }),
        overrides: {
          judge: stubJudge,
          chat: async (messages) => `普通问答：${messages.at(-1)?.content ?? ""}`,
          assessor: async () => ({ intent: "chat", reason: "stub" }),
          tutorOpening: async (atom) => `开场讲解 ${atom.title}`,
          tutorFollowUp: async (atom, history, asked, _mastery, summary) => {
            followUpCalls.push({
              atom: atom.id,
              history: [...history],
              asked,
              ...(summary === undefined ? {} : { summary }),
            });
            return `答疑(${atom.title})：${asked}`;
          },
        },
      });
      daemons.push(daemon);
      return daemon;
    };

    // Daemon 1：开启陪学并追问一轮
    const d1 = await open(4 * HOUR);
    await d1.inbound(msg("s1", "讲解 工具调用协议"));
    await d1.inbound(msg("f1", "参数 schema 怎么校验？"));
    expect(followUpCalls).toHaveLength(1);
    expect(followUpCalls[0]?.history).toEqual([
      { role: "user", content: "给我讲讲这块。" },
      { role: "assistant", content: "开场讲解 工具调用协议" },
    ]);

    // 写入一条模拟已压过的 summary，验证重启后 summary 与 summarizedCount 同样恢复并透传给 tutorFollowUp
    await d1.workspace.session.commit(async (tx) => {
      const doc = await tx.doc(TutorDoc);
      const active = doc[THREAD]?.active;
      expect(active).toBeDefined();
      expect(active?.atomId).toBe(B.id);
      expect(active?.history).toHaveLength(4);
      active!.summary = "已理解基础流程，对参数校验存疑";
      active!.summarizedCount = 2;
    }, BACKGROUND_CONTEXT);

    await d1.close();
    daemons.pop();

    // Daemon 2（冷启动，内存 sessions 为空）：直接发追问，无需重新「讲解」
    clock.advance(1 * HOUR);
    const d2 = await open(4 * HOUR);
    await d2.inbound(msg("f2", "那校验失败模型怎么重试？"));
    expect(followUpCalls).toHaveLength(2);
    expect(followUpCalls[1]?.atom).toBe(B.id);
    expect(followUpCalls[1]?.summary).toBe("已理解基础流程，对参数校验存疑");
    expect(followUpCalls[1]?.history).toEqual([
      { role: "user", content: "给我讲讲这块。" },
      { role: "assistant", content: "开场讲解 工具调用协议" },
      { role: "user", content: "参数 schema 怎么校验？" },
      { role: "assistant", content: "答疑(工具调用协议)：参数 schema 怎么校验？" },
    ]);
    // 持久化历史已更新为 6 条
    const memAfterF2 = (await d2.workspace.tutorMemory())[THREAD];
    expect(memAfterF2?.active?.history).toHaveLength(6);

    // 超过 TTL 后重启：过期会话被自动清理，后续消息退回普通问答
    await d2.close();
    daemons.pop();
    clock.advance(5 * HOUR);
    const d3 = await open(4 * HOUR);
    await d3.inbound(msg("c1", "随便聊聊天气"));
    expect(followUpCalls).toHaveLength(2);
    expect(channel.sent.at(-1)?.text).toContain("普通问答：随便聊聊天气");
    expect((await d3.workspace.tutorMemory())[THREAD]?.active).toBeUndefined();

    // 显式「停」会立即清除持久化的 active，重启后不续接
    await d3.inbound(msg("s2", "讲解 反向传播"));
    expect((await d3.workspace.tutorMemory())[THREAD]?.active?.atomId).toBe(A.id);
    await d3.inbound(msg("stop1", "停"));
    expect((await d3.workspace.tutorMemory())[THREAD]?.active).toBeUndefined();
  });
});

describe("M10c：InterestDoc 盲区信号与推荐闭环端到端", () => {
  it("陪学/检验失败写入盲区信号 → planFragment 与来一题优先推送该原子 → 检验通过后自动消解恢复默认序", async () => {
    const { dir, db } = await setupDb();
    const clock = new FakeClock();
    const channel = new FakeChannel();

    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel,
      llm: LLM,
      now: clock.now,
      setTimer: clock.setTimer,
      defaultThreadKey: THREAD,
      overrides: {
        judge: stubJudge,
        chat: async (messages) => `答：${messages.at(-1)?.content ?? ""}`,
        assessor: async () => ({ intent: "chat", reason: "stub" }),
        tutorOpening: async (atom) => `讲解 ${atom.title}`,
        tutorFollowUp: async (atom, _h, asked) => `答疑 ${atom.title}：${asked}`,
      },
    });
    daemons.push(daemon);

    // 初始无盲区：planFragment 优先逾期复习 A
    const checkOrder = async (): Promise<string[]> => {
      const mastery = await daemon.workspace.mastery();
      const states = deriveStates(
        graph,
        new Map(Object.entries(mastery).map(([k, v]) => [k, v.state] as const)),
      );
      const interest = await daemon.workspace.interest();
      return planFragment({ graph, states, mastery, interest, minutes: 15, today: "2026-11-23" }).items.map(
        (i) => i.atom.id,
      );
    };
    expect(await checkOrder()).toEqual([A.id, B.id, C.id]);

    // 1. 陪学 B（在线程 1）记录 tutor 盲区信号与 agent/tool-call 标签权重
    await daemon.inbound(msg("t1", "讲解 工具调用协议", "thread:tutor"));
    const afterTutor = await daemon.workspace.interest();
    expect(afterTutor.weaknessSignals).toEqual([
      expect.objectContaining({ relatedAtomId: B.id, source: "tutor", status: "open" }),
    ]);
    expect(afterTutor.tagWeights.agent?.weight).toBe(1);

    // planFragment 现在把 B 排在逾期复习 A 之前
    expect(await checkOrder()).toEqual([B.id, A.id, C.id]);

    // 2. 在全新线程 2 直接发「来一题」（不依赖线程 1 的刚学记忆），应因 InterestDoc 盲区信号优先出 B
    await daemon.inbound(msg("q1", "来一题", "thread:quiz"));
    expect((await daemon.workspace.threadRoutes())["thread:quiz"]?.atomId).toBe(B.id);

    // 3. 回答错误：记 check-fail 盲区信号并累加权重（+2）
    await daemon.inbound(msg("a1", "不太会", "thread:quiz"));
    const afterFail = await daemon.workspace.interest();
    expect(afterFail.weaknessSignals).toEqual([
      expect.objectContaining({ relatedAtomId: B.id, source: "check-fail", status: "open" }),
    ]);
    expect(afterFail.tagWeights.agent?.weight).toBe(3);

    // 4. 再次「来一题」并回答正确：commitEvidence 自动消解 B 的盲区信号
    await daemon.inbound(msg("q2", "来一题", "thread:quiz"));
    expect((await daemon.workspace.threadRoutes())["thread:quiz"]?.atomId).toBe(B.id);
    await daemon.inbound(msg("a2", "这是对的回答", "thread:quiz"));

    const afterPass = await daemon.workspace.interest();
    expect(afterPass.weaknessSignals.every((s) => s.relatedAtomId !== B.id || s.status === "resolved")).toBe(true);

    // 5. 普通聊天提到 C（评测基线）：记录 chat 盲区信号并优先推荐 C
    await daemon.inbound(msg("chat1", "请问评测基线应该怎么设计？", "thread:chat"));
    const afterChat = await daemon.workspace.interest();
    expect(afterChat.weaknessSignals.some((s) => s.relatedAtomId === C.id && s.source === "chat" && s.status === "open")).toBe(
      true,
    );
    expect(afterChat.tagWeights.eval?.weight).toBe(1);
    expect((await checkOrder())[0]).toBe(C.id);
  });
});
