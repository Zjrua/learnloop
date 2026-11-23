import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge, parseJudgeJson } from "../src/tutor.ts";
import { runCheck } from "../src/check.ts";
import { parseAtom } from "@learnloop/core";

afterEach(() => {
  vi.restoreAllMocks();
});

const llm = { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" };

/** 桩 LLM 端点：按调用顺序吐出给定 content。返回请求计数器。 */
function stubChat(...contents: string[]): { calls: () => number } {
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const content = contents[calls] ?? "";
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  });
  return { calls: () => calls };
}

describe("parseJudgeJson（reasoning 模型容错）", () => {
  it("纯 JSON 直取", () => {
    const r = parseJudgeJson('{"passed": true, "feedback": "讲得清楚"}');
    expect(r).toEqual({ verdict: "pass", feedback: "讲得清楚" });
  });

  it("思考里有草稿 JSON + 最终 JSON：取最后一个有效的", () => {
    const raw = '思考：应输出 {"passed": true, "feedback": "草稿"} 这种格式。\n\n{"passed": false, "feedback": "不通过：缺关键步骤"}';
    expect(parseJudgeJson(raw)).toEqual({ verdict: "fail", feedback: expect.stringContaining("不通过") });
  });

  it("完全无 JSON → unavailable（不是 fail）", () => {
    const r = parseJudgeJson("我认为这个学生讲得很好，通过。");
    expect(r.verdict).toBe("unavailable");
    expect(r).toMatchObject({ reason: "model_error", detail: expect.stringContaining("无法解析") });
  });

  it("passed 非布尔被跳过，找到后面真正的判定", () => {
    const raw = '{"passed": "yes", "x": 1} tail {"passed": true, "feedback": "ok"}';
    const r = parseJudgeJson(raw);
    expect(r.verdict).toBe("pass");
  });
});

describe("judge（LLM 调用）", () => {
  it("chat() 抛错（网关 502）→ 返回 unavailable 而不抛", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("bad gateway", { status: 502 }));
    const r = await judge(llm, "q", "ref", "作答");
    expect(r).toEqual({ verdict: "unavailable", reason: "model_error", detail: "LLM 502: bad gateway" });
  });

  it("正常 JSON → 直接采用，不重试", async () => {
    const s = stubChat('{"passed": true, "feedback": "ok"}');
    expect(await judge(llm, "q", "ref", "作答")).toEqual({ verdict: "pass", feedback: "ok" });
    expect(s.calls()).toBe(1);
  });

  it("第一次输出不可解析 → 重试一次，重试有效则采用", async () => {
    const s = stubChat("讲得不错，通过。", '{"passed": true, "feedback": "ok"}');
    expect(await judge(llm, "q", "ref", "作答")).toEqual({ verdict: "pass", feedback: "ok" });
    expect(s.calls()).toBe(2);
  });

  it("重试后仍不可解析 → unavailable / model_error", async () => {
    const s = stubChat("通过吧", "还是不行");
    expect(await judge(llm, "q", "ref", "作答")).toEqual({
      verdict: "unavailable",
      reason: "model_error",
      detail: "judge 输出无法解析：还是不行",
    });
    expect(s.calls()).toBe(2);
  });
});

describe("runCheck code-problem", () => {
  it("exit 0 → pass，带输出尾部", async () => {
    const atom = parseAtom({
      id: "ka/t-echo",
      title: "t",
      kind: "algorithm",
      check: { type: "code-problem", prompt: "p", verify: "echo hello-pass" },
    });
    const r = await runCheck(atom, { cwd: "/tmp" });
    expect(r.verdict).toBe("pass");
    expect(r.detail).toContain("hello-pass");
  });

  it("非零退出 → 真实的 fail，带 exit code", async () => {
    const atom = parseAtom({
      id: "ka/t-fail",
      title: "t",
      kind: "algorithm",
      check: { type: "code-problem", prompt: "p", verify: "sh -c 'echo boom >&2; exit 3'" },
    });
    const r = await runCheck(atom, { cwd: "/tmp" });
    expect(r.verdict).toBe("fail");
    expect(r.detail).toContain("exit 3");
    expect(r.detail).toContain("boom");
  });

  it("verify 命令根本没跑起来（cwd 不存在）→ unavailable / faulted", async () => {
    const atom = parseAtom({
      id: "ka/t-faulted",
      title: "t",
      kind: "algorithm",
      check: { type: "code-problem", prompt: "p", verify: "echo never-runs" },
    });
    const r = await runCheck(atom, { cwd: join(tmpdir(), `ll-no-such-dir-${Date.now()}`) });
    expect(r).toEqual({ verdict: "unavailable", reason: "faulted", detail: expect.stringContaining("无法执行") });
  });

  it("verify 子进程注入 UTF-8 env——Windows GBK 控制台下 Python 打印 ✅ 不再误判 fail", async () => {
    const atom = parseAtom({
      id: "ka/t-utf8",
      title: "t",
      kind: "algorithm",
      check: {
        type: "code-problem",
        prompt: "p",
        verify: 'node -e "process.exit(process.env.PYTHONUTF8 === \'1\' ? 0 : 1)"',
      },
    });
    const r = await runCheck(atom, { cwd: "/tmp" });
    expect(r.verdict).toBe("pass");
  });
});

describe("runJudged（quiz / feynman / derivation 的三态）", () => {
  const atom = parseAtom({
    id: "ka/t-judge",
    title: "t",
    kind: "concept",
    check: { type: "quiz", prompt: "p", answer: "ref" },
  });
  const neverJudge = () => vi.fn(async () => ({ verdict: "pass" as const, feedback: "" }));

  it("judge 判 pass / fail → 对应 verdict，feedback 作为 detail（截到 300 字）", async () => {
    const pass = await runCheck(atom, { cwd: "/tmp", answer: "a", judge: async () => ({ verdict: "pass", feedback: "讲对了" }) });
    expect(pass).toEqual({ verdict: "pass", detail: "讲对了" });
    const fail = await runCheck(atom, { cwd: "/tmp", answer: "a", judge: async () => ({ verdict: "fail", feedback: "缺关键步骤" }) });
    expect(fail).toEqual({ verdict: "fail", detail: "缺关键步骤" });
    const long = await runCheck(atom, { cwd: "/tmp", answer: "a", judge: async () => ({ verdict: "fail", feedback: "长".repeat(400) }) });
    expect(long.detail).toHaveLength(300);
  });

  it("没传 answer → unavailable / nothing_to_answer，judge 根本不调用", async () => {
    const judgeFn = neverJudge();
    const r = await runCheck(atom, { cwd: "/tmp", judge: judgeFn });
    expect(r).toEqual({ verdict: "unavailable", reason: "nothing_to_answer", detail: "未提供作答内容" });
    expect(judgeFn).not.toHaveBeenCalled();
  });

  it("交白卷（空白作答）→ 同样 nothing_to_answer，不拿空作答去问 LLM", async () => {
    const judgeFn = neverJudge();
    const r = await runCheck(atom, { cwd: "/tmp", answer: "  \n", judge: judgeFn });
    expect(r).toEqual({ verdict: "unavailable", reason: "nothing_to_answer", detail: "未提供作答内容" });
    expect(judgeFn).not.toHaveBeenCalled();
  });

  it("没配置 judge → unavailable / no_model", async () => {
    const r = await runCheck(atom, { cwd: "/tmp", answer: "a" });
    expect(r).toEqual({ verdict: "unavailable", reason: "no_model", detail: "未配置 judge LLM，无法评分" });
  });

  it("judge 抛异常 → unavailable / model_error，而不是 fail", async () => {
    const atom2 = parseAtom({ id: "ka/t-judge-err", title: "t", kind: "concept", check: { type: "quiz", prompt: "p", answer: "ref" } });
    const r = await runCheck(atom2, {
      cwd: "/tmp",
      answer: "随便答",
      judge: async () => {
        throw new Error("LLM 502");
      },
    });
    expect(r.verdict).toBe("unavailable");
    expect(r).toEqual({ verdict: "unavailable", reason: "model_error", detail: "LLM 502" });
  });

  it("judge 自己返回 unavailable（tutor.judge 的形态）→ 原样透传", async () => {
    const r = await runCheck(atom, {
      cwd: "/tmp",
      answer: "a",
      judge: async () => ({ verdict: "unavailable", reason: "model_error", detail: "judge 输出无法解析：…" }),
    });
    expect(r).toEqual({ verdict: "unavailable", reason: "model_error", detail: "judge 输出无法解析：…" });
  });
});
