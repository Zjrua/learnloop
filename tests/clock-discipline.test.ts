/** daemon 时钟纪律扫描：核心状态机与发件箱必须走注入时钟，禁止混入系统时钟。
 *  允许的极少数例外（墙钟超时、默认时钟回退）必须在上一行标注 `// clock-allow:`。 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHECKED_FILES = [
  "packages/daemon/src/daemon.ts",
  "packages/daemon/src/outbox.ts",
  "packages/daemon/src/tutoring.ts",
  "packages/daemon/src/tasks.ts",
  "packages/daemon/src/rhythm.ts",
];

describe("daemon 时钟纪律", () => {
  it("核心模块不出现未豁免的 Date.now() 或零参 new Date()", () => {
    const violations: string[] = [];
    for (const rel of CHECKED_FILES) {
      const lines = readFileSync(join(ROOT, rel), "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        // 允许 options.now ?? (() => Date.now()) 这一处默认时钟定义
        if (/options\.now\s*\?\?/.test(line)) continue;
        if (!/\bDate\.now\(\)|\bnew Date\(\s*\)/.test(line)) continue;
        const prev = lines[i - 1] ?? "";
        if (prev.includes("clock-allow:") || line.includes("clock-allow:")) continue;
        violations.push(`${rel}:${i + 1}: ${trimmed}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
