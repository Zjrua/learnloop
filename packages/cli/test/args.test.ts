import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { optionValue, parseValueOption, positional } from "../src/shared.ts";

describe("positional（命令的位置参数）", () => {
  it("取第一个位置参数，跳过带值的选项", () => {
    expect(positional(["lc0053", "--db", "x.sqlite"])).toBe("lc0053");
    expect(positional(["--db", "x.sqlite", "lc0053", "--all"])).toBe("lc0053");
  });

  it("只有选项 / 没有参数 → undefined", () => {
    expect(positional(["--all"])).toBeUndefined();
    expect(positional([])).toBeUndefined();
  });
});

describe("parseValueOption（未传 / 缺值 / 合法值三态）", () => {
  it("未传 → missing；缺值 → empty；有值 → value", () => {
    expect(parseValueOption(["--all"], "--limit")).toEqual({ kind: "missing" });
    expect(parseValueOption(["--limit"], "--limit")).toEqual({ kind: "empty" });
    expect(parseValueOption(["--limit", "3"], "--limit")).toEqual({ kind: "value", value: "3" });
  });
});

describe("optionValue（`--x <值>`）", () => {
  afterEach(() => vi.restoreAllMocks());

  it("取选项后面的值", () => {
    expect(optionValue(["--limit", "3", "--all"], "--limit")).toBe("3");
  });

  it("没给这个选项 → undefined", () => {
    expect(optionValue(["--all"], "--lines")).toBeUndefined();
  });

  it("传了但缺值 → 报错退出（不静默当 undefined）", () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s: string) => void errors.push(s));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    expect(() => optionValue(["--limit"], "--limit")).toThrow("process.exit");
    expect(errors.join("\n")).toContain("--limit 需要一个值");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("命令级：缺值选项在开库前报错", () => {
  it("learnloop next --limit 以非零退出、stderr 含「需要一个值」、库文件未被创建", async () => {
    const dbDir = mkdtempSync(join(tmpdir(), "learnloop-args-"));
    const db = join(dbDir, "state.sqlite");
    try {
      const { code, stderr } = await promisify(execFile)(
        process.execPath,
        ["--experimental-strip-types", "packages/cli/src/index.ts", "next", "--db", db, "--limit"],
        { cwd: join(import.meta.dirname, "../../.."), timeout: 60_000 },
      ).then(
        (ok: { stderr: string }): { code: number; stderr: string } => ({ code: 0, stderr: ok.stderr }),
        (e: { code?: number; stderr?: string }): { code: number; stderr: string } =>
          ({ code: e.code ?? 1, stderr: e.stderr ?? "" }),
      );
      expect(code).not.toBe(0);
      expect(stderr).toContain("需要一个值");
      expect(existsSync(db)).toBe(false);
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  }, 90_000);
});
