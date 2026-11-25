import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { extractJsonArray, ingestReply, ingestUrl, validateCandidates } from "../src/ingest.ts";

const good = (slug: string, deps: string[] = []) => ({
  id: `ka/${slug}`,
  title: slug,
  kind: "concept",
  deps,
  tags: ["topic"],
  estimateMin: 30,
  check: { type: "feynman", prompt: `讲清 ${slug}` },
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
});

describe("ingestUrl", () => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-ingest-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("读链接 → 让模型拆 → 校验 → 写候选文件（带来源）", async () => {
    const seen: string[] = [];
    const report = await ingestUrl(
      {
        readUrl: async (url) => `正文 of ${url}`,
        complete: async (messages) => {
          seen.push(messages.at(-1)?.content ?? "");
          return JSON.stringify([good("a"), good("b", ["ka/a"]), { id: "nope", title: "坏" }]);
        },
      },
      "https://example.com/posts/hash",
      dir,
      new Date("2026-11-23T00:00:00Z"),
    );
    expect(report).toMatchObject({ accepted: 2, rejected: 1 });
    expect(seen[0]).toContain("正文 of https://example.com/posts/hash");
    const file = readdirSync(dir)[0]!;
    const expectedHash = createHash("sha256").update("https://example.com/posts/hash").digest("hex").slice(0, 8);
    expect(file).toBe(`2026-11-23-example.com-${expectedHash}.yaml`);
    const doc = parse(readFileSync(join(dir, file), "utf8")) as { source: string; atoms: { id: string }[] };
    expect(doc.source).toBe("https://example.com/posts/hash");
    expect(doc.atoms.map((a) => a.id)).toEqual(["ka/a", "ka/b"]);
  });

  it("同日同站两个不同 URL → 两个文件；同一 URL 摄两次 → 一个文件且 generatedAt 更新", async () => {
    const deps = {
      readUrl: async (url: string) => `正文 of ${url}`,
      complete: async () => JSON.stringify([good("a")]),
    };
    await ingestUrl(deps, "https://example.com/one", dir, new Date("2026-11-23T00:00:00Z"));
    await ingestUrl(deps, "https://example.com/two", dir, new Date("2026-11-23T00:00:00Z"));
    expect(readdirSync(dir).length).toBe(2);

    const report = await ingestUrl(deps, "https://example.com/one", dir, new Date("2026-11-23T12:00:00Z"));
    expect(readdirSync(dir).length).toBe(2);
    expect(report.path).toBeDefined();
    const doc = parse(readFileSync(report.path!, "utf8")) as { source: string; generatedAt: string };
    expect(doc.source).toBe("https://example.com/one");
    expect(doc.generatedAt).toBe("2026-11-23T12:00:00.000Z");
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

describe("ingestReply", () => {
  it("三种结果各有说法", () => {
    expect(ingestReply("u", { accepted: 2, rejected: 1, path: "p" })).toContain("已拆出 2 个候选原子");
    expect(ingestReply("u", { accepted: 0, rejected: 3 })).toContain("没能从 u 拆出合格的原子");
    expect(ingestReply("u", { accepted: 0, rejected: 0 }, "抓取 404")).toContain("没读出来：抓取 404");
  });
});
