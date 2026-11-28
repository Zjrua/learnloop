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

  it("新注册的 M11 / Web / Obsidian 值选项不会吞掉位置参数", () => {
    expect(positional(["--image", "deriv.png", "ml-softmax"])).toBe("ml-softmax");
    expect(positional(["--answer-file", "ans.md", "ml-softmax"])).toBe("ml-softmax");
    expect(positional(["--purpose", "rich_layout_recognition", "paper.pdf"])).toBe("paper.pdf");
    expect(positional(["--atom", "ml-attn", "promote"])).toBe("promote");
    expect(positional(["--vault", "/vault", "--folder", "LearnLoop", "--today", "2026-11-28", "target"])).toBe("target");
    expect(positional(["--port", "3180", "--file", "a.yaml", "pos"])).toBe("pos");
    expect(positional(["--image", "deriv.png"])).toBeUndefined();
    expect(positional(["--port", "3180", "--open"])).toBeUndefined();
  });
});

describe("optionValue（`--x <值>`）", () => {
  it("取选项后面的值", () => {
    expect(optionValue(["--limit", "3", "--all"], "--limit")).toBe("3");
    expect(optionValue(["--image", "a.png", "--port", "3180"], "--image")).toBe("a.png");
    expect(optionValue(["--purpose", "user_data", "data.csv"], "--purpose")).toBe("user_data");
  });

  it("没给这个选项、或选项后面没有值 → undefined", () => {
    expect(optionValue(["--all"], "--lines")).toBeUndefined();
    expect(optionValue(["--limit"], "--limit")).toBeUndefined();
  });
});
