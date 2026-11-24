import { describe, expect, it } from "vitest";
import { gate, route, type Assessment, type RouterInput } from "../src/router.ts";

const text = (t: string): RouterInput => ({ text: t, hasAudio: false, asked: false });

const assessorOf = (a: Assessment) => async (): Promise<Assessment> => a;

describe("gate（零 token 的确定性门禁）", () => {
  it("显式命令直接接下，不问模型", () => {
    expect(gate(text("来一题"))).toMatchObject({ action: "accept", worker: "learn", intent: { kind: "micro" } });
    expect(gate(text("计划！"))).toMatchObject({ intent: { kind: "plan" } });
    expect(gate(text("进度？"))).toMatchObject({ intent: { kind: "status" } });
    expect(gate(text("停"))).toMatchObject({ intent: { kind: "stop" } });
  });

  it("话题正在等回答：后续消息就是回答，直投", () => {
    expect(gate({ text: "dp[i] 是方法数", hasAudio: false, asked: true })).toMatchObject({ action: "attach" });
    // 但「停」优先于「当作回答」
    expect(gate({ text: "停", hasAudio: false, asked: true })).toMatchObject({ intent: { kind: "stop" } });
  });

  it("消息就是一个链接 → 摄取", () => {
    const d = gate(text("看看这个 https://example.com/post/1"));
    expect(d).toMatchObject({ action: "accept", worker: "ingest", intent: { kind: "ingest", url: "https://example.com/post/1" } });
  });

  it("一段语音、还没有题 → 先出一道题；空消息不理", () => {
    expect(gate({ text: "", hasAudio: true, asked: false })).toMatchObject({ worker: "learn", intent: { kind: "micro" } });
    expect(gate(text("   "))).toMatchObject({ action: "ignore" });
  });

  it("其余的规则判不了", () => {
    expect(gate(text("哈希表扩容为什么要 rehash"))).toBeUndefined();
  });
});

describe("route（判不了的交给 Assessor）", () => {
  it("评估器说想学 → 出题；说是闲聊 → 问答；说不相干 → 不理", async () => {
    const input = text("随便聊聊");
    expect(await route(assessorOf({ intent: "learn", reason: "r" }), input)).toMatchObject({ worker: "learn", intent: { kind: "micro" } });
    expect(await route(assessorOf({ intent: "chat", reason: "r" }), input)).toMatchObject({ worker: "chat", intent: { kind: "chat" } });
    expect(await route(assessorOf({ intent: "ignore", reason: "r" }), input)).toMatchObject({ action: "ignore" });
  });

  it("显式命令不花 token：评估器不会被调用", async () => {
    let called = 0;
    await route(async () => {
      called += 1;
      return { intent: "chat", reason: "" };
    }, text("来一题"));
    expect(called).toBe(0);
  });
});
