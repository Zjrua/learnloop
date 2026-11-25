/** judge 验证集：人工构造的带标注样本，量化 feynman/quiz judge 的判定质量。
 *
 * 构造原则（照搬旧版方法论，验证集本体换成本项目域）：
 *  - 每个模板 × (S+ 完整作答 / S− 三类缺陷轮换：缺关键要素 / 概念错误 / 答非所问)
 *  - 正类 = fail（有缺陷）。输出混淆矩阵 + Wilson CI + κ + 退化基线对照
 *
 * 局限性（同旧版）：人工构造非盲标；S− 是刻意明显缺陷，结论仅限定
 * 「对明显缺陷的检出能力」；prevalence 是人为配比（按样本实际算，见 prevalence；默认验证集 60%），
 * 不可外推 PPV。
 */

import type { LlmConfig } from "@learnloop/agent";
import { chat } from "@learnloop/agent";
import { judge } from "@learnloop/agent";
import { cohensKappa, degenerateBaseline, judgeMetrics, wilsonCi } from "./stats.ts";

export type ValSample = {
  readonly id: string;
  readonly question: string;
  readonly reference: string;
  readonly answer: string;
  readonly label: boolean; // true = should pass
  readonly defect?: string;
};

/** 4 模板 × 2 正例 + 2 负例（三类缺陷轮换）= 12 样本。 */
export function buildValidationSet(): ValSample[] {
  const samples: ValSample[] = [];
  const templates = [
    {
      topic: "dp-fundamentals",
      question: "用爬楼梯讲清 DP 三要素：状态定义、转移方程、边界初始化，并说明与记忆化搜索的关系",
      reference:
        "①状态定义：dp[i] 表示爬到第 i 阶的方法数；②转移方程：dp[i]=dp[i-1]+dp[i-2]（最后一步跨 1 或 2 阶）；③初始化：dp[0]=1、dp[1]=1。记忆化搜索是自顶向下递归+缓存，与自底向上递推等价。",
      good: "三要素：状态定义 dp[i] 是爬到第 i 阶的方法数；转移方程 dp[i]=dp[i-1]+dp[i-2]，因为最后一步要么跨 1 阶要么跨 2 阶；初始化 dp[0]=1、dp[1]=1，答案取 dp[n]。记忆化搜索是自顶向下递归加缓存子问题结果，与自底向上递推的 DP 等价，只是求解顺序不同。",
      defects: [
        { text: "DP 就是把大问题拆成小问题，爬楼梯就是斐波那契，代码写个循环就行。", tag: "缺关键要素（三要素全没讲）" },
        { text: "dp[i] 表示前 i 阶楼梯的总数，转移方程是 dp[i]=dp[i-1]*2，初始化 dp[0]=0。记忆化搜索和 DP 是两种不同的算法，记忆化更慢。", tag: "概念错误（转移方程与初始化都错）" },
        { text: "贪心算法每步选局部最优，也能解决爬楼梯问题，只要每步都迈 2 阶就能最快到顶。", tag: "答非所问（讲成贪心）" },
      ],
    },
    {
      topic: "hash-table",
      question: "讲清哈希表平均 O(1) 查找的原理，以及最坏情况退化的原因与对策",
      reference:
        "通过 hash 函数把 key 映射到桶数组下标，平均桶内链长为装载因子 α=n/m，查找只需 O(1+α)。最坏：全部 key 冲突到一个桶 → O(n)。对策：链地址法 + 负载因子超阈值扩容 rehash；或用平衡树桶（Java 8+ TreeMap 桶）保证 O(log n)。",
      good: "哈希表用 hash 函数把 key 映射成数组下标，直接寻址。平均情况下元素均匀分布在各桶，每个桶平均只有装载因子个元素，所以查找是 O(1)。最坏情况是所有 key 都哈希到同一个桶（比如恶意构造的冲突攻击或坏 hash 函数），退化成链表 O(n)。对策：控制负载因子、超阈值时扩容并 rehash；Java 8 里链表过长会转红黑树，保证 O(log n)。",
      defects: [
        { text: "哈希表查找是 O(1)，因为它是无序的，无序的东西查起来快。", tag: "缺关键要素（原理没讲）" },
        { text: "哈希表最坏是 O(log n)，因为底层是红黑树实现的，冲突时自动旋转。", tag: "概念错误（最坏复杂度错）" },
        { text: "数组的随机访问是 O(1)，因为内存是连续的，CPU 缓存友好，所以遍历数组也比链表快。", tag: "答非所问（讲成数组 vs 链表）" },
      ],
    },
    {
      topic: "two-pointers",
      question: "讲清对撞双指针求两数之和（有序数组）的正确性：为什么不会漏解",
      reference:
        "初始 l=0、r=n-1。和偏小移 l（排除 l 与任何 >r 候选配对吗？不——排除的是 l 与当前 r 及右侧已排除值的配对，因为那些和更小必不等于 target；等价地：若解是 (l, r') r'<r，则早前 r 递减时已排除）。归纳不变量：解若存在必在 [l, r] 内。每步移动安全排除一整行/列候选 → 不漏。",
      good: "对撞双指针 l 从左、r 从右。若 nums[l]+nums[r] < target，说明 nums[l] 与当前 r 及更右的任何数配对都偏小（r 已是当前区间最大），所以 l 可以安全右移，不会漏掉解；反之 r 左移。不变量是：解始终在 [l,r] 区间内，每次移动都排除了不可能包含解的候选，所以不会漏。",
      defects: [
        { text: "双指针就是两个指针往中间走，遇到和等于目标就返回，很直观不会漏。", tag: "缺关键要素（正确性论证没有）" },
        { text: "双指针不会漏解是因为每次都检查了所有组合，l 和 r 把每种可能都枚举了一遍，只是顺序特殊。", tag: "概念错误（并非枚举所有组合）" },
        { text: "二分查找每次排除一半，时间 O(log n)，也可以用来找两数之和，先二分找 target-nums[i] 再返回。", tag: "答非所问（讲成二分）" },
      ],
    },
    {
      topic: "linked-list",
      question: "讲清快慢指针检测链表环的原理，以及为什么相遇后把一指针放回头部再同速走会在入环点相遇",
      reference:
        "快指针每次 2 步、慢指针 1 步，有环必相遇（每轮差距 -1）。设头到入环点 a、入环点到相遇点 b、相遇点回到入环点 c。相遇时慢走了 a+b，快走 a+b+k(b+c)，2(a+b)=a+b+k(b+c) → a=k(b+c)-b=c+(k-1)(b+c)。即从头走 a 步 = 从相遇点走 c+(k-1)圈，都到入环点。",
      good: "快指针一步走 2、慢指针走 1。如果有环，快指针每轮追近 1 步，一定追上慢指针。相遇后把一个指针放回头部，两个都改为一步一走：设头到入环点距离 a，入环点到相遇点 b，环剩余 c。相遇时慢走了 a+b，快走了 a+b 加上若干整圈，速度两倍推出 a = c + 整圈数。所以从头出发走 a 步和从相遇点出发走 c+整圈步会在入环点同时到达，相遇处就是入环点。",
      defects: [
        { text: "快慢指针相遇就说明有环，把一个放回头部再走就能找到入环点，这是 Floyd 定理，记住结论就行。", tag: "缺关键要素（为什么没讲）" },
        { text: "相遇后放回头部同速走，会在环的中点相遇，因为两个指针速度一样，走过的路程平均分配。", tag: "概念错误（相遇点错）" },
        { text: "用哈希表存访问过的节点也能检测环，空间 O(n)，但更简单可靠，工程上应该优先用哈希表。", tag: "答非所问（讲成哈希表方案）" },
      ],
    },
  ];

  let id = 0;
  for (const t of templates) {
    samples.push({ id: `S${++id}`, question: t.question, reference: t.reference, answer: t.good, label: true });
    samples.push({ id: `S${++id}`, question: t.question, reference: t.reference, answer: t.good, label: true });
    for (const d of t.defects) {
      samples.push({ id: `S${++id}`, question: t.question, reference: t.reference, answer: d.text, label: false, defect: d.tag });
    }
  }
  return samples;
}

/** dry-run 桩 judge：启发式假判定（作答里出现具体数字 / 公式 / 术语就当 pass）。
 * 只验证管道与统计代码，不代表模型质量——打印时必须与退化基线分开算。 */
export function stubVerdict(s: ValSample): boolean {
  return /dp\[|O\(|哈希|指针|入环|装载因子|不变量|等价/.test(s.answer);
}

export type JudgeValResult = {
  /** 只统计已判定（pass / fail）的样本 */
  readonly confusion: { tp: number; fp: number; fn: number; tn: number };
  readonly metrics: ReturnType<typeof judgeMetrics>;
  readonly kappa: number;
  readonly degenerateBaseline: ReturnType<typeof judgeMetrics>;
  /** judge 返回 unavailable（判分器自身故障）的样本：不计入混淆矩阵 / κ / 退化基线，单独计数 */
  readonly unavailable: number;
  readonly unavailableIds: readonly string[];
  /** 已判定样本的逐条结果（不含 unavailable 的） */
  readonly samples: readonly {
    id: string;
    label: boolean;
    predicted: boolean;
    ok: boolean;
    feedback: string;
    defect?: string;
  }[];
};

/** judge 回归的归档文档（Markdown）：日期、模型、矩阵与指标、逐样本判定。
 * 归档进 eval/archives/，让「20/20」这类口头声明有仓内可查的记录。 */
export function buildArchiveDoc(input: {
  readonly date: string;
  readonly model: string;
  readonly result: JudgeValResult;
  readonly samples: readonly ValSample[];
}): string {
  const { date, model, result: r, samples } = input;
  const labelName = (l: boolean) => (l ? "ok" : "not_ok");
  const brief = (s: string) => s.slice(0, 120).replace(/\s+/g, " ");
  const lines: string[] = [
    `# judge 回归 ${date}`,
    "",
    `- 日期：${date}`,
    `- 模型：${model}`,
    `- 验证集：${samples.length} 样本（${samples.filter((s) => s.label).length} ok + ${samples.filter((s) => !s.label).length} not_ok），正类 = fail`,
    "",
    "## 指标",
    "",
    `- 混淆矩阵：tp=${r.confusion.tp} fp=${r.confusion.fp} fn=${r.confusion.fn} tn=${r.confusion.tn}`,
    `- accuracy = ${r.metrics.accuracy.toFixed(2)}  Wilson 95% CI [${r.metrics.accuracyCi[0].toFixed(2)}, ${r.metrics.accuracyCi[1].toFixed(2)}]`,
    `- precision(fail) = ${r.metrics.precision.toFixed(2)}  recall = ${r.metrics.recall.toFixed(2)}  f1 = ${r.metrics.f1.toFixed(2)}`,
    `- Cohen's κ = ${r.kappa.toFixed(2)}`,
    `- 退化基线（永远-pass）accuracy = ${r.degenerateBaseline.accuracy.toFixed(2)}`,
    `- unavailable: ${r.unavailable}（未计入）${r.unavailableIds.length > 0 ? `：${r.unavailableIds.join(", ")}` : ""}`,
    "",
    "## 逐样本判定",
    "",
    "| id | 标注 | 判定 | 对错 | feedback（前 120 字） |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const s of r.samples) {
    lines.push(
      `| ${s.id} | ${labelName(s.label)} | ${s.predicted ? "pass" : "fail"} | ${s.ok ? "✓" : "✗"} | ${brief(s.feedback)} |`,
    );
  }
  if (r.unavailable > 0) {
    lines.push("", "## unavailable 样本（判分器故障，未计入）", "");
    for (const id of r.unavailableIds) {
      const s = samples.find((x) => x.id === id);
      lines.push(`- ${id}（标注 ${s === undefined ? "?" : labelName(s.label)}，无判定与 feedback）`);
    }
  }
  lines.push("", limitations(samples), "");
  return lines.join("\n");
}

/** 正类（fail，有缺陷）在样本里的占比。PPV 依赖它，而验证集的正负比是人为配的，不能外推到真实作答。 */
export function prevalence(samples: readonly ValSample[]): number {
  return samples.length === 0 ? 0 : samples.filter((s) => s.label === false).length / samples.length;
}

/** 局限说明（归档与终端输出共用同一句）：prevalence 按样本实际算，四舍五入成百分数。 */
export function limitations(samples: readonly ValSample[]): string {
  return `局限：人工构造非盲标；S- 为明显缺陷，结论限「明显缺陷检出」；prevalence ${Math.round(prevalence(samples) * 100)}% 不可外推 PPV。`;
}

/** 跑 judge 验证：每样本判 1 次（judge 内部已要求严格 JSON，多次投票留 M5 按需加）。 */
export async function runJudgeValidation(
  llm: LlmConfig,
  samples: readonly ValSample[] = buildValidationSet(),
): Promise<JudgeValResult> {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const rows: JudgeValResult["samples"][number][] = [];
  const unavailableIds: string[] = [];
  for (const s of samples) {
    const r = await judge(llm, s.question, s.reference, s.answer);
    // 判分器故障不是误判：不进矩阵，否则 LLM 抖动会被算成 fail，污染 accuracy / κ
    if (r.verdict === "unavailable") {
      unavailableIds.push(s.id);
      continue;
    }
    const predictedPass = r.verdict === "pass";
    // 正类 = fail（有缺陷）
    if (s.label === false && !predictedPass) tp += 1;
    else if (s.label === true && !predictedPass) fp += 1;
    else if (s.label === false && predictedPass) fn += 1;
    else tn += 1;
    rows.push({ id: s.id, label: s.label, predicted: predictedPass, ok: s.label === predictedPass, feedback: r.feedback, ...(s.defect === undefined ? {} : { defect: s.defect }) });
  }
  if (rows.length === 0) {
    throw new Error(`没有已判定样本（${unavailableIds.length} 个全部 unavailable），无法计算混淆矩阵与 κ`);
  }
  const labels = rows.map((r) => r.label);
  const preds = rows.map((r) => r.predicted);
  return {
    confusion: { tp, fp, fn, tn },
    metrics: judgeMetrics({ tp, fp, fn, tn }),
    kappa: cohensKappa(labels, preds),
    // 退化基线「永远 pass」：按已判定样本的 should-pass 标注统一计算（stats.degenerateBaseline）
    degenerateBaseline: degenerateBaseline(rows.map((r) => r.label)),
    unavailable: unavailableIds.length,
    unavailableIds,
    samples: rows,
  };
}
