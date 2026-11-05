import { describe, expect, it } from "vitest";
import { parseJudgeJson } from "../src/tutor.ts";
import { runCheck } from "../src/check.ts";
import { parseAtom } from "@learnloop/core";

describe("parseJudgeJson（reasoning 模型容错）", () => {
  it("纯 JSON 直取", () => {
    const r = parseJudgeJson('{"passed": true, "feedback": "讲得清楚"}');
    expect(r).toEqual({ passed: true, feedback: "讲得清楚" });
  });

  it("思考里有草稿 JSON + 最终 JSON：取最后一个有效的", () => {
    const raw = '思考：应输出 {"passed": true, "feedback": "草稿"} 这种格式。\n\n{"passed": false, "feedback": "不通过：缺关键步骤"}';
    const r = parseJudgeJson(raw);
    expect(r.passed).toBe(false);
    expect(r.feedback).toContain("不通过");
  });

  it("完全无 JSON → fail-safe", () => {
    const r = parseJudgeJson("我认为这个学生讲得很好，通过。");
    expect(r.passed).toBe(false);
    expect(r.feedback).toContain("无法解析");
  });

  it("passed 非布尔被跳过，找到后面真正的判定", () => {
    const raw = '{"passed": "yes", "x": 1} tail {"passed": true, "feedback": "ok"}';
    const r = parseJudgeJson(raw);
    expect(r.passed).toBe(true);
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
    expect(r.passed).toBe(true);
    expect(r.detail).toContain("hello-pass");
  });

  it("非零退出 → fail，带 exit code", async () => {
    const atom = parseAtom({
      id: "ka/t-fail",
      title: "t",
      kind: "algorithm",
      check: { type: "code-problem", prompt: "p", verify: "sh -c 'echo boom >&2; exit 3'" },
    });
    const r = await runCheck(atom, { cwd: "/tmp" });
    expect(r.passed).toBe(false);
    expect(r.detail).toContain("exit 3");
    expect(r.detail).toContain("boom");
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
    expect(r.passed).toBe(true);
  });
});
