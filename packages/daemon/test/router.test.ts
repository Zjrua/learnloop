import { afterEach, describe, expect, it, vi } from "vitest";
import { ASSESSOR_SYSTEM_PROMPT, llmAssessor } from "../src/assessor.ts";
import { cleanTopic, gate, route, type Assessment, type RouterInput } from "../src/router.ts";

const text = (t: string): RouterInput => ({ text: t, hasAudio: false, asked: false });
const study = (topic?: string) => (topic === undefined ? { kind: "study" } : { kind: "study", topic });

const assessorOf = (a: Assessment) => async (): Promise<Assessment> => a;

describe("gate（零 token 的确定性门禁）", () => {
  it("练：显式命令直接接下，不问模型", () => {
    expect(gate(text("来一题"))).toMatchObject({ action: "accept", worker: "learn", intent: { kind: "micro" } });
    for (const t of ["再来一题", "出题", "考考我", "测测我", "复习", "继续"]) {
      expect(gate(text(t)), t).toMatchObject({ intent: { kind: "micro" } });
    }
    expect(gate(text("计划！"))).toMatchObject({ intent: { kind: "plan" } });
    expect(gate(text("进度？"))).toMatchObject({ intent: { kind: "status" } });
    expect(gate(text("停"))).toMatchObject({ intent: { kind: "stop" } });
  });

  it("学：想让人讲，是陪学而不是出题——没点名的交给 daemon 按话题上下文去认是哪一块", () => {
    for (const t of ["讲解", "讲讲", "讲一下", "说说", "教教我", "学习", "我想学", "给我讲讲"]) {
      expect(gate(text(t)), t).toMatchObject({ action: "accept", worker: "learn", intent: study() });
    }
    for (const t of ["这块怎么理解", "这一块是怎么回事", "这个为什么", "这道题是什么意思", "它为什么要这样"]) {
      expect(gate(text(t)), t).toMatchObject({ intent: study() });
    }
  });

  it("学：点了名的把话题取出来，话尾巴收拾干净", () => {
    expect(gate(text("给我讲讲函数调用"))).toMatchObject({ intent: study("函数调用") });
    expect(gate(text("那你能给我讲讲这一块吗？"))).toMatchObject({ intent: study("这一块") });
    expect(gate(text("能简单说说注意力机制是什么意思"))).toMatchObject({ intent: study("注意力机制") });
    expect(gate(text("解释一下 tool call 的知识点吧"))).toMatchObject({ intent: study("tool call") });
    expect(cleanTopic("哈希表扩容是什么呀")).toBe("哈希表扩容");
    expect(cleanTopic("这玩意是什么意思呢")).toBe("这玩意");
    expect(cleanTopic("  矩阵乘法 ")).toBe("矩阵乘法");
  });

  it("学：不会/卡住时请求讲解，以及显式要求语音讲解", () => {
    expect(gate({ text: "不会，给我讲讲", hasAudio: false, asked: true })).toMatchObject({
      action: "accept",
      worker: "learn",
      intent: { kind: "study" },
    });
    expect(gate(text("不懂，解释一下注意力机制"))).toMatchObject({ intent: study("注意力机制") });
    expect(gate(text("语音讲解"))).toMatchObject({ intent: { kind: "study", voice: true } });
    expect(gate(text("用语音给我讲讲函数调用"))).toMatchObject({
      intent: { kind: "study", topic: "函数调用", voice: true },
    });
    expect(gate({ text: "不会，发语音讲讲", hasAudio: false, asked: true })).toMatchObject({
      intent: { kind: "study", voice: true },
    });
  });

  it("不像请求的不硬认：否定句、陈述句、聊自己的想法都交给评估器", () => {
    expect(gate(text("你别给我讲这些"))).toBeUndefined();
    expect(gate(text("我跟你说说我的想法"))).toBeUndefined();
    expect(gate(text("哈希表扩容为什么要 rehash"))).toBeUndefined();
    expect(gate(text("我给同事讲过了"))).toBeUndefined();
  });

  it("话题正在等回答：后续消息就是回答，直投", () => {
    expect(gate({ text: "dp[i] 是方法数", hasAudio: false, asked: true })).toMatchObject({ action: "attach" });
    // 但显式命令优先于「当作回答」：想停就停，想听讲解就讲
    expect(gate({ text: "停", hasAudio: false, asked: true })).toMatchObject({ intent: { kind: "stop" } });
    expect(gate({ text: "讲解", hasAudio: false, asked: true })).toMatchObject({ intent: { kind: "study" } });
  });

  it("消息就是一个链接 → 摄取", () => {
    const d = gate(text("看看这个 https://example.com/post/1"));
    expect(d).toMatchObject({ action: "accept", worker: "ingest", intent: { kind: "ingest", url: "https://example.com/post/1" } });
  });

  it("一段语音、还没有题 → 先出一道题；空消息不理", () => {
    expect(gate({ text: "", hasAudio: true, asked: false })).toMatchObject({ worker: "learn", intent: { kind: "micro" } });
    expect(gate(text("   "))).toMatchObject({ action: "ignore" });
  });
});

describe("route（判不了的交给 Assessor）", () => {
  it("评估器说想学 → 陪学；说想做题 → 出题；说是闲聊 → 问答；说不相干 → 不理", async () => {
    const input = text("随便聊聊");
    expect(await route(assessorOf({ intent: "learn", reason: "r" }), input)).toMatchObject({ worker: "learn", intent: { kind: "study" } });
    expect(await route(assessorOf({ intent: "practice", reason: "r" }), input)).toMatchObject({ worker: "learn", intent: { kind: "micro" } });
    expect(await route(assessorOf({ intent: "chat", reason: "r" }), input)).toMatchObject({ worker: "chat", intent: { kind: "chat" } });
    expect(await route(assessorOf({ intent: "ignore", reason: "r" }), input)).toMatchObject({ action: "ignore" });
  });

  it("显式命令不花 token：评估器不会被调用", async () => {
    for (const command of ["来一题", "讲解", "给我讲讲函数调用"]) {
      let called = 0;
      await route(
        async () => {
          called += 1;
          return { intent: "chat", reason: "" };
        },
        text(command),
      );
      expect(called, command).toBe(0);
    }
  });
});

describe("llmAssessor（英文意图分类提示词）", () => {
  afterEach(() => vi.restoreAllMocks());

  it("用英文 system 提示词区分 learn / practice / chat / ignore，且不泄露内部名词", async () => {
    let sent: { role: string; content: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent = (JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"intent": "learn"}' } }] }), { status: 200 });
    });
    const assess = llmAssessor({ baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" });
    expect(await assess("哈希表扩容为什么要 rehash")).toMatchObject({ intent: "learn" });
    expect(ASSESSOR_SYSTEM_PROMPT).toContain('"learn"');
    expect(ASSESSOR_SYSTEM_PROMPT).toContain('"practice"');
    expect(ASSESSOR_SYSTEM_PROMPT).not.toContain("LearnLoop");
    expect(ASSESSOR_SYSTEM_PROMPT).not.toContain("聊天通道");
    expect(sent[0]).toEqual({ role: "system", content: ASSESSOR_SYSTEM_PROMPT });
    expect(sent[1]?.content).toContain("哈希表扩容为什么要 rehash");
  });
});
