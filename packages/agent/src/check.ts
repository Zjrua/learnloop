/** check 执行器：跑 KA 的检验并产出判定（Verdict 三态）。
 *
 * M2 支持三种：
 *  - code-problem：执行 verify 命令，exit 0 = pass
 *  - quiz：问 prompt，用户作答，LLM 对 answer 评分
 *  - feynman：用户口述讲解，LLM judge 按 rubric 评分
 * 判分器自身没跑起来（没作答 / 没配 judge / LLM 出错 / verify 命令无法执行）→ unavailable：
 * 这不是学生答错，调用方不得当证据落库。
 */

import type { Atom, CheckSpec, UnavailableReason, Verdict } from "@learnloop/core";
import { FEEDBACK_MAX_CHARS, type JudgeResult } from "./tutor.ts";

export type CheckOutcome =
  | { readonly verdict: "pass" | "fail"; readonly detail: string }
  | { readonly verdict: "unavailable"; readonly reason: UnavailableReason; readonly detail: string };

/** code-problem 检验默认超时（防死循环挂死进程）。 */
export const DEFAULT_CODE_TIMEOUT_MS = 30_000;

export type CheckContext = {
  /** code-problem：verify 命令的工作目录（由调用方定为 atoms 目录所在仓的根，
   * 相对路径形如 `../Interview_prep/...` 指向兄弟仓）。 */
  readonly cwd: string;
  /** quiz/feynman：评Judge 用的 LLM 调用。输入 (question, reference, userAnswer) → JudgeResult（三态）。 */
  readonly judge?: (question: string, reference: string, userAnswer: string) => Promise<JudgeResult>;
  /** 交互式输入（study 会话里已有答案时直接传值，非交互场景用 readline）。 */
  readonly answer?: string;
  /** code-problem 执行超时（毫秒），默认 30s。 */
  readonly timeoutMs?: number;
};

/** 执行 code-problem：verify 命令 exit 0 → pass；超时按 fail 处理并终止子进程树。 */
async function runCodeProblem(spec: CheckSpec, cwd: string, timeoutMs = DEFAULT_CODE_TIMEOUT_MS): Promise<CheckOutcome> {
  const cmd = spec.verify;
  if (cmd === undefined) return { verdict: "unavailable", reason: "faulted", detail: "原子缺少 verify 命令" };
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
    let settled = false;
    const finish = (outcome: CheckOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const killTree = (): void => {
      if (process.platform === "win32" && child.pid !== undefined) {
        // Windows shell:true 下 child.kill() 只杀 cmd.exe，留孤儿进程；用 taskkill /T /F 清理整棵进程树
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).unref();
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // 子进程已退出
      }
    };
    const timer = setTimeout(() => {
      killTree();
      const tail = out.trim().split("\n").slice(-5).join("\n").slice(0, 200);
      finish({ verdict: "fail", detail: tail === "" ? `运行超时（>${timeoutMs}ms）` : `运行超时（>${timeoutMs}ms）\n${tail}` });
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    // 命令根本没跑起来（cwd 不存在等）= 判分器故障；先到先得，后面的 close 不再算数
    child.on("error", (e) => finish({ verdict: "unavailable", reason: "faulted", detail: `无法执行: ${e.message}` }));
    child.on("close", (code) => {
      const tail = out.trim().split("\n").slice(-5).join("\n").slice(0, 300);
      // verify 真跑过才算数：exit ≠ 0 是测试没过，真实的 fail
      if (code === 0) finish({ verdict: "pass", detail: tail || "exit 0" });
      else finish({ verdict: "fail", detail: `exit ${code}\n${tail}` });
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
  // 没传或交白卷都算没作答：请求根本不发（拿空作答去问 LLM 只会换来一条假 fail）
  if (ctx.answer === undefined || ctx.answer.trim() === "") {
    return { verdict: "unavailable", reason: "nothing_to_answer", detail: "未提供作答内容" };
  }
  if (ctx.judge === undefined) {
    return { verdict: "unavailable", reason: "no_model", detail: "未配置 judge LLM，无法评分" };
  }
  let reference = spec.answer ?? spec.prompt;
  if (kind === "derivation") {
    reference = `[Derivation Requirement] The student must present a step-by-step derivation rather than stating only the final formula; omitting key intermediate steps (e.g., Jacobian terms or algebraic transitions) must result in passed: false.\n${reference}`;
  }
  let result: JudgeResult;
  try {
    result = await ctx.judge(spec.prompt, reference, ctx.answer);
  } catch (e) {
    // 注入的 judge 不保证像 tutor.judge 那样自己 catch
    const message = e instanceof Error ? e.message : String(e);
    return { verdict: "unavailable", reason: "model_error", detail: message.slice(0, 300) };
  }
  return result.verdict === "unavailable" ? result : { verdict: result.verdict, detail: result.feedback.slice(0, FEEDBACK_MAX_CHARS) };
}

/** 判定结果的标题。通过就是通过；没通过也不写成判官宣判——措辞见 tutor.ts 的 JUDGE_FEEDBACK_RULES。 */
export function verdictTitle(verdict: Verdict): string {
  if (verdict === "unavailable") return "⚠️ 判分故障（没记证据）";
  return verdict === "pass" ? "✅ 答对了" : "💡 这次没答对——没关系，看看差在哪";
}

export async function runCheck(atom: Atom, ctx: CheckContext): Promise<CheckOutcome> {
  switch (atom.check.type) {
    case "code-problem":
      return runCodeProblem(atom.check, ctx.cwd, ctx.timeoutMs);
    case "quiz":
    case "feynman":
    case "derivation":
      return runJudged(atom.check, atom.check.type, ctx);
  }
}
