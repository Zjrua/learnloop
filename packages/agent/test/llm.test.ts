import { afterEach, describe, expect, it } from "vitest";
import { parseAtom } from "@learnloop/core";
import { chat, stripThinking, type LlmMessage } from "../src/llm.ts";
import { askTutor } from "../src/study.ts";

const CFG = { baseUrl: "http://stub", apiKey: "k", model: "m" };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Reply = { content?: string | null; reasoning?: string | null; finish?: string | undefined };

/** 按顺序返回预设的模型回复，并记下每次请求的 max_tokens。 */
function stubFetch(replies: readonly Reply[]): { max_tokens?: number }[] {
  const bodies: { max_tokens?: number }[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as { max_tokens?: number });
    const r = replies[Math.min(bodies.length, replies.length) - 1]!;
    const message = { content: r.content ?? null, ...(r.reasoning === undefined ? {} : { reasoning_content: r.reasoning }) };
    const choice = { message, ...(r.finish === undefined ? {} : { finish_reason: r.finish }) };
    return new Response(JSON.stringify({ choices: [choice] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return bodies;
}

const hi: LlmMessage[] = [{ role: "user", content: "hi" }];

describe("stripThinking", () => {
  it("去掉正文里内联的思考块", () => {
    expect(stripThinking("<think>草稿\n还是草稿</think>\n\n答案是 B")).toBe("答案是 B");
  });

  it("没有闭合的思考块：整段都是被截断的草稿", () => {
    expect(stripThinking("<think>被截断的草稿…")).toBe("");
  });

  it("普通正文原样（只去掉首尾空白）", () => {
    expect(stripThinking(" 直接讲 ")).toBe("直接讲");
  });
});

describe("chat（绝不把思考过程当回答）", () => {
  it("正常返回正文", async () => {
    stubFetch([{ content: "你好" }]);
    expect(await chat(CFG, hi, 100)).toBe("你好");
  });

  it("思考占满了输出额度 → 加倍额度重试一次，拿到正文", async () => {
    const bodies = stubFetch([
      { content: "", reasoning: "Let me look at this conversation pattern…", finish: "length" },
      { content: "真正的回答" },
    ]);
    expect(await chat(CFG, hi, 100)).toBe("真正的回答");
    expect(bodies.map((b) => b.max_tokens)).toEqual([100, 200]);
  });

  it("重试后仍然只有思考 → 抛错，不把 reasoning_content 返回出去", async () => {
    const bodies = stubFetch([{ content: "", reasoning: "Let me look at this conversation…", finish: "length" }]);
    await expect(chat(CFG, hi, 100)).rejects.toThrow(/没有给出正文/);
    expect(bodies).toHaveLength(2);
  });

  it("模型自己停了却没有正文 → 重试也没用，直接抛错", async () => {
    const bodies = stubFetch([{ content: "", reasoning: "…", finish: "stop" }]);
    await expect(chat(CFG, hi, 100)).rejects.toThrow(/没有给出正文/);
    expect(bodies).toHaveLength(1);
  });

  it("网关没给 finish_reason：按可能被截断处理，重试一次", async () => {
    const bodies = stubFetch([{ content: "", reasoning: "…" }, { content: "回答" }]);
    expect(await chat(CFG, hi, 100)).toBe("回答");
    expect(bodies).toHaveLength(2);
  });

  it("正文里只有思考块 → 当作没有正文", async () => {
    stubFetch([{ content: "<think>只有草稿</think>", finish: "stop" }]);
    await expect(chat(CFG, hi, 100)).rejects.toThrow(/没有给出正文/);
  });

  it("非 2xx 抛错（带状态码）", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 502 })) as typeof fetch;
    await expect(chat(CFG, hi, 100)).rejects.toThrow(/LLM 502/);
  });
});

describe("askTutor（陪学会话的一轮）", () => {
  const atom = parseAtom({ id: "ka/t-turn", title: "t", kind: "concept", check: { type: "feynman", prompt: "p" } });

  it("模型不可达 → 返回提示，不抛错（会话可以继续）", async () => {
    const r = await askTutor({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", model: "x" }, atom, [], "问题", "未开始", undefined);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected a notice, got a reply");
    expect(r.notice).toContain("没答上来");
  });

  it("正常 → ok 并带回导师的话", async () => {
    stubFetch([{ content: "引导问题" }]);
    const r = await askTutor(CFG, atom, [], "问题", "未开始", undefined);
    expect(r).toEqual({ ok: true, reply: "引导问题" });
  });
});
