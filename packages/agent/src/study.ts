/** study / check 命令的会话态与流程。 */

import { createInterface } from "node:readline/promises";
import type { Atom, Verdict } from "@learnloop/core";
import type { AtomMastery, WorkspaceClient } from "@learnloop/durable";
import { condenseHistory, EMPTY_SUMMARY } from "./history.ts";
import { type LlmConfig, type LlmMessage } from "./llm.ts";
import { guideTurn, judge } from "./tutor.ts";
import { runCheck, verdictTitle, type CheckContext, type CheckOutcome } from "./check.ts";

/** stdin 输入抽象：TTY 走交互 question；pipe 模式预收集全部行按序消费
 *（readline question 在 pipe EOF 时会 reject，必须改队列）。 */
export class Input {
  readonly #rl = createInterface({ input: process.stdin, output: process.stdout });
  readonly #queue: string[] = [];
  readonly #isTTY: boolean;

  constructor() {
    this.#isTTY = process.stdin.isTTY === true;
    if (!this.#isTTY) {
      this.#rl.on("line", (l) => this.#queue.push(l));
    }
  }

  async ask(prompt: string): Promise<string> {
    if (this.#isTTY) {
      return this.#rl.question(prompt).catch(() => "");
    }
    process.stdout.write(prompt);
    while (this.#queue.length === 0 && !process.stdin.readableEnded) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return this.#queue.length > 0 ? (this.#queue.shift() ?? "") : "";
  }

  /** pipe 模式下多行作答：直到空行或 EOF。TTY 模式同样语义。 */
  async readAnswerMultiline(): Promise<string> {
    const parts: string[] = [];
    for (;;) {
      const line = await this.ask("");
      if (line === "") break;
      parts.push(line);
    }
    return parts.join("\n");
  }

  close(): void {
    this.#rl.close();
  }
}

/** mastery 状态行：fail 反馈是「该补什么」的最佳信号，随 prompt 进 tutor。 */
export function buildMasteryLine(record: AtomMastery | undefined): string {
  if (record === undefined) return "未开始（首次学习）";
  const stage = record.state === "done" ? "已掌握" : "学习中";
  const last = record.evidence.at(-1)?.passed === true ? "答对" : "待巩固";
  let line = `${stage}（已练习 ${record.evidence.length} 次，最近一次：${last}）`;
  const failNotes = record.evidence
    .filter((e) => !e.passed && e.note !== undefined && e.note !== "")
    .slice(-2)
    .map((e) => e.note);
  if (failNotes.length > 0) {
    line += `\n近期暴露的弱项：\n${failNotes.map((n) => `- ${n}`).join("\n")}`;
  }
  return line;
}

/** 问导师一次。模型没给出正文（思考占满额度、网关抖动）时返回提示而不是抛错——
 *  一轮答不上来不该让整个陪学会话崩掉。 */
export async function askTutor(
  llm: LlmConfig,
  atom: Atom,
  history: readonly LlmMessage[],
  asked: string,
  masteryLine: string,
  summary: string | undefined,
): Promise<{ readonly ok: true; readonly reply: string } | { readonly ok: false; readonly notice: string }> {
  try {
    return { ok: true, reply: await guideTurn(llm, atom, history, asked, masteryLine, summary) };
  } catch (e) {
    return { ok: false, notice: `（导师这次没答上来：${(e as Error).message}。再发一次，或者换个问法。）` };
  }
}

/** study / check 所需的最小输入接口（测试可注入桩，避免操作 stdin）。 */
export type StudyInput = {
  ask(prompt: string): Promise<string>;
  readAnswerMultiline(): Promise<string>;
  close(): void;
};

/** study：多轮陪学对话。/hint 要提示，/check 退出并进入检验，/quit 直接退出。 */
export async function studyCommand(
  atom: Atom,
  workspace: WorkspaceClient,
  llm: LlmConfig,
  atomsDir: string,
  injectedInput?: StudyInput,
): Promise<void> {
  const mastery = await workspace.mastery();
  const record = mastery[atom.id];
  const masteryLine = buildMasteryLine(record);

  console.log(`\n📚 ${atom.title} [${atom.kind}] — ${masteryLine}`);
  console.log(`   检验标准: ${atom.check.prompt}`);
  console.log(`   命令: /hint 要提示 · /check 进入检验 · /quit 退出\n`);

  const conversationId = await workspace.newConversation();
  await workspace.appendEntry(conversationId, "meta", [
    { role: "user", content: `[study session] ${atom.id}` },
  ]);

  const history: LlmMessage[] = [];
  let summaryState = EMPTY_SUMMARY;
  /** 一轮师生对话：整理上下文（窗口 + 学生画像）→ 问导师 → 记入 history 与 durable 会话。
   *  shown 是写进记录的用户输入，asked 是实际问导师的话（/hint 时两者不同）。 */
  const converse = async (shown: string, asked: string): Promise<string> => {
    const { recent, state } = await condenseHistory(llm, history, summaryState);
    summaryState = state;
    const turn = await askTutor(llm, atom, recent, asked, masteryLine, summaryState.summary);
    // 这一轮没答上来就不记进历史：问题还悬着，学生可以再问
    if (!turn.ok) return turn.notice;
    const reply = turn.reply;
    history.push({ role: "user", content: shown }, { role: "assistant", content: reply });
    await workspace.appendEntry(conversationId, "turn", [
      { role: "user", content: shown },
      { role: "assistant", content: reply },
    ]);
    return reply;
  };
  const input: StudyInput = injectedInput ?? new Input();
  for (;;) {
    const line = await input.ask("你> ");
    if (line === "/quit") {
      console.log("（退出学习会话）");
      break;
    }
    if (line === "") {
      if (injectedInput !== undefined || process.stdin.readableEnded) {
        console.log("（输入结束，退出学习会话）");
        break;
      }
      continue;
    }
    if (line === "/check") {
      await runCheckFlow(atom, workspace, llm, atomsDir, input);
      break;
    }
    // /hint 是中性求助：只给方向，不落任何证据，按普通对话记录
    const reply =
      line === "/hint"
        ? await converse(
            "/hint",
            "[Hint Request] The student is stuck. Give only one brief directional hint or a single guiding question in Chinese. Do not reveal the full answer.",
          )
        : await converse(line, line);
    console.log(`\n导师> ${reply}\n`);
  }
  input.close();
}

/** 拿到判定结果之后要做的事（落库 + 向用户报告）。
 *
 * unavailable = 判分器故障（LLM 挂了 / 输出解析不了 / 没作答…），不是学生答错：
 * 只登记为未判定项，证据链与「跨天连续 2 次通过」计数原样不动。
 * pass / fail 是真实判定：追加证据；推进到 done 时调 settle 收尾（沉淀教材）。 */
export async function applyOutcome(
  atom: Atom,
  workspace: WorkspaceClient,
  outcome: CheckOutcome,
  settle?: () => Promise<void>,
  at?: string,
): Promise<Verdict> {
  if (outcome.verdict === "unavailable") {
    console.log(`⚠️ 判分故障（未记证据，不影响连续通过计数）· 原因: ${outcome.reason}\n${outcome.detail}\n`);
    await workspace.recordUnjudged(atom.id, atom.check.type, outcome.reason, outcome.detail, at);
    return "unavailable";
  }

  console.log(`${verdictTitle(outcome.verdict)}\n${outcome.detail}\n`);

  await workspace.recordEvidence(atom.id, atom.check.type, outcome.verdict === "pass", outcome.detail.slice(0, 200), at);
  const mastery = await workspace.mastery();
  const state = mastery[atom.id]?.state ?? "?";
  const ev = mastery[atom.id]?.evidence.length ?? 0;
  console.log(`→ 证据已记录（第 ${ev} 条），当前状态: ${state}${state === "done" ? " 🎉 已掌握" : "（跨天连续 2 次同类型通过 → done）"}\n`);

  // done → 自动沉淀教材章节（LLM 不可用时静默降级）
  if (state === "done") await settle?.();
  return outcome.verdict;
}

/** check：执行 KA 检验并写 durable 证据。verify 相对 atoms 目录所在仓的根执行。
 * 返回判定三态；unavailable 表示判分器故障、没有落证据（见 applyOutcome）。 */
export async function runCheckFlow(
  atom: Atom,
  workspace: WorkspaceClient,
  llm: LlmConfig,
  atomsDir: string,
  input: StudyInput,
): Promise<Verdict> {
  console.log(`\n🎯 检验 [${atom.check.type}]: ${atom.check.prompt}`);
  let answer: string | undefined;
  let judgeFn: CheckContext["judge"];

  if (atom.check.type === "code-problem") {
    console.log(`   执行: ${atom.check.verify}\n`);
  } else {
    judgeFn = (q, ref, a) => judge(llm, q, ref, a);
    console.log("你的作答（多行输入，空行结束）:");
    answer = await input.readAnswerMultiline();
    console.log();
  }

  const { join } = await import("node:path");
  const outcome = await runCheck(atom, {
    cwd: join(atomsDir, ".."),
    ...(judgeFn === undefined ? {} : { judge: judgeFn }),
    ...(answer === undefined ? {} : { answer }),
  });

  return applyOutcome(atom, workspace, outcome, settleInto(atom, workspace, llm, atomsDir));
}

/** done 之后自动沉淀教材章节的那一步（LLM 不可用时静默降级）。 */
function settleInto(atom: Atom, workspace: WorkspaceClient, llm: LlmConfig, atomsDir: string): () => Promise<void> {
  return async () => {
    const { join } = await import("node:path");
    const { settleAtom } = await import("./settle.ts");
    // 与 CLI settle 同一约定：atoms 目录同级 content/
    const r = await settleAtom(atom, workspace, llm, join(atomsDir, "..", "content")).catch(() => ({ path: "", written: false }));
    if (r.written) console.log(`→ 已沉淀教材: ${r.path}
`);
  };
}

/** 已有作答内容时直接检验并落库——语音转写之后走这里。与 runCheckFlow 的区别只在作答从哪来。 */
export async function checkAnswered(
  atom: Atom,
  workspace: WorkspaceClient,
  llm: LlmConfig,
  atomsDir: string,
  answer: string,
): Promise<CheckOutcome> {
  const { join } = await import("node:path");
  const outcome = await runCheck(atom, {
    cwd: join(atomsDir, ".."),
    judge: (q, ref, a) => judge(llm, q, ref, a),
    answer,
  });
  await applyOutcome(atom, workspace, outcome, settleInto(atom, workspace, llm, atomsDir));
  return outcome;
}
