/** atoms/*.yaml 加载器：读目录、解析、建图。 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { type Atom, type AtomFile, AtomValidationError, parseAtom } from "@learnloop/core";
import { type Graph, buildGraph, GraphError } from "@learnloop/core";

export type LoadResult =
  | { readonly ok: true; readonly graph: Graph; readonly atoms: readonly Atom[] }
  | { readonly ok: false; readonly errors: readonly string[] };

/** 加载一个 atoms 目录（*.yaml / *.yml）。解析/建图错误聚合返回，不抛。 */
export async function loadAtoms(dir: string): Promise<LoadResult> {
  const errors: string[] = [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
  } catch (e) {
    return { ok: false, errors: [`无法读取目录 ${dir}: ${(e as Error).message}`] };
  }
  if (files.length === 0) {
    return { ok: false, errors: [`目录 ${dir} 里没有任何 *.yaml 原子文件`] };
  }

  const atoms: Atom[] = [];
  for (const f of files.sort()) {
    const raw = await readFile(join(dir, f), "utf8");
    let parsed: unknown;
    try {
      parsed = parse(raw);
    } catch (e) {
      errors.push(`${f}: YAML 语法错误 — ${(e as Error).message}`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object") {
      errors.push(`${f}: 顶层必须是映射`);
      continue;
    }
    // YAML 惯用 snake_case；schema 字段是 camelCase。两者都收（estimate_min 优先级低于显式 estimateMin）。
    const obj = parsed as Record<string, unknown>;
    if (obj.estimateMin === undefined && obj.estimate_min !== undefined) {
      obj.estimateMin = obj.estimate_min;
    }
    try {
      atoms.push(parseAtom(parsed as AtomFile));
    } catch (e) {
      if (e instanceof AtomValidationError) errors.push(`${f}: ${e.message}`);
      else errors.push(`${f}: ${(e as Error).message}`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  try {
    return { ok: true, graph: buildGraph(atoms), atoms };
  } catch (e) {
    return { ok: false, errors: [e instanceof GraphError ? e.message : String(e)] };
  }
}
