/** study / check 命令的会话态与流程。 */

import { createInterface } from "node:readline/promises";
import type { Atom } from "@learnloop/core";
import type { AtomMastery, Workspace } from "@learnloop/durable";
import { type LlmConfig, type LlmMessage } from "./llm.ts";
import { guideTurn, judge, type JudgeResult } from "./tutor.ts";
import { runCheck } from "./check.ts";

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
  const last = record.evidence.at(-1)?.passed === true ? "通过" : "未通过";
  let line = `${record.state}，已有 ${record.evidence.length} 条证据，最近: ${last}`;
  const failNotes = record.evidence
    .filter((e) => !e.passed && e.note !== undefined && e.note !== "")
    .slice(-2)
    .map((e) => e.note);
  if (failNotes.length > 0) {
    line += `\n此前未通过的反馈（教学时优先补这些弱项）：\n${failNotes.map((n) => `- ${n}`).join("\n")}`;
  }
  return line;
}

/** study：多轮陪学对话。/check 退出并进入检验，/quit 直接退出。 */
export async function studyCommand(
  atom: Atom,
  workspace: Workspace,
  llm: LlmConfig,
  atomsDir: string,
): Promise<void> {
  const mastery = await workspace.mastery();
  const record = mastery[atom.id];
  const masteryLine = buildMasteryLine(record);

  console.log(`\n📚 ${atom.title} [${atom.kind}] — ${masteryLine}`);
  console.log(`   检验标准: ${atom.check.prompt}`);
  console.log(`   命令: /check 进入检验 · /quit 退出\n`);

  const conversationId = await workspace.newConversation();
  await workspace.appendEntry(conversationId, "meta", [
    { role: "user", content: `[study session] ${atom.id}` },
  ]);

  const history: LlmMessage[] = [];
  const input = new Input();
  for (;;) {
    const line = await input.ask("你> ");
    if (line === "/quit") {
      console.log("（退出学习会话）");
      break;
    }
    if (line === "") {
      if (process.stdin.readableEnded) {
        console.log("（输入结束，退出学习会话）");
        break;
      }
      continue;
    }
    if (line === "/check") {
      await runCheckFlow(atom, workspace, llm, atomsDir, input);
      break;
    }
    const reply = await guideTurn(llm, atom, history, line, masteryLine);
    history.push({ role: "user", content: line }, { role: "assistant", content: reply });
    await workspace.appendEntry(conversationId, "turn", [
      { role: "user", content: line },
      { role: "assistant", content: reply },
    ]);
    console.log(`\n导师> ${reply}\n`);
  }
  input.close();
}

/** check：执行 KA 检验并写 durable 证据。verify 相对 atoms 目录所在仓的根执行。 */
export async function runCheckFlow(
  atom: Atom,
  workspace: Workspace,
  llm: LlmConfig,
  atomsDir: string,
  input: Input,
): Promise<boolean> {
  console.log(`\n🎯 检验 [${atom.check.type}]: ${atom.check.prompt}`);
  let answer: string | undefined;
  let judgeFn: ((q: string, ref: string, a: string) => Promise<JudgeResult>) | undefined;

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

  const icon = outcome.passed ? "✅ 通过" : "❌ 未通过";
  console.log(`${icon}\n${outcome.detail}\n`);

  await workspace.recordEvidence(atom.id, atom.check.type, outcome.passed, outcome.detail.slice(0, 200));
  const mastery = await workspace.mastery();
  const state = mastery[atom.id]?.state ?? "?";
  const ev = mastery[atom.id]?.evidence.length ?? 0;
  console.log(`→ 证据已记录（第 ${ev} 条），当前状态: ${state}${state === "done" ? " 🎉 已掌握" : "（连续 2 次同类型通过 → done）"}\n`);

  // done → 自动沉淀教材章节（LLM 不可用时静默降级）
  if (state === "done") {
    const { settleAtom } = await import("./settle.ts");
    // 与 CLI settle 同一约定：atoms 目录同级 content/
    const contentDir = join(atomsDir, "..", "content");
    const r = await settleAtom(atom, workspace, llm, contentDir).catch(() => ({ path: "", written: false }));
    if (r.written) console.log(`→ 已沉淀教材: ${r.path}\n`);
  }
  return outcome.passed;
}
