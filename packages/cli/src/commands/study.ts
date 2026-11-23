/** learnloop study <slug> / check <slug>：都需要 LLM 与可写工作区。 */

import { Input, runCheckFlow, studyCommand as startStudySession } from "@learnloop/agent";
import { atomBySlug, fail, loadLlm, openWritable, positional, type CliContext } from "../shared.ts";

export async function studyCommand(ctx: CliContext): Promise<void> {
  const slug = positional(ctx.rest);
  if (slug === undefined) fail("用法: learnloop study <atom-slug>（如 study lc0053）");
  const atom = atomBySlug(ctx.graph, slug);
  const llm = await loadLlm("study");
  const workspace = await openWritable(ctx);
  try {
    await startStudySession(atom, workspace, llm, ctx.atomsDir);
  } finally {
    await workspace.close();
  }
}

export async function checkCommand(ctx: CliContext): Promise<void> {
  const slug = positional(ctx.rest);
  if (slug === undefined) fail("用法: learnloop check <atom-slug>（如 check lc0053）");
  const atom = atomBySlug(ctx.graph, slug);
  const llm = await loadLlm("check");
  const workspace = await openWritable(ctx);
  const input = new Input();
  try {
    await runCheckFlow(atom, workspace, llm, ctx.atomsDir, input);
  } finally {
    input.close();
    await workspace.close();
  }
}
