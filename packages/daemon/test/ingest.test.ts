import { afterEach, describe, expect, it } from "vitest";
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
