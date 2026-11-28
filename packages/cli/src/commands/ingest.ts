/** learnloop ingest <URL或本地文件> [--purpose rich_layout_recognition|text_recognition|user_data]
 *
 * 将网页链接或本地文档（PDF / PPT / Word / Markdown / TXT）拆解为候选原子写入 atoms/.candidates/，
 * 同时注入现有正式原子图目录，让候选原子的 deps 准确挂接既有图谱。 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Atom } from "@learnloop/core";
import {
  chat,
  fetchPageText,
  loadVoiceConfig,
  parseDocumentFile,
  type DocumentPurpose,
  type LlmMessage,
  type VoiceConfig,
} from "@learnloop/agent";
import { ingestDocument, ingestReply, ingestUrl, type IngestReport } from "@learnloop/daemon";
import { fail, loadLlm, optionValue, type CliContext } from "../shared.ts";

const INGEST_VALUE_FLAGS = new Set(["--atoms", "--db", "--purpose"]);
const VALID_PURPOSES = new Set<DocumentPurpose>(["rich_layout_recognition", "text_recognition", "user_data"]);

function firstPositional(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (INGEST_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("--")) return arg;
  }
  return undefined;
}

export type IngestRunnerDeps = {
  readonly readUrl: (url: string) => Promise<string>;
  readonly parseDoc: (filePath: string, purpose?: DocumentPurpose) => Promise<{ filename: string; text: string }>;
  readonly complete: (messages: readonly LlmMessage[]) => Promise<string>;
  readonly now?: Date;
};

export type IngestCliResult =
  | { readonly ok: true; readonly report: IngestReport; readonly output: string }
  | { readonly ok: false; readonly error: string };

/** 纯逻辑执行器（供 CLI 与单测共用，不直接 process.exit）。 */
export async function runIngestCli(
  rest: readonly string[],
  options: {
    readonly atomsDir: string;
    readonly existingAtoms: readonly Atom[];
    readonly deps: IngestRunnerDeps;
  },
): Promise<IngestCliResult> {
  const target = firstPositional(rest);
  if (target === undefined) {
    return {
      ok: false,
      error: "用法: learnloop ingest <URL或本地文件> [--purpose rich_layout_recognition|text_recognition|user_data]",
    };
  }

  const rawPurpose = optionValue(rest, "--purpose");
  let purpose: DocumentPurpose | undefined;
  if (rawPurpose !== undefined) {
    if (!VALID_PURPOSES.has(rawPurpose as DocumentPurpose)) {
      return {
        ok: false,
        error: `--purpose 必须是 rich_layout_recognition / text_recognition / user_data 之一（收到: ${rawPurpose}）`,
      };
    }
    purpose = rawPurpose as DocumentPurpose;
  }

  const candidatesDir = join(options.atomsDir, ".candidates");
  const ingestOpts = {
    ...(options.deps.now === undefined ? {} : { now: options.deps.now }),
    existingAtoms: options.existingAtoms,
  };

  if (/^https?:\/\//i.test(target)) {
    try {
      const report = await ingestUrl(
        { readUrl: options.deps.readUrl, complete: options.deps.complete },
        target,
        candidatesDir,
        ingestOpts,
      );
      return { ok: true, report, output: ingestReply(target, report) };
    } catch (e) {
      return { ok: false, error: ingestReply(target, { accepted: 0, rejected: 0 }, (e as Error).message) };
    }
  }

  if (!existsSync(target)) {
    return { ok: false, error: `文件不存在: ${target}` };
  }

  try {
    const parsed = await options.deps.parseDoc(target, purpose);
    const report = await ingestDocument(
      { complete: options.deps.complete },
      { name: parsed.filename, content: parsed.text },
      candidatesDir,
      ingestOpts,
    );
    return { ok: true, report, output: ingestReply(parsed.filename, report) };
  } catch (e) {
    return { ok: false, error: ingestReply(target, { accepted: 0, rejected: 0 }, (e as Error).message) };
  }
}

export async function ingestCommand(ctx: CliContext): Promise<void> {
  const llm = await loadLlm("ingest");
  const voice: VoiceConfig | undefined = loadVoiceConfig();
  const res = await runIngestCli(ctx.rest, {
    atomsDir: ctx.atomsDir,
    existingAtoms: [...ctx.graph.atoms.values()],
    deps: {
      readUrl: (url) => fetchPageText(url),
      parseDoc: async (filePath, purpose) => {
        const doc = await parseDocumentFile(filePath, voice, purpose === undefined ? undefined : { purpose });
        return { filename: doc.filename, text: doc.text };
      },
      complete: (messages) => chat(llm, messages, 4000),
    },
  });
  if (!res.ok) fail(res.error);
  console.log(res.output);
}

export const cmdIngest = ingestCommand;
