/** 真实原子库一致性测试：
 *  - atoms/ 全量可加载、校验通过、依赖图无环；
 *  - scripts/gen-atoms.ts 的 ROWS 与生成的 atoms/*.yaml 逐字一致（防手改生成物后不同步）；
 *  - code-problem 的 verify 相对路径在兄弟仓 ../Interview_prep 存在时全部指向真实文件。 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAtoms } from "../packages/cli/src/loader.ts";
import { ROWS, renderAtomYaml } from "../scripts/gen-atoms.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ATOMS_DIR = join(ROOT, "atoms");

describe("真实原子库一致性", () => {
  it("atoms/ 全量原子加载无报错，DAG 构建无环", async () => {
    const loaded = await loadAtoms(ATOMS_DIR);
    expect(loaded.ok, loaded.ok ? "" : loaded.errors.join("\n")).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.atoms.length).toBeGreaterThanOrEqual(ROWS.length);
    expect(loaded.graph.topoOrder).toHaveLength(loaded.atoms.length);
  });

  it("gen-atoms.ts 的 ROWS 与 atoms/*.yaml 逐字同步（改四线原子必须改 ROWS 再重跑脚本）", () => {
    const drift: string[] = [];
    for (const row of ROWS) {
      const file = join(ATOMS_DIR, `${row.slug}.yaml`);
      if (!existsSync(file)) {
        drift.push(`缺少文件: atoms/${row.slug}.yaml`);
        continue;
      }
      const actual = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const expected = renderAtomYaml(row).replace(/\r\n/g, "\n");
      if (actual !== expected) drift.push(`与 ROWS 不同步: atoms/${row.slug}.yaml`);
    }
    expect(drift).toEqual([]);
  });

  it("code-problem 的 verify 目标文件存在（兄弟仓 ../Interview_prep 存在时校验）", async () => {
    const sibling = resolve(ROOT, "../Interview_prep");
    if (!existsSync(sibling)) return;
    const loaded = await loadAtoms(ATOMS_DIR);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const missing: string[] = [];
    for (const atom of loaded.atoms) {
      if (atom.check.type !== "code-problem") continue;
      const tokens = (atom.check.verify ?? "").split(/\s+/).filter((t) => t.includes("/"));
      for (const rel of tokens) {
        if (!existsSync(resolve(ROOT, rel))) missing.push(`${atom.id} → ${rel}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
