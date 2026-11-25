import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGraph, parseAtom } from "@learnloop/core";
import { nextCommand } from "../src/commands/next.ts";
import type { CliContext } from "../src/shared.ts";

const ctx = (rest: readonly string[], graph = buildGraph([]), db = "/nonexistent/learnloop-p2-test.sqlite"): CliContext => ({
  rest,
  atomsDir: "atoms",
  db,
  graph,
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

describe("next 的选项先解析、先校验：参数不对就不去开库", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** 跑一次 nextCommand，收集它打的日志。 */
  async function run(rest: readonly string[], graph = buildGraph([])): Promise<string[]> {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(`${s ?? ""}`));
    await nextCommand(ctx(rest, graph));
    return logs;
  }

  /** 跑一次注定要报错的 nextCommand：收集 stderr 与退出码（process.exit 被换成抛错）。
   *  库路径指向一个已存在的目录（存在、但打不开）：命令要是先去开库，抛出来的就不是 process.exit、
   *  stderr 也不是参数的说明。 */
  async function failing(rest: readonly string[]): Promise<{ errors: string; exit: unknown[]; rejection: string }> {
    const dir = mkdtempSync(join(tmpdir(), "learnloop-next-"));
    dirs.push(dir);
    const errors: string[] = [];
    const exit: unknown[] = [];
    vi.spyOn(console, "error").mockImplementation((s: string) => void errors.push(s));
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exit.push(code);
      throw new Error("process.exit");
    }) as never);
    const rejection = await nextCommand(ctx(rest, buildGraph([]), dir)).then(
      () => "没有报错",
      (e: unknown) => (e as Error).message,
    );
    return { errors: errors.join("\n"), exit, rejection };
  }

  it("--limit 0 / 1.5 / abc 都报错退出（以前打印「拓扑序前 NaN 个」）", async () => {
    for (const bad of ["0", "1.5", "abc", "-2"]) {
      const { errors, exit, rejection } = await failing(["--limit", bad]);
      expect(rejection, bad).toBe("process.exit");
      expect(errors, bad).toContain("错误: --limit 需要一个正整数（如 3）");
      expect(exit, bad).toEqual([1]);
    }
  });

  it("--limit 缺值、--minutes 不合法、--line 缺值：同样在开库之前报错", async () => {
    for (const [rest, message] of [
      [["--limit"], "--limit 需要一个值"],
      [["--minutes", "abc"], "--minutes 需要一个正数"],
      [["--minutes", "0"], "--minutes 需要一个正数"],
      [["--line"], "--line 需要一个值"],
    ] as const) {
      const { errors, exit, rejection } = await failing(rest);
      expect(rejection, rest.join(" ")).toBe("process.exit");
      expect(errors, rest.join(" ")).toContain(`错误: ${message}`);
      expect(exit, rest.join(" ")).toEqual([1]);
    }
  });

  it("--limit 3 正常：列拓扑序前 3 个", async () => {
    const graph = buildGraph(
      Array.from({ length: 5 }, (_, i) =>
        parseAtom({ id: `ka/n${i}`, title: `原子 ${i}`, kind: "concept", check: { type: "quiz", prompt: `问 ${i}`, answer: "答" } }),
      ),
    );
    const logs = await run(["--limit", "3"], graph);
    expect(logs.join("\n")).toContain("拓扑序前 3 个");
    expect(logs.filter((l) => l.startsWith("▶️"))).toHaveLength(3);
    // 不传 --limit 还是默认 5 个
    expect((await run([], graph)).filter((l) => l.startsWith("▶️"))).toHaveLength(5);
  });
});
