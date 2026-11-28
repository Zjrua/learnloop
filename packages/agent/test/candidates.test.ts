import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { buildGraph, parseAtom, type Atom, type AtomFile } from "@learnloop/core";
import {
  listCandidateFiles,
  loadCandidateFile,
  promoteCandidates,
  validateCandidateBatch,
} from "../src/candidates.ts";

const makeLive = (slug: string, deps: string[] = []): Atom =>
  parseAtom({
    id: `ka/${slug}`,
    title: slug,
    kind: "concept",
    deps,
    tags: ["ml"],
    estimateMin: 30,
    check: { type: "feynman", prompt: `讲清 ${slug}` },
  });

const makeCand = (slug: string, deps: string[] = [], extra: Partial<AtomFile> = {}): AtomFile => ({
  id: `ka/${slug}`,
  title: `标题 ${slug}`,
  kind: "concept",
  deps,
  tags: ["ml", "attention"],
  estimateMin: 30,
  check: { type: "feynman", prompt: `讲清 ${slug}` },
  ...extra,
});

describe("candidates: list / load / validate / promote", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "learnloop-cand-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("listCandidateFiles: 目录不存在返回空数组；正常与损坏文件分别摘要", async () => {
    const root = makeTmp();
    expect(await listCandidateFiles(join(root, "missing"))).toEqual([]);

    const candDir = join(root, ".candidates");
    const fs = await import("node:fs");
    fs.mkdirSync(candDir, { recursive: true });
    writeFileSync(
      join(candDir, "2026-11-28-paper.yaml"),
      stringify({ version: 1, source: "paper.pdf", generatedAt: "2026-11-28T00:00:00Z", atoms: [makeCand("a"), makeCand("b", ["ka/a"])] }),
      "utf8",
    );
    writeFileSync(join(candDir, "2026-11-29-broken.yaml"), "just-a-string", "utf8");

    const list = await listCandidateFiles(candDir);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ filename: "2026-11-28-paper.yaml", source: "paper.pdf", count: 2 });
    expect(list[1]?.error).toContain("顶层必须是映射");

    const loaded = await loadCandidateFile(join(candDir, "2026-11-28-paper.yaml"));
    expect(loaded.rawAtoms).toHaveLength(2);
  });

  it("validateCandidateBatch: 允许挂接既有图谱 deps；拦截重名、悬空 dep 与环", () => {
    const live = [makeLive("ml-00-01-linear-algebra"), makeLive("ml-01-01-tensor-ops", ["ka/ml-00-01-linear-algebra"])];

    const ok = validateCandidateBatch(
      [makeCand("flash-attn", ["ka/ml-01-01-tensor-ops"]), makeCand("paged-attn", ["ka/flash-attn"])],
      live,
    );
    expect(ok.ok).toBe(true);
    expect(ok.errors).toEqual([]);
    expect(ok.atoms.map((a) => a.id)).toEqual(["ka/flash-attn", "ka/paged-attn"]);

    // 与正式原子重名
    const dupLive = validateCandidateBatch([makeCand("ml-00-01-linear-algebra")], live);
    expect(dupLive.ok).toBe(false);
    expect(dupLive.errors.join("\n")).toContain("已存在于正式原子库");

    // 悬空依赖
    const missingDep = validateCandidateBatch([makeCand("orphan", ["ka/does-not-exist"])], live);
    expect(missingDep.ok).toBe(false);
    expect(missingDep.errors.join("\n")).toContain("依赖了不存在的原子");

    // 环检测
    const cyclic = validateCandidateBatch([makeCand("cyc-a", ["ka/cyc-b"]), makeCand("cyc-b", ["ka/cyc-a"])], live);
    expect(cyclic.ok).toBe(false);
    expect(cyclic.errors.join("\n")).toContain("存在环");
  });

  it("promoteCandidates: 写出合格 YAML 并能通过 parseAtom + buildGraph；支持 --atom 与 --dry-run", async () => {
    const root = makeTmp();
    const atomsDir = join(root, "atoms");
    const candDir = join(atomsDir, ".candidates");
    const fs = await import("node:fs");
    fs.mkdirSync(candDir, { recursive: true });

    const live = [makeLive("ml-00-01-linear-algebra")];
    writeFileSync(
      join(candDir, "batch.yaml"),
      stringify({
        version: 1,
        source: "https://arxiv.org/abs/1706.03762",
        generatedAt: "2026-11-28T00:00:00Z",
        atoms: [
          makeCand("scaled-dot-attn", ["ka/ml-00-01-linear-algebra"]),
          makeCand("multi-head-attn", ["ka/scaled-dot-attn"]),
        ],
      }),
      "utf8",
    );

    // 单独提升依赖未提升兄弟原子的 multi-head-attn 会被拦截，防破坏正式图谱
    const badSingle = await promoteCandidates({
      candidatesDir: candDir,
      atomsDir,
      file: "batch.yaml",
      slug: "multi-head-attn",
      liveAtoms: live,
    });
    expect(badSingle.ok).toBe(false);

    // dry-run 不写文件
    const dry = await promoteCandidates({
      candidatesDir: candDir,
      atomsDir,
      file: "batch.yaml",
      dryRun: true,
      liveAtoms: live,
    });
    expect(dry.ok).toBe(true);
    if (dry.ok) expect(dry.written).toHaveLength(2);
    expect(fs.existsSync(join(atomsDir, "scaled-dot-attn.yaml"))).toBe(false);

    // 正式提升整批
    const promoted = await promoteCandidates({
      candidatesDir: candDir,
      atomsDir,
      file: "batch.yaml",
      liveAtoms: live,
    });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;
    expect(promoted.written).toHaveLength(2);

    // 回读写入的 YAML，确认能通过 parseAtom + buildGraph
    const writtenAtoms = promoted.written.map((p) => {
      const obj = parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      obj.estimateMin = obj.estimate_min;
      return parseAtom(obj as unknown as AtomFile);
    });
    const g = buildGraph([...live, ...writtenAtoms]);
    expect(g.topoOrder).toEqual(["ka/ml-00-01-linear-algebra", "ka/scaled-dot-attn", "ka/multi-head-attn"]);
  });

  it("promoteCandidates: 拒绝直接覆盖 ROWS 生成物，但 --to-rows 可输出可粘贴的 Row 片段且不改 atoms/", async () => {
    const root = makeTmp();
    const atomsDir = join(root, "atoms");
    const candDir = join(atomsDir, ".candidates");
    const scriptsDir = join(root, "scripts");
    const fs = await import("node:fs");
    fs.mkdirSync(candDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const genAtomsPath = join(scriptsDir, "gen-atoms.ts");
    writeFileSync(
      genAtomsPath,
      'export const ROWS = [\n  { slug: "ml-01-01-tensor-ops", title: "old" },\n];\n',
      "utf8",
    );

    const live = [makeLive("ml-00-01-linear-algebra"), makeLive("ml-01-01-tensor-ops", ["ka/ml-00-01-linear-algebra"])];
    writeFileSync(
      join(candDir, "rows.yaml"),
      stringify({
        version: 1,
        source: "lecture.pdf",
        generatedAt: "2026-11-28T00:00:00Z",
        atoms: [makeCand("ml-01-01-tensor-ops", ["ka/ml-00-01-linear-algebra"])],
      }),
      "utf8",
    );

    const blocked = await promoteCandidates({
      candidatesDir: candDir,
      atomsDir,
      file: "rows.yaml",
      genAtomsPath,
      liveAtoms: live,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.errors.join("\n")).toContain("ROWS 生成物");
      expect(blocked.errors.join("\n")).toContain("--to-rows");
    }

    const snippet = await promoteCandidates({
      candidatesDir: candDir,
      atomsDir,
      file: "rows.yaml",
      toRows: true,
      genAtomsPath,
      liveAtoms: live,
    });
    expect(snippet.ok).toBe(true);
    if (snippet.ok) {
      expect(snippet.written).toEqual([]);
      expect(snippet.rowsSnippet).toContain('slug: "ml-01-01-tensor-ops"');
      expect(snippet.rowsSnippet).toContain('line: "ml"');
      expect(snippet.rowsSnippet).toContain('deps: ["ml-00-01-linear-algebra"]');
    }
    expect(fs.existsSync(join(atomsDir, "ml-01-01-tensor-ops.yaml"))).toBe(false);
  });
});
