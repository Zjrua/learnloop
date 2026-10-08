/** 依赖图：KA 之间的前置关系 + 拓扑性质 + ready 判定。
 *
 * 一个原子的状态推导规则：
 *   done/learning 来自 durable 证据；locked/ready 由依赖推导——
 *   所有前置 done → ready；否则 locked。
 */

import type { Atom, MasteryState } from "./atom.ts";

export class GraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphError";
  }
}

export type Graph = {
  readonly atoms: ReadonlyMap<string, Atom>;
  /** dep → 依赖它的原子们（反向边，用于影响面分析） */
  readonly dependents: ReadonlyMap<string, readonly string[]>;
  /** 拓扑序（前置在前）。有环时构造即抛错。 */
  readonly topoOrder: readonly string[];
};

export function buildGraph(atoms: readonly Atom[]): Graph {
  const map = new Map<string, Atom>();
  for (const a of atoms) {
    if (map.has(a.id)) throw new GraphError(`原子 id 重复: ${a.id}`);
    map.set(a.id, a);
  }
  for (const a of atoms) {
    for (const dep of a.deps) {
      if (!map.has(dep)) throw new GraphError(`${a.id} 依赖了不存在的原子: ${dep}`);
      if (dep === a.id) throw new GraphError(`${a.id} 自依赖`);
    }
  }

  const dependents = new Map<string, string[]>();
  for (const a of atoms) {
    for (const dep of a.deps) {
      const list = dependents.get(dep) ?? [];
      list.push(a.id);
      dependents.set(dep, list);
    }
  }

  // Kahn 拓扑排序，顺便查环
  const indeg = new Map<string, number>();
  for (const a of atoms) indeg.set(a.id, a.deps.length);
  const queue = atoms.filter((a) => a.deps.length === 0).map((a) => a.id);
  const topo: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    topo.push(id);
    for (const next of dependents.get(id) ?? []) {
      const d = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  if (topo.length !== atoms.length) {
    const inCycle = atoms.filter((a) => !topo.includes(a.id)).map((a) => a.id);
    throw new GraphError(`依赖图存在环，涉及: ${inCycle.join(", ")}`);
  }

  return { atoms: map, dependents, topoOrder: topo };
}

/** 由一个原子的直接掌握状态（done/learning 证据）推导全部原子的展示状态。 */
export function deriveStates(
  graph: Graph,
  evidence: ReadonlyMap<string, "done" | "learning">,
): Map<string, MasteryState> {
  const states = new Map<string, MasteryState>();
  for (const id of graph.topoOrder) {
    const atom = graph.atoms.get(id);
    if (!atom) continue;
    const direct = evidence.get(id);
    if (direct) {
      states.set(id, direct);
      continue;
    }
    const allDepsDone = atom.deps.every((d) => states.get(d) === "done");
    states.set(id, allDepsDone ? "ready" : "locked");
  }
  return states;
}

/** 所有 ready 原子按拓扑序返回——recommend 的候选池。 */
export function readyAtoms(graph: Graph, states: ReadonlyMap<string, MasteryState>): readonly Atom[] {
  return graph.topoOrder
    .filter((id) => states.get(id) === "ready")
    .map((id) => graph.atoms.get(id))
    .filter((a): a is Atom => a !== undefined);
}

/** 学习某原子会解锁的下游（影响面，用于 status 展示）。 */
export function unlocks(graph: Graph, id: string): readonly string[] {
  return graph.dependents.get(id) ?? [];
}
