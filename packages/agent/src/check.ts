/** check 执行器：跑 KA 的检验并产出 pass/fail。
 *
 * M2 支持三种：
 *  - code-problem：执行 verify 命令，exit 0 = pass
 *  - quiz：问 prompt，用户作答，LLM 对 answer 评分
 *  - feynman：用户口述讲解，LLM judge 按 rubric 评分
 */

import type { Atom, CheckSpec } from "@learnloop/core";

export type CheckOutcome = {
  readonly passed: boolean;
  readonly detail: string;
};

export type CheckContext = {
  /** code-problem：工作目录（verify 命令相对它执行）。 */
  readonly cwd: string;
  /** quiz/feynman：评Judge 用的 LLM 调用。输入 (question, reference, userAnswer) → {passed, feedback}。 */
  readonly judge?: (question: string, reference: string, userAnswer: string) => Promise<{ passed: boolean; feedback: string }>;
  /** 交互式输入（study 会话里已有答案时直接传值，非交互场景用 readline）。 */
  readonly answer?: string;
};

/** 执行 code-problem：verify 命令 exit 0 → pass。 */
async function runCodeProblem(spec: CheckSpec, cwd: string): Promise<CheckOutcome> {
  const cmd = spec.verify;
  if (cmd === undefined) return { passed: false, detail: "原子缺少 verify 命令" };
  const { spawn } = await import("node:child_process");
  return await new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, cwd });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", (e) => resolve({ passed: false, detail: `无法执行: ${e.message}` }));
    child.on("close", (code) => {
      const tail = out.trim().split("\n").slice(-5).join("\n").slice(0, 300);
      if (code === 0) resolve({ passed: true, detail: tail || "exit 0" });
      else resolve({ passed: false, detail: `exit ${code}\n${tail}` });
    });
  });
}

/** quiz / feynman：有 judge 且有用户答案才可评。 */
async function runJudged(
  spec: CheckSpec,
  kind: "quiz" | "feynman",
  ctx: CheckContext,
): Promise<CheckOutcome> {
  if (ctx.answer === undefined) {
    return { passed: false, detail: "未提供作答内容" };
  }
  if (ctx.judge === undefined) {
    return { passed: false, detail: "未配置 judge LLM，无法评分" };
  }
  const reference = spec.answer ?? spec.prompt;
  const { passed, feedback } = await ctx.judge(spec.prompt, reference, ctx.answer);
  return { passed, detail: feedback.slice(0, 300) };
}

export async function runCheck(atom: Atom, ctx: CheckContext): Promise<CheckOutcome> {
  switch (atom.check.type) {
    case "code-problem":
      return runCodeProblem(atom.check, ctx.cwd);
    case "quiz":
    case "feynman":
      return runJudged(atom.check, atom.check.type, ctx);
    case "derivation":
      return { passed: false, detail: "derivation 检验 M3 实现" };
  }
}
