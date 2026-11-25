/** learnloop study <slug> / check <slug> [--voice <file>]：都需要 LLM 与可写工作区。 */

import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import {
  Input,
  checkAnswered,
  deepseekAsr,
  loadVoiceConfig,
  runCheckFlow,
  studyCommand as startStudySession,
} from "@learnloop/agent";
import { atomBySlug, fail, loadLlm, openWritable, optionValue, positional, type CliContext } from "../shared.ts";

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
  if (slug === undefined) fail("用法: learnloop check <atom-slug> [--voice <音频文件>]（如 check lc0053）");
  const atom = atomBySlug(ctx.graph, slug);
  // 选项先解析：参数不对就不去读配置、开库
  const voiceFile = optionValue(ctx.rest, "--voice");
  const llm = await loadLlm("check");
  const workspace = await openWritable(ctx);

  // 语音作答：先转写成文字，再走和打字一样的检验
  if (voiceFile !== undefined) {
    const voice = loadVoiceConfig();
    if (voice === undefined) fail("语音检验需要 DEEPSEEK_API_KEY（DeepSeek 的语音识别接口）");
    try {
      const bytes = await readFile(voiceFile);
      console.log(`🎙️ 转写 ${voiceFile} …`);
      const answer = (await deepseekAsr(voice)({ bytes, filename: basename(voiceFile) })).trim();
      console.log(`听到：${answer}\n`);
      if (answer === "") fail("这段语音里没有听出文字");
      await checkAnswered(atom, workspace, llm, ctx.atomsDir, answer);
    } finally {
      await workspace.close();
    }
    return;
  }

  const input = new Input();
  try {
    await runCheckFlow(atom, workspace, llm, ctx.atomsDir, input);
  } finally {
    input.close();
    await workspace.close();
  }
}
