import { describe, expect, it } from "vitest";
import { AtomValidationError, parseAtom } from "../src/atom.ts";
import { buildGraph, deriveStates, readyAtoms, unlocks } from "../src/graph.ts";
import type { Atom } from "../src/atom.ts";

const lc53: Atom = parseAtom({
  id: "ka/lc0053",
  title: "最大子数组和",
  kind: "algorithm",
  deps: ["ka/dp-fundamentals"],
  check: { type: "code-problem", prompt: "O(n) 求最大子数组和", verify: "node test/0053.mjs" },
});

const dpFund: Atom = parseAtom({
  id: "ka/dp-fundamentals",
  title: "动态规划基础",
  kind: "concept",
  check: { type: "feynman", prompt: "向同事讲清 DP 三要素" },
});

describe("parseAtom", () => {
  it("接受合法原子并填默认值", () => {
    expect(lc53.version).toBe(1);
    expect(lc53.estimateMin).toBe(30);
    expect(lc53.tags).toEqual([]);
  });

  it("聚合所有校验问题一次抛出", () => {
    try {
      parseAtom({ id: "bad id", title: "", kind: "concept" } as never);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AtomValidationError);
      const err = e as AtomValidationError;
      expect(err.problems.length).toBeGreaterThanOrEqual(3); // id 格式 + title + check
    }
  });

  it("code-problem 缺 verify 报错", () => {
    expect(() =>
      parseAtom({ id: "ka/x", title: "x", kind: "algorithm", check: { type: "code-problem", prompt: "p" } }),
    ).toThrow(/verify/);
  });

  it("quiz 缺 answer 报错", () => {
    expect(() =>
      parseAtom({ id: "ka/x", title: "x", kind: "concept", check: { type: "quiz", prompt: "p" } }),
    ).toThrow(/answer/);
  });
});

describe("buildGraph", () => {
  it("拓扑排序前置在前", () => {
    const g = buildGraph([lc53, dpFund]);
    expect(g.topoOrder).toEqual(["ka/dp-fundamentals", "ka/lc0053"]);
  });

  it("依赖不存在的原子报错", () => {
    expect(() => buildGraph([lc53])).toThrow(/不存在的原子/);
  });

  it("id 重复报错", () => {
    expect(() => buildGraph([lc53, lc53, dpFund])).toThrow(/重复/);
  });

  it("环检测", () => {
    const a = parseAtom({ id: "ka/a", title: "a", kind: "concept", deps: ["ka/b"], check: { type: "quiz", prompt: "p", answer: "x" } });
    const b = parseAtom({ id: "ka/b", title: "b", kind: "concept", deps: ["ka/a"], check: { type: "quiz", prompt: "p", answer: "x" } });
    expect(() => buildGraph([a, b])).toThrow(/环/);
  });
});

describe("deriveStates / readyAtoms", () => {
  const g = buildGraph([dpFund, lc53]);

  it("前置未 done 时 locked，done 后 ready", () => {
    const s0 = deriveStates(g, new Map());
    expect(s0.get("ka/lc0053")).toBe("locked");
    expect(s0.get("ka/dp-fundamentals")).toBe("ready"); // 无前置

    const s1 = deriveStates(g, new Map([["ka/dp-fundamentals", "done"]]));
    expect(s1.get("ka/lc0053")).toBe("ready");
  });

  it("证据状态优先于推导", () => {
    const s = deriveStates(g, new Map([["ka/dp-fundamentals", "learning"]]));
    expect(s.get("ka/dp-fundamentals")).toBe("learning");
    expect(s.get("ka/lc0053")).toBe("locked"); // learning ≠ done
  });

  it("readyAtoms 返回候选池", () => {
    const s = deriveStates(g, new Map([["ka/dp-fundamentals", "done"]]));
    const ready = readyAtoms(g, s);
    expect(ready.map((a) => a.id)).toEqual(["ka/lc0053"]);
  });

  it("unlocks 反查下游", () => {
    expect(unlocks(g, "ka/dp-fundamentals")).toEqual(["ka/lc0053"]);
  });
});
