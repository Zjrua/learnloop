/** 候选原子策展（M11b）：列出、预览、图谱校验并提升 atoms/.candidates/*.yaml 至正式原子库或生成 ROWS 条目。
 *
 * 纪律：
 *  - 所有提升前必须通过 parseAtom 与 buildGraph([...liveAtoms, ...candidates]) 全图无环校验；
 *  - 四线原子由 scripts/gen-atoms.ts 的 ROWS 生成（tests/atoms-library.test.ts 逐字守卫），
 *    因此默认拒绝覆盖任何 ROWS 已登记的 slug，除非显式使用 --to-rows 输出可粘贴的 Row 片段。 */

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import {
  AtomValidationError,
  GraphError,
  buildGraph,
  parseAtom,
  type Atom,
  type AtomFile,
  type MaterialRef,
} from "@learnloop/core";

export type CandidateBatchFile = {
  readonly path: string;
  readonly filename: string;
  readonly version: number;
  readonly source: string;
  readonly generatedAt: string;
  readonly rawAtoms: readonly unknown[];
};

export type CandidateFileSummary = {
  readonly filename: string;
  readonly path: string;
  readonly source: string;
  readonly generatedAt: string;
  readonly count: number;
  readonly error?: string;
};

export type CandidateValidationResult = {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly atoms: readonly Atom[];
};

export type PromoteOptions = {
  readonly candidatesDir: string;
  readonly atomsDir: string;
  readonly file: string;
  /** 只提升单个原子（支持 slug 或 ka/<slug>）；省略则提升整批 */
  readonly slug?: string;
  /** 输出可粘贴到 scripts/gen-atoms.ts ROWS 的代码片段，不直接写 atoms/*.yaml */
  readonly toRows?: boolean;
  /** 预览模式：只校验与生成目标清单，不落盘 */
  readonly dryRun?: boolean;
  /** scripts/gen-atoms.ts 路径（默认 <atomsDir>/../scripts/gen-atoms.ts） */
  readonly genAtomsPath?: string;
  /** 正式原子列表（省略则从 atomsDir 自动读取） */
  readonly liveAtoms?: readonly Atom[];
};

export type PromoteResult =
  | {
      readonly ok: true;
      readonly written: readonly string[];
      readonly rowsSnippet?: string;
      readonly atoms: readonly Atom[];
      readonly warnings: readonly string[];
      readonly dryRun: boolean;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly warnings: readonly string[];
    };

function normalizeRawAtom(raw: unknown): AtomFile {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {} as AtomFile;
  }
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.estimateMin === undefined && obj.estimate_min !== undefined) {
    obj.estimateMin = obj.estimate_min;
  }
  return obj as unknown as AtomFile;
}

/** 把 slug 规范为不带 ka/ 前缀的形式。 */
export function bareSlug(idOrSlug: string): string {
  return idOrSlug.startsWith("ka/") ? idOrSlug.slice(3) : idOrSlug;
}

/** 解析候选文件路径：允许绝对路径、相对工作目录路径、或 candidatesDir 下的文件名（可省略 .yaml）。 */
export function resolveCandidateFilePath(candidatesDir: string, file: string): string {
  if (isAbsolute(file) || existsSync(file)) return resolve(file);
  const direct = join(candidatesDir, file);
  if (existsSync(direct)) return direct;
  if (!file.endsWith(".yaml") && !file.endsWith(".yml")) {
    const withYaml = join(candidatesDir, `${file}.yaml`);
    if (existsSync(withYaml)) return withYaml;
  }
  return direct;
}

/** 读取单个候选批次文件（由 ingest.ts 写出的 YAML）。 */
export async function loadCandidateFile(filePath: string): Promise<CandidateBatchFile> {
  const content = await readFile(filePath, "utf8");
  const parsed = parse(content) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`候选文件格式无效（顶层必须是映射）: ${filePath}`);
  }
  const doc = parsed as Record<string, unknown>;
  if (!Array.isArray(doc.atoms)) {
    throw new Error(`候选文件缺少 atoms 数组: ${filePath}`);
  }
  return {
    path: filePath,
    filename: basename(filePath),
    version: typeof doc.version === "number" ? doc.version : 1,
    source: typeof doc.source === "string" ? doc.source : "",
    generatedAt: typeof doc.generatedAt === "string" ? doc.generatedAt : "",
    rawAtoms: doc.atoms,
  };
}

/** 列出 candidatesDir 下的所有候选 YAML 文件摘要；目录不存在返回空数组。 */
export async function listCandidateFiles(candidatesDir: string): Promise<CandidateFileSummary[]> {
  let entries: string[];
  try {
    entries = (await readdir(candidatesDir)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const summaries: CandidateFileSummary[] = [];
  for (const filename of entries) {
    const path = join(candidatesDir, filename);
    try {
      const batch = await loadCandidateFile(path);
      summaries.push({
        filename,
        path,
        source: batch.source,
        generatedAt: batch.generatedAt,
        count: batch.rawAtoms.length,
      });
    } catch (e) {
      summaries.push({
        filename,
        path,
        source: "",
        generatedAt: "",
        count: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return summaries;
}

/** 校验一批候选原子：
 *  1. 逐个用 parseAtom 校验 schema（兼容 estimate_min）；
 *  2. 拒绝批内重复及与 liveAtoms 的重名；
 *  3. 检查所有 deps 必须落在 liveAtoms ∪ 本批候选内且无自依赖；
 *  4. 用 buildGraph([...liveAtoms, ...candidates]) 做全图环检测。 */
export function validateCandidateBatch(
  candidates: readonly unknown[],
  liveAtoms: readonly Atom[],
): CandidateValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const atoms: Atom[] = [];

  if (candidates.length === 0) {
    return { ok: false, errors: ["候选列表为空"], warnings: [], atoms: [] };
  }

  const liveIds = new Set(liveAtoms.map((a) => a.id));
  const batchIds = new Set<string>();

  for (let i = 0; i < candidates.length; i++) {
    const raw = normalizeRawAtom(candidates[i]);
    let atom: Atom;
    try {
      atom = parseAtom(raw);
    } catch (e) {
      if (e instanceof AtomValidationError) {
        errors.push(`[#${i + 1}] ${e.message}`);
      } else {
        errors.push(`[#${i + 1}] ${e instanceof Error ? e.message : String(e)}`);
      }
      continue;
    }

    if (batchIds.has(atom.id)) {
      errors.push(`批内原子 id 重复: ${atom.id}`);
      continue;
    }
    if (liveIds.has(atom.id)) {
      errors.push(`原子 id 已存在于正式原子库: ${atom.id}`);
      continue;
    }
    batchIds.add(atom.id);
    atoms.push(atom);
  }

  const allValidIds = new Set<string>([...liveIds, ...batchIds]);
  for (const atom of atoms) {
    for (const dep of atom.deps) {
      if (dep === atom.id) {
        errors.push(`${atom.id} 自依赖`);
      } else if (!allValidIds.has(dep)) {
        errors.push(`${atom.id} 依赖了不存在的原子: ${dep}`);
      }
    }
    if (atom.tags.length === 0) warnings.push(`${atom.id} 未设置 tags`);
    if (atom.deps.length === 0) warnings.push(`${atom.id} 没有前置依赖（将作为图根原子）`);
    if (atom.estimateMin < 5 || atom.estimateMin > 240) {
      warnings.push(`${atom.id} 的 estimateMin=${atom.estimateMin} 超出常规范围（5–240 分钟）`);
    }
  }

  if (errors.length === 0) {
    try {
      buildGraph([...liveAtoms, ...atoms]);
    } catch (e) {
      errors.push(e instanceof GraphError ? e.message : String(e));
    }
  }

  return { ok: errors.length === 0, errors, warnings, atoms };
}

/** 读取 scripts/gen-atoms.ts 里 ROWS 声明的所有 slug（避免误覆盖四线生成物）。 */
export async function readGenAtomsSlugs(genAtomsPath: string): Promise<Set<string>> {
  let content: string;
  try {
    content = await readFile(genAtomsPath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw e;
  }
  const slugs = new Set<string>();
  const rowsIdx = content.indexOf("export const ROWS");
  const slice = rowsIdx >= 0 ? content.slice(rowsIdx) : content;
  const re = /\bslug:\s*["']([\w-]+)["']/g;
  for (let m = re.exec(slice); m !== null; m = re.exec(slice)) {
    if (m[1] !== undefined) slugs.add(m[1]);
  }
  return slugs;
}

/** 读取正式 atoms 目录下的所有原子（供 promoteCandidates 在未传 liveAtoms 时自用）。 */
async function loadLiveAtomsFromDir(atomsDir: string): Promise<Atom[]> {
  let files: string[];
  try {
    files = (await readdir(atomsDir)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const atoms: Atom[] = [];
  for (const f of files) {
    const raw = await readFile(join(atomsDir, f), "utf8");
    const parsed = parse(raw) as unknown;
    atoms.push(parseAtom(normalizeRawAtom(parsed)));
  }
  return atoms;
}

/** 把单个原子序列化为可直接落盘到 atoms/<slug>.yaml 的干净 YAML。 */
export function serializeAtomYaml(atom: Atom, source?: string): string {
  const materials: MaterialRef[] = [...atom.materials];
  if (source !== undefined && source.trim() !== "") {
    const alreadyHas = materials.some((m) => m.ref === source);
    if (!alreadyHas) {
      materials.push({
        type: /^https?:\/\//i.test(source) ? "url" : "file",
        ref: source,
      });
    }
  }

  const checkDoc: Record<string, unknown> = {
    type: atom.check.type,
    prompt: atom.check.prompt,
    ...(atom.check.verify === undefined ? {} : { verify: atom.check.verify }),
    ...(atom.check.answer === undefined ? {} : { answer: atom.check.answer }),
  };

  const doc: Record<string, unknown> = {
    id: atom.id,
    title: atom.title,
    kind: atom.kind,
    ...(atom.deps.length > 0 ? { deps: [...atom.deps] } : {}),
    estimate_min: atom.estimateMin,
    ...(atom.tags.length > 0 ? { tags: [...atom.tags] } : {}),
    ...(materials.length > 0 ? { materials } : {}),
    check: checkDoc,
  };
  return stringify(doc, { lineWidth: 100 });
}

const KNOWN_LINES = ["ml", "agent", "eval", "arch", "quant"] as const;

function inferLine(atom: Atom): string {
  const slug = bareSlug(atom.id);
  for (const line of KNOWN_LINES) {
    if (slug.startsWith(`${line}-`) || atom.tags.includes(line)) return line;
  }
  return atom.tags[0] ?? "ml";
}

/** 把候选原子渲染为可直接粘贴进 scripts/gen-atoms.ts ROWS 的 TypeScript Row 对象字面量。 */
export function formatRowSnippet(atoms: readonly Atom[], source?: string): string {
  const entries = atoms.map((atom) => {
    const slug = bareSlug(atom.id);
    const line = inferLine(atom);
    const tags = atom.tags.filter((t) => t !== line);
    const deps = atom.deps.map(bareSlug);
    const primaryMaterial = atom.materials[0]?.ref ?? source ?? "TODO: path/to/material";
    const extraMaterials = atom.materials.slice(1);
    const lines = [
      "  {",
      `    slug: ${JSON.stringify(slug)}, title: ${JSON.stringify(atom.title)},`,
      `    kind: ${JSON.stringify(atom.kind)}, line: ${JSON.stringify(line)}, tags: ${JSON.stringify(tags)}, deps: ${JSON.stringify(deps)}, estimateMin: ${atom.estimateMin},`,
      `    checkType: ${JSON.stringify(atom.check.type)},`,
      `    prompt: ${JSON.stringify(atom.check.prompt)},`,
      `    material: ${JSON.stringify(primaryMaterial)},`,
    ];
    if (extraMaterials.length > 0) {
      lines.push(`    extraMaterials: ${JSON.stringify(extraMaterials)},`);
    }
    lines.push("  },");
    return lines.join("\n");
  });
  return entries.join("\n");
}

/** 将候选文件中的全部或指定原子提升至正式原子库（atoms/<slug>.yaml），或生成 scripts/gen-atoms.ts ROWS 片段。 */
export async function promoteCandidates(options: PromoteOptions): Promise<PromoteResult> {
  const filePath = resolveCandidateFilePath(options.candidatesDir, options.file);
  let batch: CandidateBatchFile;
  try {
    batch = await loadCandidateFile(filePath);
  } catch (e) {
    return { ok: false, errors: [e instanceof Error ? e.message : String(e)], warnings: [] };
  }

  let selectedRaw: readonly unknown[] = batch.rawAtoms;
  if (options.slug !== undefined) {
    const wantId = `ka/${bareSlug(options.slug)}`;
    const matched = batch.rawAtoms.filter((raw) => {
      if (raw === null || typeof raw !== "object") return false;
      const rawId = (raw as Record<string, unknown>).id;
      return typeof rawId === "string" && (rawId === wantId || bareSlug(rawId) === bareSlug(options.slug!));
    });
    if (matched.length === 0) {
      return { ok: false, errors: [`候选文件 ${batch.filename} 中不存在原子: ${wantId}`], warnings: [] };
    }
    selectedRaw = matched;
  }

  const liveAtoms = options.liveAtoms ?? (await loadLiveAtomsFromDir(options.atomsDir));
  const genAtomsPath = options.genAtomsPath ?? resolve(options.atomsDir, "..", "scripts", "gen-atoms.ts");
  const rowsSlugs = await readGenAtomsSlugs(genAtomsPath);

  const selectedSlugs = new Set<string>();
  for (const raw of selectedRaw) {
    if (raw !== null && typeof raw === "object" && typeof (raw as Record<string, unknown>).id === "string") {
      selectedSlugs.add(bareSlug((raw as Record<string, unknown>).id as string));
    }
  }

  const extraWarnings: string[] = [];
  const blockingErrors: string[] = [];

  for (const slug of selectedSlugs) {
    if (rowsSlugs.has(slug)) {
      if (options.toRows === true) {
        extraWarnings.push(`ka/${slug} 已存在于 scripts/gen-atoms.ts ROWS，输出片段供人工替换/更新`);
      } else {
        blockingErrors.push(
          `ka/${slug} 属于 scripts/gen-atoms.ts ROWS 生成物，禁止直接写入 atoms/${slug}.yaml（会破坏同步守卫）；请改用 --to-rows 生成 ROWS 条目后重跑 gen-atoms.ts`,
        );
      }
    }
  }

  if (blockingErrors.length > 0) {
    return { ok: false, errors: blockingErrors, warnings: extraWarnings };
  }

  // --to-rows 允许为既有 ROWS slug 生成替换片段：校验时把同 id 的旧 ROWS 原子先摘除，避免误报重名
  const liveForValidation =
    options.toRows === true
      ? liveAtoms.filter((a) => !(rowsSlugs.has(bareSlug(a.id)) && selectedSlugs.has(bareSlug(a.id))))
      : liveAtoms;

  const validation = validateCandidateBatch(selectedRaw, liveForValidation);
  const warnings = [...extraWarnings, ...validation.warnings];
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, warnings };
  }

  if (options.toRows === true) {
    return {
      ok: true,
      written: [],
      rowsSnippet: formatRowSnippet(validation.atoms, batch.source),
      atoms: validation.atoms,
      warnings,
      dryRun: options.dryRun === true,
    };
  }

  // 防止覆盖磁盘上已存在的手写 yaml
  const targetPaths: { atom: Atom; path: string }[] = [];
  for (const atom of validation.atoms) {
    const slug = bareSlug(atom.id);
    const outPath = join(options.atomsDir, `${slug}.yaml`);
    if (existsSync(outPath)) {
      return {
        ok: false,
        errors: [`目标文件已存在，拒绝覆盖: ${outPath}`],
        warnings,
      };
    }
    targetPaths.push({ atom, path: outPath });
  }

  if (options.dryRun === true) {
    return {
      ok: true,
      written: targetPaths.map((t) => t.path),
      atoms: validation.atoms,
      warnings,
      dryRun: true,
    };
  }

  await mkdir(options.atomsDir, { recursive: true });
  for (const { atom, path } of targetPaths) {
    await writeFile(path, serializeAtomYaml(atom, batch.source), "utf8");
  }
  return {
    ok: true,
    written: targetPaths.map((t) => t.path),
    atoms: validation.atoms,
    warnings,
    dryRun: false,
  };
}
