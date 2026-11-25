import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGraph } from "@learnloop/core";
import { nextCommand } from "../src/commands/next.ts";
import type { CliContext } from "../src/shared.ts";

const ctx = (rest: readonly string[]): CliContext => ({
  rest,
  atomsDir: "atoms",
  db: "/nonexistent/learnloop-p2-test.sqlite",
  graph: buildGraph([]),
});

describe("next --minutes 预算不足", () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(s));
  });
  afterEach(() => vi.restoreAllMocks());

  it("2 分钟不够一题：明确提示至少留 3 分钟，而不是沿用「没有适合的检验」", async () => {
    await nextCommand(ctx(["--minutes", "2"]));
    expect(logs.join("\n")).toContain("不够答一题");
    expect(logs.join("\n")).toContain("至少留 3 分钟");
  });

  it("预算够但确实没有可做的检验时，沿用原提示", async () => {
    await nextCommand(ctx(["--minutes", "5"]));
    expect(logs.join("\n")).toContain("眼下没有适合碎片时间做的检验");
    expect(logs.join("\n")).not.toContain("不够答一题");
  });
});
