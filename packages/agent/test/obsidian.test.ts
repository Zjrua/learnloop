import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildGraph, type Atom } from "@learnloop/core";
import { defaultInterest, defaultRhythm, type MasteryReader, type MasteryValue } from "@learnloop/durable";
import {
  CANVAS_COLOR,
  USER_BLOCK_END,
  USER_BLOCK_START,
  exportObsidian,
} from "../src/obsidian.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeReader(mastery: MasteryValue): MasteryReader {
  return {
    mastery: async () => mastery,
    masteryAsOf: async () => mastery,
    rootEntryIds: async () => [],
    unjudged: async () => ({}),
    rhythm: async () => defaultRhythm(),
    interest: async () => defaultInterest(),
    close: async () => {},
  };
}

function makeFixtureGraph() {
  const atoms: Atom[] = [
    {
      version: 1,
      id: "ka/ml-attention",
      title: "Scaled Dot-Product Attention",
      kind: "concept",
      deps: [],
      materials: [{ type: "url", ref: "https://example.com/attention" }],
      check: {
        type: "feynman",
        prompt: "解释为什么点积注意力要除以 sqrt(d_k)",
        answer: "SECRET_ANSWER_SQRT_DK_VARIANCE",
      },
      tags: ["ml", "transformer"],
      estimateMin: 40,
    },
    {
      version: 1,
      id: "ka/ml-kv-cache",
      title: "KV Cache 推理优化",
      kind: "concept",
      deps: ["ka/ml-attention"],
      materials: [{ type: "code", ref: "notes/kv-cache.py" }],
      check: {
        type: "quiz",
        prompt: "说明 Prefill 和 Decode 阶段 KV Cache 的读写差异",
        answer: "SECRET_KV_CACHE_ANSWER",
      },
      tags: ["ml", "inference"],
      estimateMin: 30,
    },
    {
      version: 1,
      id: "ka/lc0053",
      title: "最大子数组和（Kadane DP）",
      kind: "algorithm",
      deps: [],
      materials: [],
      check: {
        type: "code-problem",
        prompt: "O(n) 时间求最大子数组和",
        verify: "pytest -q ../secret_verify_command/test_lc0053.py",
      },
      tags: ["lc", "dp"],
      estimateMin: 25,
    },
    {
      version: 1,
      id: "ka/ml-paged-attention",
      title: "PagedAttention 显存分页",
      kind: "concept",
      deps: ["ka/ml-kv-cache"],
      materials: [],
      check: {
        type: "derivation",
        prompt: "推导块表映射下碎片率上界",
        answer: "SECRET_PAGED_DERIVATION",
      },
      tags: ["ml", "serving"],
      estimateMin: 45,
    },
  ];
  return buildGraph(atoms);
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  expect(m?.[1]).toBeDefined();
  return parse(m![1]!) as Record<string, unknown>;
}

describe("exportObsidian", () => {
  it("exports flat frontmatter, protects spoilers, and gates settled lessons strictly on done", async () => {
    const vaultDir = await makeTempDir("ll-obs-vault-");
    const contentDir = await makeTempDir("ll-obs-content-");

    // 准备两份 settle 讲义：ml-attention (done) 和 ml-kv-cache (learning)
    await mkdir(join(contentDir, "concepts"), { recursive: true });
    await writeFile(
      join(contentDir, "concepts", "ml-attention.md"),
      [
        "---",
        "atom: ka/ml-attention",
        "---",
        "# Scaled Dot-Product Attention",
        "",
        "## 核心结论",
        "方差缩放保证 softmax 不饱和。",
        "",
        "## 自测",
        "此处应被裁掉",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(contentDir, "concepts", "ml-kv-cache.md"),
      [
        "---",
        "atom: ka/ml-kv-cache",
        "---",
        "# KV Cache",
        "",
        "## 核心结论",
        "SPOILER_SETTLED_CONTENT_MUST_NOT_LEAK",
      ].join("\n"),
      "utf8",
    );

    const mastery: MasteryValue = {
      "ka/ml-attention": {
        state: "done",
        lastPassedAt: "2026-10-01",
        evidence: [
          { at: "2026-09-30", check: "feynman", passed: true, note: "清晰" },
          { at: "2026-10-01", check: "feynman", passed: true, note: "完整推导方差" },
        ],
      },
      "ka/ml-kv-cache": {
        state: "learning",
        lastPassedAt: "2026-10-20",
        evidence: [{ at: "2026-10-20", check: "quiz", passed: true, note: "第一次通过" }],
      },
    };

    const result = await exportObsidian({
      graph: makeFixtureGraph(),
      reader: makeReader(mastery),
      vaultDir,
      contentDir,
      today: "2026-10-21",
    });

    expect(result.dryRun).toBe(false);
    expect(result.stats.atoms).toBe(4);
    expect(result.stats.done).toBe(1);
    expect(result.stats.learning).toBe(1);
    expect(result.stats.ready).toBe(1); // lc0053
    expect(result.stats.locked).toBe(1); // ml-paged-attention (dep ml-kv-cache is learning, not done)
    expect(result.stats.due).toBeGreaterThanOrEqual(1); // ml-attention due

    // 1. done 原子：frontmatter 完整扁平 + 讲义展开 + 无 answer 泄露
    const attentionMd = await readFile(join(result.rootDir, "Atoms", "ml-attention.md"), "utf8");
    const fm = parseFrontmatter(attentionMd);
    expect(fm).toMatchObject({
      atom_id: "ka/ml-attention",
      title: "Scaled Dot-Product Attention",
      kind: "concept",
      line: "ml",
      state: "done",
      evidence_passed: 2,
      evidence_total: 2,
      estimate_min: 40,
      check_type: "feynman",
      review_due: true,
      deps: [],
      unlocks: ["ml-kv-cache"],
      aliases: ["ka/ml-attention"],
      last_passed: "2026-10-01",
      mastered: "2026-10-01",
    });
    expect(typeof fm["due"]).toBe("string");
    expect(typeof fm["overdue_days"]).toBe("number");
    expect(fm["tags"]).toEqual(["learnloop/atom", "ml", "transformer"]);
    // 确认无嵌套对象
    for (const val of Object.values(fm)) {
      if (val !== null && typeof val === "object") {
        expect(Array.isArray(val)).toBe(true);
      }
    }
    expect(attentionMd).not.toContain("SECRET_ANSWER_SQRT_DK_VARIANCE");
    expect(attentionMd).toContain("### 核心结论");
    expect(attentionMd).toContain("方差缩放保证 softmax 不饱和");
    expect(attentionMd).not.toContain("此处应被裁掉");

    // 2. learning 原子：讲义严格锁定，绝不泄露 settle 内容与 check.answer
    const kvMd = await readFile(join(result.rootDir, "Atoms", "ml-kv-cache.md"), "utf8");
    expect(kvMd).not.toContain("SECRET_KV_CACHE_ANSWER");
    expect(kvMd).not.toContain("SPOILER_SETTLED_CONTENT_MUST_NOT_LEAK");
    expect(kvMd).toContain("🔒 掌握后解锁");

    // 3. code-problem 原子：绝不泄露 check.verify
    const lcMd = await readFile(join(result.rootDir, "Atoms", "lc0053.md"), "utf8");
    expect(lcMd).not.toContain("secret_verify_command");
    expect(lcMd).not.toContain("pytest");

    // 4. Root MOC 索引包含面板、地图、日记、路线链接
    const indexMd = await readFile(join(result.rootDir, "LearnLoop.md"), "utf8");
    expect(indexMd).toContain("[[学习面板.base]]");
    expect(indexMd).toContain("[[学习地图.canvas]]");
    expect(indexMd).toContain("[[Journal/2026-10-21|2026-10-21 学习计划]]");
    expect(indexMd).toContain("`ml`");
    expect(indexMd).toContain("`lc`");
  });

  it("preserves %% ll:user:start %%...%% ll:user:end %% verbatim and skips existing Journal", async () => {
    const vaultDir = await makeTempDir("ll-obs-preserve-");
    const graph = makeFixtureGraph();
    const reader = makeReader({});

    const first = await exportObsidian({ graph, reader, vaultDir, today: "2026-10-21" });
    expect(first.written).toContain("Journal/2026-10-21.md");

    // 修改原子笔记的用户区与日记内容
    const atomPath = join(first.rootDir, "Atoms", "lc0053.md");
    const origAtom = await readFile(atomPath, "utf8");
    const customNotes = "\n我的专属类比：Kadane 就是局部最优重置。\n- 要点 1\n- 要点 2\n";
    const editedAtom = origAtom.replace(
      new RegExp(`${USER_BLOCK_START}[\\s\\S]*?${USER_BLOCK_END}`),
      `${USER_BLOCK_START}${customNotes}${USER_BLOCK_END}`,
    );
    await writeFile(atomPath, editedAtom, "utf8");

    const journalPath = join(first.rootDir, "Journal", "2026-10-21.md");
    const customJournal = "# 自定义今日勾选\n- [x] 已完成 lc0053\n";
    await writeFile(journalPath, customJournal, "utf8");

    // 第二次导出
    const second = await exportObsidian({ graph, reader, vaultDir, today: "2026-10-21" });
    expect(second.skipped).toContain("Journal/2026-10-21.md");
    expect(await readFile(journalPath, "utf8")).toBe(customJournal);

    const afterAtom = await readFile(atomPath, "utf8");
    expect(afterAtom).toContain("我的专属类比：Kadane 就是局部最优重置。");
    expect(afterAtom).toContain("- 要点 1\n- 要点 2");

    // 第三次无变更导出：所有原子笔记与面板/地图均 unchanged
    const third = await exportObsidian({ graph, reader, vaultDir, today: "2026-10-21" });
    expect(third.written).toEqual([]);
    expect(third.skipped).toEqual(["Journal/2026-10-21.md"]);
    expect(third.unchanged).toContain("Atoms/lc0053.md");
    expect(third.unchanged).toContain("学习面板.base");
    expect(third.unchanged).toContain("学习地图.canvas");
  });

  it("generates valid .base (4 views) and JSON Canvas 1.0 (topo columns, arrows, state/due colors)", async () => {
    const vaultDir = await makeTempDir("ll-obs-views-");
    const mastery: MasteryValue = {
      "ka/ml-attention": {
        state: "done",
        lastPassedAt: "2026-09-01", // 已到期
        evidence: [
          { at: "2026-08-31", check: "feynman", passed: true },
          { at: "2026-09-01", check: "feynman", passed: true },
        ],
      },
      "ka/ml-kv-cache": {
        state: "learning",
        evidence: [{ at: "2026-10-20", check: "quiz", passed: false }],
      },
      "ka/lc0053": {
        state: "done",
        lastPassedAt: "2026-10-21", // 刚掌握未到期
        evidence: [
          { at: "2026-10-20", check: "code-problem", passed: true },
          { at: "2026-10-21", check: "code-problem", passed: true },
        ],
      },
    };

    const result = await exportObsidian({
      graph: makeFixtureGraph(),
      reader: makeReader(mastery),
      vaultDir,
      today: "2026-10-21",
    });

    // 验证 .base YAML 及 4 个视图
    const baseText = await readFile(join(result.rootDir, "学习面板.base"), "utf8");
    const baseDoc = parse(baseText) as { views?: Array<{ name: string; type: string }> };
    expect(Array.isArray(baseDoc.views)).toBe(true);
    const viewNames = baseDoc.views!.map((v) => v.name);
    expect(viewNames).toEqual(["到期复习", "四线总览", "已掌握", "待检验"]);

    // 验证 JSON Canvas 1.0
    const canvasRaw = await readFile(join(result.rootDir, "学习地图.canvas"), "utf8");
    const canvas = JSON.parse(canvasRaw) as {
      nodes: Array<{ id: string; type: string; text: string; x: number; y: number; color: string }>;
      edges: Array<{ id: string; fromNode: string; toNode: string; toEnd: string }>;
    };
    // 1 title + 4 atoms = 5 nodes
    expect(canvas.nodes).toHaveLength(5);
    // 2 dependency edges: attention -> kv-cache, kv-cache -> paged-attention
    expect(canvas.edges).toHaveLength(2);

    const nodeIds = new Set(canvas.nodes.map((n) => n.id));
    expect(nodeIds.size).toBe(canvas.nodes.length);
    for (const edge of canvas.edges) {
      expect(nodeIds.has(edge.fromNode)).toBe(true);
      expect(nodeIds.has(edge.toNode)).toBe(true);
      expect(edge.toEnd).toBe("arrow");
    }

    const findNode = (slug: string) => canvas.nodes.find((n) => n.text.includes(`[[${slug}]]`))!;
    const attNode = findNode("ml-attention");
    const kvNode = findNode("ml-kv-cache");
    const pagedNode = findNode("ml-paged-attention");
    const lcNode = findNode("lc0053");

    // 拓扑深度列递增：attention (depth 0) < kv-cache (depth 1) < paged-attention (depth 2)
    expect(attNode.x).toBeLessThan(kvNode.x);
    expect(kvNode.x).toBeLessThan(pagedNode.x);

    // 颜色编码：due / done / learning / locked
    expect(attNode.color).toBe(CANVAS_COLOR.due);
    expect(lcNode.color).toBe(CANVAS_COLOR.done);
    expect(kvNode.color).toBe(CANVAS_COLOR.learning);
    expect(pagedNode.color).toBe(CANVAS_COLOR.locked);
  });

  it("supports dryRun with zero disk writes and prune for orphan Atoms/*.md only", async () => {
    const baseTmp = await makeTempDir("ll-obs-dryrun-");
    const dryVault = join(baseTmp, "nonexistent-vault");
    const graph = makeFixtureGraph();
    const reader = makeReader({});

    // 1. dryRun on non-existent vault: zero disk writes
    const dryRes = await exportObsidian({
      graph,
      reader,
      vaultDir: dryVault,
      today: "2026-10-21",
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.written.length).toBe(8); // 4 atoms + canvas + base + journal + index
    expect(existsSync(dryVault)).toBe(false);
  });

  it("refuses to overwrite an existing atom file missing paired user-block markers", async () => {
    const vaultDir = await makeTempDir("ll-obs-nomarker-");
    const graph = makeFixtureGraph();
    const reader = makeReader({});
    const atomsDir = join(vaultDir, "CustomFolder", "Atoms");
    await mkdir(atomsDir, { recursive: true });
    await writeFile(join(atomsDir, "lc0053.md"), "# Hand-written file without markers\n", "utf8");

    await expect(
      exportObsidian({ graph, reader, vaultDir, folder: "CustomFolder", today: "2026-10-21" }),
    ).rejects.toThrow(/标记/);
  });

  it("prunes orphan Atoms/*.md without deleting files outside Atoms/ and honors dryRun", async () => {
    const vaultDir = await makeTempDir("ll-obs-prune-");
    const graph = makeFixtureGraph();
    const reader = makeReader({});

    const init = await exportObsidian({ graph, reader, vaultDir, today: "2026-10-21" });
    const orphanAtom = join(init.rootDir, "Atoms", "obsolete-atom.md");
    const keepInRoot = join(init.rootDir, "MyPersonalNote.md");
    const keepOldJournal = join(init.rootDir, "Journal", "2026-10-01.md");
    await writeFile(orphanAtom, "# old", "utf8");
    await writeFile(keepInRoot, "# keep me", "utf8");
    await writeFile(keepOldJournal, "# old journal", "utf8");

    // dryRun + prune: reports orphan but does NOT delete it
    const dryPrune = await exportObsidian({
      graph,
      reader,
      vaultDir,
      today: "2026-10-21",
      dryRun: true,
      prune: true,
    });
    expect(dryPrune.pruned).toEqual(["Atoms/obsolete-atom.md"]);
    expect(existsSync(orphanAtom)).toBe(true);

    // real prune: deletes orphan Atom only, leaves root & journal untouched
    const realPrune = await exportObsidian({
      graph,
      reader,
      vaultDir,
      today: "2026-10-21",
      prune: true,
    });
    expect(realPrune.pruned).toEqual(["Atoms/obsolete-atom.md"]);
    expect(existsSync(orphanAtom)).toBe(false);
    expect(existsSync(keepInRoot)).toBe(true);
    expect(existsSync(keepOldJournal)).toBe(true);
  });
});
