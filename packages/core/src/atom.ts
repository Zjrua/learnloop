/** Knowledge Atom（知识原子）— 最小可检验的学习单元。
 *
 * 设计要点：mastery 不由用户勾选，由 check 的实际执行证据驱动。
 * schema 版本化（version 字段），后续 migrate 走 durable 文档定义。
 */

export const ATOM_SCHEMA_VERSION = 1;

/** 原子类别：concept 概念 / algorithm 算法题 / derivation 推导 / project-skill 项目技能 */
export type AtomKind = "concept" | "algorithm" | "derivation" | "project-skill";

/** 检验方式：quiz 问答 / feynman 费曼自测（judge 评分）/ code-problem 跑测试 / derivation 推导复现 */
export type CheckType = "quiz" | "feynman" | "code-problem" | "derivation";

export type CheckSpec = {
  readonly type: CheckType;
  readonly prompt: string;
  /** code-problem：测试执行命令（相对项目根）。其余类型由 judge/答案比对处理。 */
  readonly verify?: string;
  /** quiz 类型的标准答案（比对用） */
  readonly answer?: string;
};

export type MaterialRef = {
  readonly type: string; // leetcode | d2l-section | url | file | ...
  readonly ref: string;
};

export type MasteryState = "locked" | "ready" | "learning" | "done";

/** 掌握证据：一次 check 执行留下的记录 */
export type MasteryEvidence = {
  readonly at: string; // ISO date
  readonly check: CheckType;
  readonly passed: boolean;
  readonly note?: string;
};

/** atoms/*.yaml 文件的序列化形态（用户在 YAML 里写的） */
export type AtomFile = {
  readonly version?: number;
  readonly id: string; // 形如 "ka/lc0053"
  readonly title: string;
  readonly kind: AtomKind;
  readonly deps?: readonly string[];
  readonly materials?: readonly MaterialRef[];
  readonly check: CheckSpec;
  readonly estimateMin?: number; // 预计学习时长（分钟），供调度参考
  readonly tags?: readonly string[];
};

/** 解析 + 校验后的内存形态 */
export type Atom = Required<Pick<AtomFile, "id" | "title" | "kind" | "check">> & {
  readonly version: number;
  readonly deps: readonly string[];
  readonly materials: readonly MaterialRef[];
  readonly estimateMin: number;
  readonly tags: readonly string[];
};

export class AtomValidationError extends Error {
  readonly atomId: string;
  readonly problems: readonly string[];
  constructor(atomId: string, problems: readonly string[]) {
    super(`atom ${atomId}: ${problems.join("; ")}`);
    this.name = "AtomValidationError";
    this.atomId = atomId;
    this.problems = problems;
  }
}

const KINDS: readonly AtomKind[] = ["concept", "algorithm", "derivation", "project-skill"];
const CHECK_TYPES: readonly CheckType[] = ["quiz", "feynman", "code-problem", "derivation"];

/** 校验并规范化一个 AtomFile。失败抛 AtomValidationError（聚合所有问题）。 */
export function parseAtom(raw: AtomFile): Atom {
  const problems: string[] = [];
  const id = raw.id ?? "(missing id)";

  if (!raw.id || !/^ka\/[\w-]+$/.test(raw.id)) problems.push("id 必须形如 ka/<slug>");
  if (!raw.title?.trim()) problems.push("title 不能为空");
  if (!KINDS.includes(raw.kind)) problems.push(`kind 必须是 ${KINDS.join("/")} 之一`);
  if (!raw.check) {
    problems.push("check 必填（掌握度由检验证据驱动）");
  } else {
    if (!CHECK_TYPES.includes(raw.check.type)) problems.push(`check.type 必须是 ${CHECK_TYPES.join("/")} 之一`);
    if (!raw.check.prompt?.trim()) problems.push("check.prompt 不能为空");
    if (raw.check.type === "code-problem" && !raw.check.verify?.trim())
      problems.push("code-problem 必须提供 verify 命令");
    if (raw.check.type === "quiz" && !raw.check.answer?.trim())
      problems.push("quiz 必须提供 answer 用于比对");
  }
  for (const dep of raw.deps ?? []) {
    if (!/^ka\/[\w-]+$/.test(dep)) problems.push(`dep "${dep}" 格式非法`);
  }

  if (problems.length > 0) throw new AtomValidationError(id, problems);

  return {
    version: raw.version ?? ATOM_SCHEMA_VERSION,
    id: raw.id,
    title: raw.title.trim(),
    kind: raw.kind,
    deps: raw.deps ?? [],
    materials: raw.materials ?? [],
    check: raw.check,
    estimateMin: raw.estimateMin ?? 30,
    tags: raw.tags ?? [],
  };
}
