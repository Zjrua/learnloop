/** 仓库级文档一致性：代码地图 ↔ 实际目录、docs 内链、milestones 格式、README 版本行 ↔ lockfile。
 * 文档和代码各改各的，最容易悄悄对不上；这里把「对得上」变成一条会红的测试。
 * 所有路径以仓库根为基准解析，不依赖 process.cwd()。 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** 目录下全部 .md（相对仓库根，POSIX 分隔符） */
function markdownFiles(rel: string): string[] {
  return readdirSync(join(ROOT, rel), { withFileTypes: true }).flatMap((e) => {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) return markdownFiles(child);
    return e.name.endsWith(".md") ? [child] : [];
  });
}

describe("代码地图 ↔ 实际目录", () => {
  const section = /## 代码地图\n([\s\S]*?)(?=\n## |$)/.exec(read("AGENTS.md"))?.[1] ?? "";
  const mapped = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]!.replace(/\/$/, ""));

  it("地图里的每个路径都存在", () => {
    expect(mapped.length).toBeGreaterThan(0);
    for (const p of mapped) {
      expect(existsSync(join(ROOT, p)), `代码地图里的 ${p} 不存在`).toBe(true);
    }
  });

  it("packages/ 下的每个子包，以及 eval / scripts / tests，都在地图里", () => {
    const dirs = [
      ...readdirSync(join(ROOT, "packages")).map((name) => `packages/${name}`),
      "eval",
      "scripts",
      "tests",
    ];
    for (const dir of dirs) {
      expect(mapped.some((p) => p === dir || p.startsWith(`${dir}/`)), `${dir} 不在代码地图里`).toBe(true);
    }
  });
});

describe("docs 内链", () => {
  const files = ["README.md", "AGENTS.md", ...markdownFiles("docs")];
  const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;

  it("确实有内链可查", () => {
    const internal = files
      .flatMap((f) => [...read(f).matchAll(LINK)].map((m) => m[1]!))
      .filter((t) => !/^(https?:|mailto:)/.test(t) && t.split("#")[0] !== "");
    expect(internal.length).toBeGreaterThan(5);
  });

  it("相对链接都指向仓库里存在的文件或目录", () => {
    const broken: string[] = [];
    for (const file of files) {
      for (const m of read(file).matchAll(LINK)) {
        const target = m[1]!;
        if (/^(https?:|mailto:)/.test(target)) continue;
        const path = target.split("#")[0] ?? "";
        if (path === "") continue;
        if (!existsSync(resolve(dirname(join(ROOT, file)), decodeURIComponent(path)))) {
          broken.push(`${file} → ${target}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});

describe("milestones 格式", () => {
  it("条目形如「- **M<n> ✅**」，编号从 1 起连续递增、各出现一次", () => {
    const nums = [...read("docs/milestones.md").matchAll(/^- \*\*M(\d+) ✅\*\*/gm)].map((m) => Number(m[1]!));
    expect(nums.length).toBeGreaterThan(0);
    expect(nums).toEqual(nums.map((_, i) => i + 1));
  });
});

describe("README 版本行 ↔ lockfile", () => {
  it("技术底座里的 pi-durable 版本等于 lockfile 锁定的版本", () => {
    const readme = /@earendil-works\/pi-durable@(\d+\.\d+\.\d+)/.exec(read("README.md"))?.[1];
    const lock = JSON.parse(read("package-lock.json")) as {
      packages: Record<string, { version?: string }>;
    };
    expect(readme).toBeDefined();
    expect(readme).toBe(lock.packages["node_modules/@earendil-works/pi-durable"]?.version);
  });
});
