/** 摄取：随手丢进来一条链接，拆成候选原子。
 *
 * 生成的只是候选，放在 atoms/.candidates/（加载器不读这个子目录）。入不入库由人定：
 * 四线原子是生成物，新原子要么并进 gen-atoms.ts 的 ROWS，要么作为手写原子放进 atoms/。 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { AtomValidationError, parseAtom, type AtomFile } from "@learnloop/core";
import type { LlmMessage } from "@learnloop/agent";

export type IngestReport = {
  /** 候选文件路径；一个候选都没有时为 undefined */
  readonly path?: string;
  readonly accepted: number;
  /** 模型给了但没通过校验的个数 */
  readonly rejected: number;
};

export type IngestDeps = {
  /** 把链接变成正文 */
  readonly readUrl: (url: string) => Promise<string>;
  /** 一次补全（走现有的 chat 封装或带联网工具的问答） */
  readonly complete: (messages: readonly LlmMessage[]) => Promise<string>;
};

const PROMPT = `你是 LearnLoop 的知识策展人。把下面这份材料拆成知识原子（knowledge atom）：每个原子是一个最小可检验的学习单元，检验必须是口头或几句话能答完的 quiz 或 feynman。

只输出一个 JSON 数组，不要解释，不要 markdown 代码块。每个元素：
{"id": "ka/<小写短横线 slug>", "title": "标题", "kind": "concept" | "algorithm" | "derivation", "deps": ["ka/<本批内或材料里更基础的原子 id>"], "tags": ["<一条线或主题>"], "estimateMin": 30, "check": {"type": "feynman", "prompt": "不看笔记讲清……"}}

要求：
- 3 到 8 个原子，按依赖从浅到深排列；deps 只能引用本批里的原子
- quiz 类型的 check 里要有 "answer" 字段（标准答案），feynman 不要
- check.prompt 写成一句能直接问出口的检验标准
- 忠于材料，不补充材料里没有的内容`;

/** 从模型输出里取出最外层的那个 JSON 数组（容忍前后多余的说明文字）。 */
export function extractJsonArray(raw: string): unknown {
  let depth = 0;
  let start: number | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "[" || ch === "{") {
      if (ch === "[" && depth === 0) start = i;
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (ch === "]" && depth === 0 && start !== undefined) {
        try {
          return JSON.parse(raw.slice(start, i + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** 逐个校验模型给的原子；id 重复的只留第一个。 */
export function validateCandidates(items: unknown): { atoms: AtomFile[]; rejected: number } {
  const atoms: AtomFile[] = [];
  let rejected = 0;
  if (!Array.isArray(items)) return { atoms, rejected };
  const seen = new Set<string>();
  for (const raw of items) {
    try {
      const atom = parseAtom(raw as AtomFile);
      if (seen.has(atom.id)) {
        rejected += 1;
        continue;
      }
      seen.add(atom.id);
      atoms.push(raw as AtomFile);
    } catch (e) {
      if (!(e instanceof AtomValidationError)) throw e;
      rejected += 1;
    }
  }
  return { atoms, rejected };
}

export async function ingestUrl(deps: IngestDeps, url: string, candidatesDir: string, now = new Date()): Promise<IngestReport> {
  const text = await deps.readUrl(url);
  if (text.trim() === "") return { accepted: 0, rejected: 0 };

  const raw = await deps.complete([
    { role: "system", content: PROMPT },
    { role: "user", content: `材料来源：${url}\n\n${text.slice(0, 12_000)}` },
  ]);
  const { atoms, rejected } = validateCandidates(extractJsonArray(raw));
  if (atoms.length === 0) return { accepted: 0, rejected };

  const host = new URL(url).hostname.replace(/^www\./, "");
  // 文件身份带 URL 的稳定短哈希：同日同站不同链接各写各的，同一链接重复摄取是更新不是新增。
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 8);
  const path = join(candidatesDir, `${now.toISOString().slice(0, 10)}-${host}-${hash}.yaml`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    stringify({ version: 1, source: url, generatedAt: now.toISOString(), atoms }, { lineWidth: 100 }),
    "utf8",
  );
  return { path, accepted: atoms.length, rejected };
}

/** 摄取结果怎么跟学生说。 */
export function ingestReply(url: string, report: IngestReport, readError?: string): string {
  if (readError !== undefined) return `🔗 这个链接没读出来：${readError}`;
  if (report.accepted === 0) {
    return `🔗 没能从 ${url} 拆出合格的原子${report.rejected > 0 ? `（${report.rejected} 个没通过校验）` : ""}。`;
  }
  return [
    `🔗 已拆出 ${report.accepted} 个候选原子${report.rejected > 0 ? `，另有 ${report.rejected} 个没通过校验被丢弃` : ""}。`,
    `候选在 ${report.path}（只是候选，没有入库）。`,
    "看过后：要并入四线就加进 scripts/gen-atoms.ts 的 ROWS 再重跑；否则拆成 atoms/<slug>.yaml 放进 atoms/。",
  ].join("\n");
}
