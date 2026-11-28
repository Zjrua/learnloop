/** 摄取：随手丢进来一条链接或一份文档（PDF / PPT / Word / Markdown），拆成候选原子。
 *
 * 生成的只是候选，放在 atoms/.candidates/（加载器不读这个子目录）。入不入库由人定：
 * 可用 `learnloop candidates check/promote` 校验并提升为手写原子，或用 `--to-rows` 生成 `gen-atoms.ts` 条目。 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { AtomValidationError, localDate, parseAtom, type Atom, type AtomFile } from "@learnloop/core";
import type { LlmMessage } from "@learnloop/agent";

export type IngestReport = {
  /** 候选文件路径；一个候选都没有时为 undefined */
  readonly path?: string;
  readonly accepted: number;
  /** 模型给了但没通过校验（含重名、悬空依赖、环）的个数 */
  readonly rejected: number;
};

export type DocumentIngestDeps = {
  /** 一次补全（走现有的 chat 封装或带联网工具的问答） */
  readonly complete: (messages: readonly LlmMessage[]) => Promise<string>;
};

export type IngestDeps = DocumentIngestDeps & {
  /** 把链接变成正文 */
  readonly readUrl: (url: string) => Promise<string>;
};

export type IngestOptions = {
  readonly now?: Date;
  /** 正式原子图目录：注入提示词让候选 deps 挂接既有图谱，并在校验时放行指向既有原子的 deps */
  readonly existingAtoms?: readonly Atom[];
};

const MAX_CATALOG_ITEMS = 200;

function buildPrompt(existingAtoms?: readonly Atom[]): string {
  const hasCatalog = existingAtoms !== undefined && existingAtoms.length > 0;
  const depRule = hasCatalog
    ? "1. Produce 3 to 8 units ordered from foundational to advanced; `deps` may reference `id` values from the Existing Atom Catalog below OR `id` values present in this same JSON array. Do NOT reuse any existing `id`, and ensure the resulting graph is strictly acyclic (DAG)."
    : "1. Produce 3 to 8 units ordered from foundational to advanced; `deps` may ONLY reference `id` values present in this same JSON array and must form an acyclic DAG.";

  const lines = [
    "You are a curriculum designer decomposing source material into self-contained, testable learning units.",
    "Each unit represents a single core concept, algorithm, or mathematical derivation that can be checked with a short oral/written explanation (`feynman`), a step-by-step derivation (`derivation`), or a factual question (`quiz`).",
    "",
    "## Output Format",
    "Output ONLY a valid JSON array with no surrounding prose or Markdown code fences. Each element must follow this schema:",
    '{"id": "ka/<lowercase-kebab-slug>", "title": "<Chinese title>", "kind": "concept" | "algorithm" | "derivation", "deps": ["ka/<prerequisite-slug>"], "tags": ["<topic-tag>"], "estimateMin": 30, "check": {"type": "feynman" | "quiz" | "derivation", "prompt": "<Chinese check question>", "answer": "<Chinese reference answer, required ONLY when type is quiz>"}}',
    "",
    "## Rules",
    depRule,
    '2. Include `"answer"` inside `check` ONLY when `check.type` is `"quiz"`; omit `"answer"` when `check.type` is `"feynman"` or `"derivation"`.',
    "3. Write `title`, `check.prompt` (and `check.answer` if applicable) in concise, natural Chinese. Make `check.prompt` a direct, standalone question.",
    "4. Stay strictly faithful to the provided material—do not invent facts or topics absent from the source.",
  ];

  if (hasCatalog) {
    lines.push("", "## Existing Atom Catalog (link `deps` here when a candidate builds on an existing prerequisite)");
    for (const atom of existingAtoms.slice(0, MAX_CATALOG_ITEMS)) {
      const tags = atom.tags.length > 0 ? ` [${atom.tags.join(", ")}]` : "";
      lines.push(`- ${atom.id} | ${atom.title}${tags}`);
    }
  }

  return lines.join("\n");
}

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

/** 逐个校验模型给的候选原子：
 *  - schema 通过 parseAtom；
 *  - 批内重复或与 existingIds 重复的丢弃；
 *  - deps 必须指向 existingIds 或批内已通过的原子，无自依赖；
 *  - 通过 Kahn 拓扑排序做环检测：成环及依赖成环/无效节点的候选均被丢弃，其余合法 DAG 候选按拓扑序保留。 */
export function validateCandidates(
  items: unknown,
  existingIds?: ReadonlySet<string>,
): { atoms: AtomFile[]; rejected: number } {
  if (!Array.isArray(items)) return { atoms: [], rejected: 0 };

  let rejected = 0;
  const parsed: { raw: AtomFile; atom: Atom }[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    try {
      const atom = parseAtom(item as AtomFile);
      if (seen.has(atom.id) || existingIds?.has(atom.id) === true) {
        rejected += 1;
        continue;
      }
      seen.add(atom.id);
      parsed.push({ raw: item as AtomFile, atom });
    } catch (e) {
      if (!(e instanceof AtomValidationError)) throw e;
      rejected += 1;
    }
  }

  // 过滤悬空依赖与自依赖，然后对批内边做 Kahn 拓扑排序（天然剥离环和依赖坏节点的下游）
  const byId = new Map<string, { raw: AtomFile; atom: Atom }>();
  for (const entry of parsed) byId.set(entry.atom.id, entry);

  const validCandidates = new Map<string, { raw: AtomFile; atom: Atom; batchDeps: string[] }>();
  for (const entry of parsed) {
    const { atom } = entry;
    const uniqueDeps = [...new Set(atom.deps)];
    let depsValid = true;
    const batchDeps: string[] = [];
    for (const dep of uniqueDeps) {
      if (dep === atom.id) {
        depsValid = false;
        break;
      }
      if (existingIds?.has(dep) === true) continue;
      if (byId.has(dep)) {
        batchDeps.push(dep);
      } else {
        depsValid = false;
        break;
      }
    }
    if (!depsValid) {
      rejected += 1;
      continue;
    }
    validCandidates.set(atom.id, { ...entry, batchDeps });
  }

  // 去掉指向在上一轮已被踢掉的候选的节点（通过 Kahn 边的缺失自动体现：先把有效入度算好）
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const eligible = new Set<string>();

  for (const [id, entry] of validCandidates) {
    // 若某个批内 dep 在上一轮因自身非法被踢掉，当前节点也应被踢掉
    if (entry.batchDeps.some((d) => !validCandidates.has(d))) {
      rejected += 1;
      continue;
    }
    eligible.add(id);
  }

  for (const id of eligible) {
    const entry = validCandidates.get(id)!;
    const activeDeps = entry.batchDeps.filter((d) => eligible.has(d));
    if (activeDeps.length !== entry.batchDeps.length) {
      // 上游在 eligible 阶段被踢掉：先设一个不可归零的哨兵入度，循环里不会入队，最后统一计入 rejected
      indeg.set(id, Number.POSITIVE_INFINITY);
      continue;
    }
    indeg.set(id, activeDeps.length);
    for (const d of activeDeps) {
      const list = dependents.get(d) ?? [];
      list.push(id);
      dependents.set(d, list);
    }
  }

  const queue: string[] = [];
  for (const id of eligible) {
    if (indeg.get(id) === 0) queue.push(id);
  }

  const atoms: AtomFile[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const entry = validCandidates.get(id)!;
    atoms.push(entry.raw);
    for (const next of dependents.get(id) ?? []) {
      const nextDeg = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  // 没进入拓扑序的（成环节点或其下游）计入 rejected
  rejected += eligible.size - atoms.length;

  return { atoms, rejected };
}

function sanitizeFilenameSlug(name: string): string {
  const withoutExt = name.replace(/\.[^.\\/]+$/, "");
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug === "" ? "document" : slug;
}

/** 文档摄取：输入已解析的文档名称与文本，结合既有图谱拆出候选原子并写入 candidatesDir。 */
export async function ingestDocument(
  deps: DocumentIngestDeps,
  source: { readonly name: string; readonly content: string },
  candidatesDir: string,
  options: IngestOptions = {},
): Promise<IngestReport> {
  if (source.content.trim() === "") return { accepted: 0, rejected: 0 };

  const now = options.now ?? new Date();
  const existingAtoms = options.existingAtoms;
  const existingIds = existingAtoms === undefined ? undefined : new Set(existingAtoms.map((a) => a.id));

  const raw = await deps.complete([
    { role: "system", content: buildPrompt(existingAtoms) },
    { role: "user", content: `Source Document: ${source.name}\n\n${source.content.slice(0, 24_000)}` },
  ]);
  const { atoms, rejected } = validateCandidates(extractJsonArray(raw), existingIds);
  if (atoms.length === 0) return { accepted: 0, rejected };

  const slug = sanitizeFilenameSlug(source.name);
  const path = join(candidatesDir, `${localDate(now)}-${slug}.yaml`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    stringify({ version: 1, source: source.name, generatedAt: now.toISOString(), atoms }, { lineWidth: 100 }),
    "utf8",
  );
  return { path, accepted: atoms.length, rejected };
}

export async function ingestUrl(
  deps: IngestDeps,
  url: string,
  candidatesDir: string,
  nowOrOptions: Date | IngestOptions = new Date(),
): Promise<IngestReport> {
  const options: IngestOptions = nowOrOptions instanceof Date ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? new Date();
  const existingAtoms = options.existingAtoms;
  const existingIds = existingAtoms === undefined ? undefined : new Set(existingAtoms.map((a) => a.id));

  const text = await deps.readUrl(url);
  if (text.trim() === "") return { accepted: 0, rejected: 0 };

  const raw = await deps.complete([
    { role: "system", content: buildPrompt(existingAtoms) },
    { role: "user", content: `Source URL: ${url}\n\n${text.slice(0, 12_000)}` },
  ]);
  const { atoms, rejected } = validateCandidates(extractJsonArray(raw), existingIds);
  if (atoms.length === 0) return { accepted: 0, rejected };

  const host = new URL(url).hostname.replace(/^www\./, "");
  const path = join(candidatesDir, `${localDate(now)}-${host}.yaml`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    stringify({ version: 1, source: url, generatedAt: now.toISOString(), atoms }, { lineWidth: 100 }),
    "utf8",
  );
  return { path, accepted: atoms.length, rejected };
}

/** 摄取结果怎么跟学生说。 */
export function ingestReply(source: string, report: IngestReport, readError?: string): string {
  const isUrl = /^https?:\/\//i.test(source);
  const icon = isUrl ? "🔗" : "📄";
  if (readError !== undefined) return `${icon} 这个${isUrl ? "链接" : "文档"}没读出来：${readError}`;
  if (report.accepted === 0) {
    return `${icon} 没能从 ${source} 拆出合格的原子${report.rejected > 0 ? `（${report.rejected} 个没通过校验）` : ""}。`;
  }
  return [
    `${icon} 已拆出 ${report.accepted} 个候选原子${report.rejected > 0 ? `，另有 ${report.rejected} 个没通过校验被丢弃` : ""}。`,
    `候选在 ${report.path}（只是候选，没有入库）。`,
    "看过后：运行 learnloop candidates check/promote 校验并入库；四线原子加 --to-rows 并进 scripts/gen-atoms.ts 的 ROWS 再重跑。",
  ].join("\n");
}
