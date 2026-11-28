/** 真实学习闭环纵向测试：
 *  1. 多周学习走向：ready → 首次通过(learning) → 同日再过(仍 learning) → 次日通过(done + 解锁下游)
 *     → 第 1/3/8 天间隔复习 → 复习失败(保持 done + 下游不锁 + ease 下降 + 持续到期) → 复测恢复；
 *  2. studyCommand 会话循环：/hint 不落证据、/check 落证据、后续陪学注入历史 fail 弱项；
 *  3. 东八区跨零点（UTC 前一日 17:00 = 本地次日 01:00）的计划日期与证据日期一致。 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildGraph, deriveStates, localDate, parseAtom } from "@learnloop/core";
import { Workspace, type MasteryValue } from "@learnloop/durable";
import { planDay, planFragment } from "../src/plan.ts";
import { isDue, scheduleOf } from "../src/review.ts";
import { studyCommand, type StudyInput } from "../src/study.ts";

const ctx = BACKGROUND_CONTEXT;

function directOf(mastery: MasteryValue): Map<string, "done" | "learning"> {
  const out = new Map<string, "done" | "learning">();
  for (const [k, v] of Object.entries(mastery)) out.set(k, v.state);
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("多周学习纵向闭环", () => {
  const base = parseAtom({
    id: "ka/ml-base",
    title: "基础概念",
    kind: "concept",
    tags: ["ml"],
    estimateMin: 30,
    check: { type: "feynman", prompt: "讲清基础概念" },
  });
  const next = parseAtom({
    id: "ka/ml-next",
    title: "进阶概念",
    kind: "concept",
    deps: ["ka/ml-base"],
    tags: ["ml"],
    estimateMin: 30,
    check: { type: "feynman", prompt: "讲清进阶概念" },
  });
  const graph = buildGraph([base, next]);

  it("首学 → 防同日注水 → 跨天 done 解锁下游 → 间隔拉长 → 复习失败保 done 降 ease → 复测恢复", async () => {
    const ws = await Workspace.open(createSession(new MemoryStorage()), ctx);

    // Day 0：初始状态 base ready，next locked
    let states = deriveStates(graph, directOf(await ws.mastery()));
    expect(states.get(base.id)).toBe("ready");
    expect(states.get(next.id)).toBe("locked");

    // Day 1 (11-01)：首次通过 → learning；同日再过一次仍为 learning，下游依然 locked
    await ws.recordEvidence(base.id, "feynman", true, "首次讲清", "2026-11-01");
    await ws.recordEvidence(base.id, "feynman", true, "同日复述", "2026-11-01");
    let m = await ws.mastery();
    expect(m[base.id]?.state).toBe("learning");
    expect(deriveStates(graph, directOf(m)).get(next.id)).toBe("locked");

    // Day 2 (11-02)：跨天再过 → done，下游解锁为 ready
    await ws.recordEvidence(base.id, "feynman", true, "隔日巩固", "2026-11-02");
    m = await ws.mastery();
    expect(m[base.id]?.state).toBe("done");
    expect(deriveStates(graph, directOf(m)).get(next.id)).toBe("ready");

    // 3 连过：ease 封顶 2.8，stage=2 → interval = round(3 * 2.8) = 8 天
    const sAfterDone = scheduleOf(m[base.id]!, new Date("2026-11-02"));
    expect(sAfterDone?.intervalDays).toBe(8);
    expect(isDue(m[base.id]!, new Date("2026-11-09"))).toBe(false);
    expect(isDue(m[base.id]!, new Date("2026-11-10"))).toBe(true);

    // Day 10 (11-10)：到期复习失败 → 保持 done，下游仍解锁，ease 下降，lastPassedAt 不变所以依然到期
    await ws.recordEvidence(base.id, "feynman", false, "细节忘了", "2026-11-10");
    m = await ws.mastery();
    expect(m[base.id]?.state).toBe("done");
    expect(deriveStates(graph, directOf(m)).get(next.id)).toBe("ready");
    expect(m[base.id]?.lastPassedAt).toBe("2026-11-02");
    const sAfterFail = scheduleOf(m[base.id]!, new Date("2026-11-10"));
    expect(sAfterFail?.ease).toBeLessThan(sAfterDone!.ease);
    expect(sAfterFail?.intervalDays).toBe(1);
    expect(isDue(m[base.id]!, new Date("2026-11-10"))).toBe(true);

    // Day 11 (11-11)：复测通过 → 间隔重置为 1 天，11-12 再次到期
    await ws.recordEvidence(base.id, "feynman", true, "重新讲清", "2026-11-11");
    m = await ws.mastery();
    expect(m[base.id]?.lastPassedAt).toBe("2026-11-11");
    expect(isDue(m[base.id]!, new Date("2026-11-11"))).toBe(false);
    expect(isDue(m[base.id]!, new Date("2026-11-12"))).toBe(true);

    await ws.close();
  });

  it("东八区凌晨跨零点：计划与碎片调度按本地日期切日", async () => {
    const ws = await Workspace.open(createSession(new MemoryStorage()), ctx);
    // 2026-11-28 23:00 (UTC 15:00) 记录证据 → 落 11-28
    const day1 = localDate(new Date("2026-11-28T15:00:00.000Z"));
    expect(day1).toBe("2026-11-28");
    await ws.recordEvidence(base.id, "feynman", true, "过", day1);

    // 2 小时后：2026-11-29 01:00 (UTC 11-28 17:00) → 本地已切到 11-29，1 天间隔已到期
    const day2 = localDate(new Date("2026-11-28T17:00:00.000Z"));
    expect(day2).toBe("2026-11-29");
    const m = await ws.mastery();
    const states = deriveStates(graph, directOf(m));
    const dayPlan = planDay({ graph, states, mastery: m, today: day2 });
    expect(dayPlan.today).toBe("2026-11-29");
    expect(dayPlan.suggested[0]?.due.map((d) => d.atom.id)).toContain(base.id);

    const frag = planFragment({ graph, states, mastery: m, minutes: 5, today: day2 });
    expect(frag.items[0]).toMatchObject({ atom: { id: base.id }, why: "due" });
    await ws.close();
  });
});

describe("studyCommand 会话循环", () => {
  const atom = parseAtom({
    id: "ka/study-loop",
    title: "反向传播",
    kind: "concept",
    check: { type: "feynman", prompt: "讲清链式法则如何沿计算图回传梯度" },
  });
  const llm = { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" };

  function fakeInput(lines: string[], multilineAnswer = ""): StudyInput & { closed: boolean } {
    const q = [...lines];
    const stub = {
      closed: false,
      ask: async () => q.shift() ?? "",
      readAnswerMultiline: async () => multilineAnswer,
      close: () => {
        stub.closed = true;
      },
    };
    return stub;
  }

  it("/hint 仅给提示不写证据；/check 判分后写证据，且下一轮 study 注入 fail 反馈", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const seenSystems: string[] = [];
    let call = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      seenSystems.push(body.messages.find((m) => m.role === "system")?.content ?? "");
      call += 1;
      // 第 1 次：/hint 的导师回复；第 2 次：/check 判分 fail；第 3 次：第二次 study 的导师回复
      const content =
        call === 2
          ? JSON.stringify({ passed: false, feedback: "缺少局部梯度与上游梯度相乘的步骤" })
          : "想想每个节点只需要存什么中间值？";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    });

    const ws = await Workspace.open(createSession(new MemoryStorage()), ctx);

    // 1. 只发 /hint 然后 /quit：不产生任何证据
    const in1 = fakeInput(["/hint", "/quit"]);
    await studyCommand(atom, ws, llm, tmpdir(), in1);
    expect(in1.closed).toBe(true);
    expect(await ws.mastery()).toEqual({});

    // 2. 发 /check 作答（被判 fail）：写入 1 条 fail 证据
    const in2 = fakeInput(["/check"], "大概就是从后往前算导数");
    await studyCommand(atom, ws, llm, tmpdir(), in2);
    const m = await ws.mastery();
    expect(m[atom.id]?.evidence).toHaveLength(1);
    expect(m[atom.id]?.evidence[0]?.passed).toBe(false);

    // 3. 再次 study：系统提示词自动注入上次的 fail 弱项反馈
    const in3 = fakeInput(["我还是不太明白", "/quit"]);
    await studyCommand(atom, ws, llm, tmpdir(), in3);
    expect(seenSystems.at(-1)).toContain("缺少局部梯度与上游梯度相乘的步骤");

    await ws.close();
  });
});
