import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FEEDBACK_MAX_CHARS,
  judge,
  parseJudgeJson,
  studySystemPrompt,
  tutorFollowUpPrompt,
  tutorFollowUpTurn,
  tutorOpeningPrompt,
  tutorOpeningTurn,
} from "../src/tutor.ts";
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

  it("判定提示词包含三段中文反馈结构且将题干与学生作答分开传递", async () => {
    let system = "";
    let user = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      system = body.messages.find((m) => m.role === "system")?.content ?? "";
      user = body.messages.find((m) => m.role === "user")?.content ?? "";
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"passed": false, "feedback": "ok"}' } }] }), { status: 200 });
    });
    await judge(llm, "q", "ref", "我不太清楚");
    expect(system).toContain("**已掌握部分**");
    expect(system).toContain("**主要欠缺**");
    expect(system).toContain("**思考方向**");
    expect(system).toContain("passed");
    expect(user).toBe("Question: q\n\nStudent Answer:\n我不太清楚");
  });
});

describe("陪学（study 与聊天里的「学」）", () => {
  const atom = parseAtom({
    id: "ka/t-tutor",
    title: "函数调用",
    kind: "concept",
    check: { type: "quiz", prompt: "讲清一次工具调用的往返", answer: "模型返回 tool_calls，本地执行后回填" },
    materials: [
      { type: "notebook", ref: "../Interview_prep/study/agent/01_function_calling.ipynb" },
      { type: "url", ref: "https://example.com/tool" },
    ],
  });

  it("CLI 苏格拉底陪学：英文规范提示词、严格单问号约束、要求中文回复，不泄露内部 ID 与系统名", () => {
    const prompt = studySystemPrompt(atom, "学习中（已练习 1 次，最近一次：待巩固）");
    expect(prompt).toContain("Socratic tutor");
    expect(prompt).toContain("at most ONE question mark");
    expect(prompt).toContain("函数调用");
    expect(prompt).toContain("讲清一次工具调用的往返");
    expect(prompt).toContain("Chinese");
    expect(prompt).not.toContain("LearnLoop");
    expect(prompt).not.toContain("ka/t-tutor");
    expect(prompt).not.toContain("原子");
  });

  it("开场：直接讲解模式，带检验标准、参考答案、公开链接与最近作答，不泄露本地路径与内部术语", async () => {
    const prompt = tutorOpeningPrompt(atom, {
      masteryLine: "学习中（已练习 1 次，最近一次：待巩固）",
      last: { answer: "模型发出 ToolCall", verdict: "fail", feedback: "方向对，少了回填那一步" },
      material: "# 函数调用\n复习讲义正文",
      question: "回填那一步是怎么回事？",
    });
    expect(prompt).toContain("讲清一次工具调用的往返");
    expect(prompt).toContain("Reference answer: 模型返回 tool_calls，本地执行后回填");
    expect(prompt).toContain("https://example.com/tool");
    expect(prompt).not.toContain("../Interview_prep");
    expect(prompt).toContain("复习讲义正文");
    expect(prompt).toContain("Student's recent attempt: 模型发出 ToolCall");
    expect(prompt).toContain("方向对，少了回填那一步");
    expect(prompt).toContain("Chinese");
    expect(prompt).not.toContain("LearnLoop");
    expect(prompt).not.toContain("ka/t-tutor");
    expect(prompt).not.toContain("已沉淀");

    let sent: { role: string; content: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      sent = (JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages;
      return new Response(JSON.stringify({ choices: [{ message: { content: "讲解……" } }] }), { status: 200 });
    });
    const reply = await tutorOpeningTurn(llm, atom, { masteryLine: "未开始", question: "回填那一步是怎么回事？" });
    expect(reply).toBe("讲解……");
    expect(sent.at(-1)).toEqual({ role: "user", content: "回填那一步是怎么回事？" });
    expect(sent[0]?.role).toBe("system");
  });

  it("没答过、没复习讲义：这些上下文不出现在提示词里；没特别想问的就替他说一句", async () => {
    const prompt = tutorOpeningPrompt(atom, { masteryLine: "未开始" });
    expect(prompt).not.toContain("Student's recent attempt");
    expect(prompt).not.toContain("Authoritative review notes");
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      for (const m of (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages) sent.push(m.content);
      return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), { status: 200 });
    });
    await tutorOpeningTurn(llm, atom, { masteryLine: "未开始" });
    expect(sent.at(-1)).toBe("给我讲讲这块。");
  });

  it("进行中的答疑：英文直接讲解模式指令，带着对话历史，不泄露内部 ID", async () => {
    const prompt = tutorFollowUpPrompt(atom, "学习中");
    expect(prompt).toContain("Answer directly");
    expect(prompt).toContain("Do NOT replace explanations with Socratic counter-questions");
    expect(prompt).toContain("讲清一次工具调用的往返");
    expect(prompt).toContain("Chinese");
    expect(prompt).not.toContain("ka/t-tutor");
    expect(prompt).not.toContain("LearnLoop");

    const sent: { role: string; content: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      sent.push(...(JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages);
      return new Response(JSON.stringify({ choices: [{ message: { content: "因为……" } }] }), { status: 200 });
    });
    const history = [
      { role: "user" as const, content: "给我讲讲这块。" },
      { role: "assistant" as const, content: "讲解……" },
    ];
    const reply = await tutorFollowUpTurn(llm, atom, history, "为什么要回填？", "学习中");
    expect(reply).toBe("因为……");
    expect(sent.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent.at(-1)?.content).toBe("为什么要回填？");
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
    const r = await runCheck(atom, { cwd: tmpdir() });
    expect(r.verdict).toBe("pass");
    expect(r.detail).toContain("hello-pass");
  });

  it("非零退出 → 真实的 fail，带 exit code", async () => {
    const atom = parseAtom({
      id: "ka/t-fail",
      title: "t",
      kind: "algorithm",
      check: { type: "code-problem", prompt: "p", verify: 'node -e "console.error(\'boom\'); process.exit(3)"' },
    });
    const r = await runCheck(atom, { cwd: tmpdir() });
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
    const r = await runCheck(atom, { cwd: tmpdir() });
    expect(r.verdict).toBe("pass");
  });

  it("verify 死循环/超时 → 终止子进程并返回 fail（附超时说明）", async () => {
    const atom = parseAtom({
      id: "ka/t-timeout",
      title: "t",
      kind: "algorithm",
      check: {
        type: "code-problem",
        prompt: "p",
        verify: 'node -e "setTimeout(() => {}, 10000)"',
      },
    });
    const r = await runCheck(atom, { cwd: tmpdir(), timeoutMs: 150 });
    expect(r.verdict).toBe("fail");
    expect(r.detail).toContain("运行超时");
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

  it("judge 判 pass / fail → 对应 verdict，feedback 作为 detail（截到 FEEDBACK_MAX_CHARS）", async () => {
    const pass = await runCheck(atom, { cwd: tmpdir(), answer: "a", judge: async () => ({ verdict: "pass", feedback: "讲对了" }) });
    expect(pass).toEqual({ verdict: "pass", detail: "讲对了" });
    const fail = await runCheck(atom, { cwd: tmpdir(), answer: "a", judge: async () => ({ verdict: "fail", feedback: "缺关键步骤" }) });
    expect(fail).toEqual({ verdict: "fail", detail: "缺关键步骤" });
    const long = await runCheck(atom, { cwd: tmpdir(), answer: "a", judge: async () => ({ verdict: "fail", feedback: "长".repeat(1000) }) });
    expect(long.detail).toHaveLength(FEEDBACK_MAX_CHARS);
  });

  it("没传 answer → unavailable / nothing_to_answer，judge 根本不调用", async () => {
    const judgeFn = neverJudge();
    const r = await runCheck(atom, { cwd: tmpdir(), judge: judgeFn });
    expect(r).toEqual({ verdict: "unavailable", reason: "nothing_to_answer", detail: "未提供作答内容" });
    expect(judgeFn).not.toHaveBeenCalled();
  });

  it("交白卷（空白作答）→ 同样 nothing_to_answer，不拿空作答去问 LLM", async () => {
    const judgeFn = neverJudge();
    const r = await runCheck(atom, { cwd: tmpdir(), answer: "  \n", judge: judgeFn });
    expect(r).toEqual({ verdict: "unavailable", reason: "nothing_to_answer", detail: "未提供作答内容" });
    expect(judgeFn).not.toHaveBeenCalled();
  });

  it("没配置 judge → unavailable / no_model", async () => {
    const r = await runCheck(atom, { cwd: tmpdir(), answer: "a" });
    expect(r).toEqual({ verdict: "unavailable", reason: "no_model", detail: "未配置 judge LLM，无法评分" });
  });

  it("judge 抛异常 → unavailable / model_error，而不是 fail", async () => {
    const atom2 = parseAtom({ id: "ka/t-judge-err", title: "t", kind: "concept", check: { type: "quiz", prompt: "p", answer: "ref" } });
    const r = await runCheck(atom2, {
      cwd: tmpdir(),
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
      cwd: tmpdir(),
      answer: "a",
      judge: async () => ({ verdict: "unavailable", reason: "model_error", detail: "judge 输出无法解析：…" }),
    });
    expect(r).toEqual({ verdict: "unavailable", reason: "model_error", detail: "judge 输出无法解析：…" });
  });

  it("derivation 检验在 reference 前注入英文逐步推导要求", async () => {
    const deriv = parseAtom({
      id: "ka/t-deriv",
      title: "链式法则",
      kind: "derivation",
      check: { type: "derivation", prompt: "推导 Jacobian" },
    });
    let seenRef = "";
    await runCheck(deriv, {
      cwd: tmpdir(),
      answer: "逐步推导",
      judge: async (_q, ref) => {
        seenRef = ref;
        return { verdict: "pass", feedback: "ok" };
      },
    });
    expect(seenRef).toContain("[Derivation Requirement]");
    expect(seenRef).toContain("step-by-step derivation");
  });
});
