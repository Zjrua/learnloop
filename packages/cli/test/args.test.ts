import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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

describe("parseValueOption：用得不合法的选项（值是另一个选项 / 空串 / 重复传）", () => {
  it("各自是一种不合法，不混成合法值", () => {
    expect(parseValueOption(["--db", "--atoms"], "--db")).toEqual({ kind: "flag", flag: "--atoms" });
    expect(parseValueOption(["--db", ""], "--db")).toEqual({ kind: "blank" });
    expect(parseValueOption(["--db", "  "], "--db")).toEqual({ kind: "blank" });
    expect(parseValueOption(["--atoms", "a", "--atoms", "b"], "--atoms")).toEqual({ kind: "duplicate", values: ["a", "b"] });
    // 以单个 - 开头的不是选项（负数之类），照常当值
    expect(parseValueOption(["--cap", "-1"], "--cap")).toEqual({ kind: "value", value: "-1" });
  });
});

describe("optionValue：用得不合法就报错退出，不静默", () => {
  afterEach(() => vi.restoreAllMocks());

  /** 跑一次 optionValue：收集 stderr 与退出码（process.exit 被换成抛错，所以调用方要接住） */
  async function attempt(rest: readonly string[], name: string): Promise<{ errors: string; exit: unknown[] }> {
    const errors: string[] = [];
    const exit: unknown[] = [];
    vi.spyOn(console, "error").mockImplementation((s: string) => void errors.push(s));
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exit.push(code);
      throw new Error("process.exit");
    }) as never);
    let outcome: string;
    try {
      outcome = `没有报错，返回了 ${JSON.stringify(optionValue(rest, name))}`;
    } catch (e) {
      outcome = (e as Error).message;
    }
    expect(outcome).toBe("process.exit");
    return { errors: errors.join("\n"), exit };
  }

  it.each([
    ["重复传同一个选项（以前静默取第一个）", ["--atoms", "a", "--atoms", "b"], "--atoms", "--atoms 只能传一次（收到了 a、b）"],
    ["值是另一个选项", ["--db", "--atoms"], "--db", "--db 需要一个值（后面跟的是另一个选项 --atoms）"],
    ["空串", ["--db", ""], "--db", "--db 需要一个值（收到的是空串）"],
    ["全是空白", ["--db", "   "], "--db", "--db 需要一个值（收到的是空串）"],
    ["缺值", ["--limit"], "--limit", "--limit 需要一个值"],
  ])("%s → 非零退出、stderr 有中文说明", async (_name, rest, name, message) => {
    const { errors, exit } = await attempt(rest, name);
    expect(errors).toContain(`错误: ${message}`);
    expect(exit).toEqual([1]);
  });
});

describe("命令级：坏参数在开库前报错", () => {
  /** 跑一次真正的 learnloop 命令，返回退出码与 stderr / stdout。 */
  async function cli(args: readonly string[]): Promise<{ code: number; stderr: string; stdout: string }> {
    return promisify(execFile)(process.execPath, ["--experimental-strip-types", "packages/cli/src/index.ts", ...args], {
      cwd: join(import.meta.dirname, "../../.."),
      timeout: 60_000,
    }).then(
      (ok: { stderr: string; stdout: string }): { code: number; stderr: string; stdout: string } => ({ code: 0, ...ok }),
      (e: { code?: number; stderr?: string; stdout?: string }): { code: number; stderr: string; stdout: string } => ({
        code: e.code ?? 1,
        stderr: e.stderr ?? "",
        stdout: e.stdout ?? "",
      }),
    );
  }

  it("learnloop next --limit 以非零退出、stderr 含「需要一个值」、库文件未被创建", async () => {
    const dbDir = mkdtempSync(join(tmpdir(), "learnloop-args-"));
    const db = join(dbDir, "state.sqlite");
    try {
      const { code, stderr } = await cli(["next", "--db", db, "--limit"]);
      expect(code).not.toBe(0);
      expect(stderr).toContain("需要一个值");
      expect(existsSync(db)).toBe(false);
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("坏参数在任何库被打开之前就失败：库文件已存在，跑完 mtime 没变，stderr 说的是参数而不是库", async () => {
    const dbDir = mkdtempSync(join(tmpdir(), "learnloop-args-"));
    const db = join(dbDir, "state.sqlite");
    // 一个已经存在的库文件，内容故意打不开：命令要是先去开库，stderr 里会是 sqlite 的错
    writeFileSync(db, "not a sqlite database");
    const before = statSync(db).mtimeMs;
    try {
      for (const [args, expected] of [
        [["next", "--limit", "--all", "--db", db], "需要一个值"],
        [["next", "--limit", "0", "--db", db], "--limit 需要一个正整数"],
        [["status", "--db", "--atoms"], "需要一个值"],
        [["next", "--db", db, "--db", join(dbDir, "other.sqlite")], "只能传一次"],
      ] as const) {
        const { code, stderr } = await cli(args);
        expect(code, args.join(" ")).not.toBe(0);
        expect(stderr, args.join(" ")).toContain(expected);
        expect(statSync(db).mtimeMs, args.join(" ")).toBe(before);
      }
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  }, 180_000);
});
