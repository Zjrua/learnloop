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
  /** code-problem：verify 命令的工作目录（由调用方定为 atoms 目录所在仓的根，
   * 相对路径形如 `../Interview_prep/...` 指向兄弟仓）。 */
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
    // 强制 UTF-8：Windows GBK 控制台下 Python 打印 emoji 会 UnicodeEncodeError → exit 1，
    // 正确答案被误判 fail 并写进证据链（实测 lc0053）
    const child = spawn(cmd, {
      shell: true,
      cwd,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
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

/** quiz / feynman / derivation：有 judge 且有用户答案才可评。
 * derivation 与 feynman 同走 judge，但 rubric 前缀强调逐步骤推导完整性。 */
async function runJudged(
  spec: CheckSpec,
  kind: "quiz" | "feynman" | "derivation",
  ctx: CheckContext,
): Promise<CheckOutcome> {
  if (ctx.answer === undefined) {
    return { passed: false, detail: "未提供作答内容" };
  }
  if (ctx.judge === undefined) {
    return { passed: false, detail: "未配置 judge LLM，无法评分" };
  }
  let reference = spec.answer ?? spec.prompt;
  if (kind === "derivation") {
    reference = `【推导类检验】要求逐步骤推导而非只给结论；关键中间步（如 ∂p_j/∂z_k 的 Jacobian 矩阵）缺失 = 不通过。\n${reference}`;
  }
  const { passed, feedback } = await ctx.judge(spec.prompt, reference, ctx.answer);
  return { passed, detail: feedback.slice(0, 300) };
}

export async function runCheck(atom: Atom, ctx: CheckContext): Promise<CheckOutcome> {
  switch (atom.check.type) {
    case "code-problem":
      return runCodeProblem(atom.check, ctx.cwd);
    case "quiz":
    case "feynman":
    case "derivation":
      return runJudged(atom.check, atom.check.type, ctx);
  }
}
