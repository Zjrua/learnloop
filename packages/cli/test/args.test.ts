import { describe, expect, it } from "vitest";
import { optionValue, positional } from "../src/shared.ts";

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

describe("optionValue（`--x <值>`）", () => {
  it("取选项后面的值", () => {
    expect(optionValue(["--limit", "3", "--all"], "--limit")).toBe("3");
  });

  it("没给这个选项、或选项后面没有值 → undefined", () => {
    expect(optionValue(["--all"], "--lines")).toBeUndefined();
    expect(optionValue(["--limit"], "--limit")).toBeUndefined();
  });
});
