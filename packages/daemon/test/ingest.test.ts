import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { parseAtom } from "@learnloop/core";
import { extractJsonArray, ingestDocument, ingestReply, ingestUrl, validateCandidates } from "../src/ingest.ts";

const good = (slug: string, deps: string[] = []) => ({
  id: `ka/${slug}`,
  title: slug,
  kind: "concept",
  deps,
  tags: ["topic"],
  estimateMin: 30,
  check: { type: "feynman", prompt: `讲清 ${slug}` },
});

const existingAtom = parseAtom({
  id: "ka/ml-00-01-linear-algebra",
  title: "线性代数基础",
  kind: "concept",
  deps: [],
  tags: ["ml", "math"],
  estimateMin: 90,
  check: { type: "feynman", prompt: "讲清矩阵乘法" },
});

describe("extractJsonArray / validateCandidates", () => {
  it("从带说明文字的输出里取出最外层数组", () => {
    expect(extractJsonArray('好的，结果如下：\n[{"id":"ka/x"}]\n希望有帮助')).toEqual([{ id: "ka/x" }]);
    expect(extractJsonArray("不是 JSON")).toBeUndefined();
  });

  it("校验不过的丢弃、id 重复的只留第一个", () => {
    const { atoms, rejected } = validateCandidates([
      good("a"),
      good("b", ["ka/a"]),
      { id: "bad-id", title: "x", kind: "concept", check: { type: "feynman", prompt: "p" } },
      { ...good("a"), title: "重复" },
      { id: "ka/no-answer", title: "x", kind: "concept", check: { type: "quiz", prompt: "p" } },
    ]);
    expect(atoms.map((a) => a.id)).toEqual(["ka/a", "ka/b"]);
    expect(rejected).toBe(3);
  });

  it("支持挂接 existingIds，同时拒绝悬空 dep、与既有 id 重名、自依赖与环", () => {
    const existingIds = new Set(["ka/ml-00-01-linear-algebra"]);
    const { atoms, rejected } = validateCandidates(
      [
        good("flash-attn", ["ka/ml-00-01-linear-algebra"]),
        good("paged-attn", ["ka/flash-attn"]),
        good("ml-00-01-linear-algebra"), // 与既有正式原子重名 → 拒绝
        good("dangling", ["ka/not-found"]), // 悬空依赖 → 拒绝
        good("self-loop", ["ka/self-loop"]), // 自依赖 → 拒绝
        good("cyc-a", ["ka/cyc-b"]), // 成环 → 拒绝
        good("cyc-b", ["ka/cyc-a"]), // 成环 → 拒绝
        good("cyc-child", ["ka/cyc-a"]), // 依赖环节点 → 拒绝
      ],
      existingIds,
    );
    expect(atoms.map((a) => a.id)).toEqual(["ka/flash-attn", "ka/paged-attn"]);
    expect(rejected).toBe(6);
  });

  it("全批次成环时全部拒绝", () => {
    const { atoms, rejected } = validateCandidates([
      good("x", ["ka/y"]),
      good("y", ["ka/z"]),
      good("z", ["ka/x"]),
    ]);
    expect(atoms).toEqual([]);
    expect(rejected).toBe(3);
  });
});

describe("ingestUrl", () => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-ingest-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("读链接 → 让模型拆 → 校验 → 写候选文件（带来源）", async () => {
    const seen: { system: string; user: string }[] = [];
    const report = await ingestUrl(
      {
        readUrl: async (url) => `正文 of ${url}`,
        complete: async (messages) => {
          seen.push({
            system: messages.find((m) => m.role === "system")?.content ?? "",
            user: messages.at(-1)?.content ?? "",
          });
          return JSON.stringify([good("a"), good("b", ["ka/a"]), { id: "nope", title: "坏" }]);
        },
      },
      "https://example.com/posts/hash",
      dir,
      new Date("2026-11-23T00:00:00Z"),
    );
    expect(report).toMatchObject({ accepted: 2, rejected: 1 });
    expect(seen[0]?.system).toContain("Chinese");
    expect(seen[0]?.system).not.toContain("LearnLoop");
    expect(seen[0]?.user).toContain("Source URL: https://example.com/posts/hash");
    expect(seen[0]?.user).toContain("正文 of https://example.com/posts/hash");
    const file = readdirSync(dir)[0]!;
    expect(file).toBe("2026-11-23-example.com.yaml");
    const doc = parse(readFileSync(join(dir, file), "utf8")) as { source: string; atoms: { id: string }[] };
    expect(doc.source).toBe("https://example.com/posts/hash");
    expect(doc.atoms.map((a) => a.id)).toEqual(["ka/a", "ka/b"]);
  });

  it("传入 existingAtoms 时把正式原子目录注入提示词并放行挂接既有图谱的 deps", async () => {
    let sysPrompt = "";
    const report = await ingestUrl(
      {
        readUrl: async () => "Attention paper summary",
        complete: async (messages) => {
          sysPrompt = messages.find((m) => m.role === "system")?.content ?? "";
          return JSON.stringify([good("scaled-attn", ["ka/ml-00-01-linear-algebra"])]);
        },
      },
      "https://arxiv.org/abs/1706.03762",
      dir,
      { now: new Date("2026-11-28T00:00:00Z"), existingAtoms: [existingAtom] },
    );
    expect(sysPrompt).toContain("Existing Atom Catalog");
    expect(sysPrompt).toContain("ka/ml-00-01-linear-algebra");
    expect(report).toMatchObject({ accepted: 1, rejected: 0 });
  });

  it("读不出正文就不调模型", async () => {
    let completed = 0;
    const report = await ingestUrl(
      { readUrl: async () => "   ", complete: async () => (completed += 1, "[]") },
      "https://example.com/empty",
      dir,
    );
    expect(report).toEqual({ accepted: 0, rejected: 0 });
    expect(completed).toBe(0);
  });
});

describe("ingestDocument", () => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-doc-ingest-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("拆解解析后的文档内容、挂接既有图谱 deps 并写出候选 YAML", async () => {
    let seenUser = "";
    const report = await ingestDocument(
      {
        complete: async (messages) => {
          seenUser = messages.at(-1)?.content ?? "";
          return JSON.stringify([
            {
              id: "ka/rope-derivation",
              title: "RoPE 旋转位置编码推导",
              kind: "derivation",
              deps: ["ka/ml-00-01-linear-algebra"],
              tags: ["ml", "llm"],
              estimateMin: 45,
              check: { type: "derivation", prompt: "从二维旋转矩阵推出内积只依赖相对位置 m-n" },
            },
          ]);
        },
      },
      { name: "RoFormer Paper.pdf", content: "Rotary Position Embedding uses rotation matrices..." },
      dir,
      { now: new Date("2026-11-28T00:00:00Z"), existingAtoms: [existingAtom] },
    );
    expect(report).toMatchObject({ accepted: 1, rejected: 0 });
    expect(seenUser).toContain("Source Document: RoFormer Paper.pdf");
    const file = readdirSync(dir)[0]!;
    expect(file).toBe("2026-11-28-roformer-paper.yaml");
    const doc = parse(readFileSync(join(dir, file), "utf8")) as { source: string; atoms: { id: string; deps: string[] }[] };
    expect(doc.source).toBe("RoFormer Paper.pdf");
    expect(doc.atoms[0]?.deps).toEqual(["ka/ml-00-01-linear-algebra"]);
  });

  it("空文档不调用模型", async () => {
    let called = 0;
    const report = await ingestDocument(
      { complete: async () => ((called += 1), "[]") },
      { name: "blank.pdf", content: "   " },
      dir,
    );
    expect(report).toEqual({ accepted: 0, rejected: 0 });
    expect(called).toBe(0);
  });
});

describe("ingestReply", () => {
  it("三种结果各有说法", () => {
    expect(ingestReply("https://u.test", { accepted: 2, rejected: 1, path: "p" })).toContain("已拆出 2 个候选原子");
    expect(ingestReply("u", { accepted: 0, rejected: 3 })).toContain("没能从 u 拆出合格的原子");
    expect(ingestReply("https://u.test", { accepted: 0, rejected: 0 }, "抓取 404")).toContain("没读出来：抓取 404");
  });
});
