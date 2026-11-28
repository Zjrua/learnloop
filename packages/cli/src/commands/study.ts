/** learnloop study <slug> / check <slug> [--voice <音频> | --image <图片> | --answer-file <文件>]：都需要 LLM 与可写工作区。 */

import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import type { Atom, Verdict } from "@learnloop/core";
import type { WorkspaceClient } from "@learnloop/durable";
import {
  Input,
  applyOutcome,
  checkAnswered,
  deepseekAsr,
  inferMimeType,
  loadVoiceConfig,
  ocrImage,
  runCheckFlow,
  studyCommand as startStudySession,
  type LlmConfig,
  type OcrResult,
  type VisionFallbackConfig,
  type VoiceConfig,
} from "@learnloop/agent";
import { atomBySlug, fail, loadLlm, openWritable, optionValue, positional, type CliContext } from "../shared.ts";

const CHECK_VALUE_FLAGS = new Set(["--atoms", "--db", "--voice", "--image", "--answer-file"]);

function checkPositional(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (CHECK_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("--")) return arg;
  }
  return undefined;
}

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

export type NonInteractiveCheckDeps = {
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly readText: (path: string) => Promise<string>;
  readonly transcribe?: (audio: { readonly bytes: Uint8Array; readonly filename: string }) => Promise<string>;
  readonly ocr?: (image: { readonly bytes: Uint8Array; readonly filename: string; readonly mimeType: string }) => Promise<OcrResult>;
  readonly checkAnswer: (answer: string) => Promise<Verdict>;
  readonly log?: (line: string) => void;
};

/** 处理 --voice / --image / --answer-file 非交互作答路径（可单测）。
 *  OCR 失败或识别为空时落三态 unavailable（不写假证据，不打断连续通过计数）。 */
export async function runNonInteractiveCheck(
  atom: Atom,
  workspace: WorkspaceClient,
  mode: { readonly kind: "voice" | "image" | "answer-file"; readonly path: string },
  deps: NonInteractiveCheckDeps,
): Promise<{ readonly ok: true; readonly verdict: Verdict } | { readonly ok: false; readonly error: string }> {
  const log = deps.log ?? ((line: string) => console.log(line));

  if (mode.kind === "voice") {
    if (deps.transcribe === undefined) {
      return { ok: false, error: "语音检验需要 DEEPSEEK_API_KEY（DeepSeek 的语音识别接口）" };
    }
    const bytes = await deps.readBytes(mode.path);
    log(`🎙️ 转写 ${mode.path} …`);
    const answer = (await deps.transcribe({ bytes, filename: basename(mode.path) })).trim();
    log(`听到：${answer}\n`);
    if (answer === "") return { ok: false, error: "这段语音里没有听出文字" };
    return { ok: true, verdict: await deps.checkAnswer(answer) };
  }

  if (mode.kind === "image") {
    if (deps.ocr === undefined) {
      return { ok: false, error: "图片检验需要 DEEPSEEK_API_KEY（DeepSeek OCR 接口）或 LEARNLOOP_VISION_MODEL" };
    }
    const bytes = await deps.readBytes(mode.path);
    const filename = basename(mode.path);
    const mimeType = inferMimeType(filename, "image/png");
    log(`📷 识别图片 ${mode.path} …`);
    let ocrResult: OcrResult;
    try {
      ocrResult = await deps.ocr({ bytes, filename, mimeType });
    } catch (e) {
      const verdict = await applyOutcome(atom, workspace, {
        verdict: "unavailable",
        reason: "faulted",
        detail: `图片 OCR 识别失败：${e instanceof Error ? e.message : String(e)}`,
      });
      return { ok: true, verdict };
    }
    const answer = ocrResult.text.trim();
    if (answer === "") {
      const verdict = await applyOutcome(atom, workspace, {
        verdict: "unavailable",
        reason: "nothing_to_answer",
        detail: "图片中没有识别出有效文字或公式",
      });
      return { ok: true, verdict };
    }
    log(`📝 识别内容（${ocrResult.engine}）：\n${answer}\n`);
    return { ok: true, verdict: await deps.checkAnswer(answer) };
  }

  const answer = (await deps.readText(mode.path)).trim();
  if (answer === "") {
    const verdict = await applyOutcome(atom, workspace, {
      verdict: "unavailable",
      reason: "nothing_to_answer",
      detail: `作答文件为空：${mode.path}`,
    });
    return { ok: true, verdict };
  }
  log(`📄 读取作答文件 ${mode.path}（${answer.length} 字）\n`);
  return { ok: true, verdict: await deps.checkAnswer(answer) };
}

function visionFallbackFromEnv(llm: LlmConfig, env: Record<string, string | undefined> = process.env): VisionFallbackConfig | undefined {
  const model = env.LEARNLOOP_VISION_MODEL;
  if (model === undefined || model.trim() === "") return undefined;
  return {
    baseUrl: (env.LEARNLOOP_VISION_BASE_URL ?? llm.baseUrl).replace(/\/$/, ""),
    apiKey: env.LEARNLOOP_VISION_API_KEY ?? llm.apiKey,
    model: model.trim(),
  };
}

export async function checkCommand(ctx: CliContext): Promise<void> {
  const slug = checkPositional(ctx.rest);
  if (slug === undefined) {
    fail("用法: learnloop check <atom-slug> [--voice <音频> | --image <图片> | --answer-file <文件>]（如 check lc0053）");
  }
  const atom = atomBySlug(ctx.graph, slug);
  const voiceFile = optionValue(ctx.rest, "--voice");
  const imageFile = optionValue(ctx.rest, "--image");
  const answerFile = optionValue(ctx.rest, "--answer-file");

  const modes: { readonly kind: "voice" | "image" | "answer-file"; readonly path: string }[] = [
    ...(voiceFile === undefined ? [] : [{ kind: "voice" as const, path: voiceFile }]),
    ...(imageFile === undefined ? [] : [{ kind: "image" as const, path: imageFile }]),
    ...(answerFile === undefined ? [] : [{ kind: "answer-file" as const, path: answerFile }]),
  ];
  if (modes.length > 1) {
    fail("--voice、--image、--answer-file 一次只能选一个");
  }

  const llm = await loadLlm("check");
  const workspace = await openWritable(ctx);

  const mode = modes[0];
  if (mode !== undefined) {
    const voice: VoiceConfig | undefined = loadVoiceConfig();
    const visionFallback = visionFallbackFromEnv(llm);
    try {
      const res = await runNonInteractiveCheck(atom, workspace, mode, {
        readBytes: async (p) => new Uint8Array(await readFile(p)),
        readText: (p) => readFile(p, "utf8"),
        ...(voice === undefined ? {} : { transcribe: deepseekAsr(voice) }),
        ...(voice === undefined && visionFallback === undefined
          ? {}
          : {
              ocr: (img) =>
                ocrImage(img, voice, visionFallback === undefined ? {} : { visionFallback }),
            }),
        checkAnswer: async (answer) => (await checkAnswered(atom, workspace, llm, ctx.atomsDir, answer)).verdict,
      });
      if (!res.ok) fail(res.error);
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

export const cmdCheck = checkCommand;
