/** eval 统计基础设施（TS 重写，方法论照搬旧版 eval/stats.py）。
 *
 * Wilson 区间 / Cohen's κ / McNemar——judge 质量与 pass 率的推断基础。
 * 纯手写不依赖 npm 包：公式小，依赖不值。
 */

/** 二项比例的 Wilson score 置信区间（95% 默认）。小样本不越界 [0,1]。 */
export function wilsonCi(k: number, n: number, z = 1.96): readonly [number, number] {
  if (n <= 0) throw new Error(`n 必须 > 0, 收到 ${n}`);
  if (k < 0 || k > n) throw new Error(`k 越界: ${k} / ${n}`);
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export type Confusion = {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly tn: number;
};

export type JudgeMetrics = {
  readonly precision: number; // PPV
  readonly recall: number; // 灵敏度
  readonly specificity: number;
  readonly f1: number;
  readonly accuracy: number;
  readonly accuracyCi: readonly [number, number]; // Wilson
};

/** judge 诊断指标。正类 = fail（有缺陷）。 */
export function judgeMetrics({ tp, fp, fn, tn }: Confusion): JudgeMetrics {
  const n = tp + fp + fn + tn;
  if (n === 0) throw new Error("空混淆矩阵");
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const specificity = tn + fp > 0 ? tn / (tn + fp) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const accuracy = (tp + tn) / n;
  return {
    precision,
    recall,
    specificity,
    f1,
    accuracy,
    accuracyCi: wilsonCi(tp + tn, n),
  };
}

/** 退化基线「永远 pass」：正类 = fail，全判 pass 时 should-fail 全记 fn、should-pass 全记 tn。
 * 输入为逐样本的 should-pass 标注；dry-run 桩与真实 judge 用同一计算，不各算各的。 */
export function degenerateBaseline(labels: readonly boolean[]): JudgeMetrics {
  const fn = labels.filter((l) => !l).length;
  const tn = labels.filter((l) => l).length;
  if (fn + tn === 0) throw new Error("空样本集");
  return judgeMetrics({ tp: 0, fp: 0, fn, tn });
}

/** Cohen's κ：两评定者一致性（judge vs 人工标注）。 */
export function cohensKappa(a: readonly boolean[], b: readonly boolean[]): number {
  if (a.length !== b.length || a.length === 0) throw new Error("数组须等长非空");
  const n = a.length;
  const agree = a.filter((x, i) => x === b[i]).length / n;
  const pYesA = a.filter(Boolean).length / n;
  const pYesB = b.filter(Boolean).length / n;
  const pe = pYesA * pYesB + (1 - pYesA) * (1 - pYesB);
  if (pe === 1) return agree === 1 ? 1 : 0;
  return (agree - pe) / (1 - pe);
}

/** McNemar 精确检验（二项版）：配对二值 A/B 无差异的原假设 p 值。
 * 输入为逐样本通过布尔；返回双侧精确 p。 */
export function mcnemarExact(a: readonly boolean[], b: readonly boolean[]): number {
  if (a.length !== b.length || a.length === 0) throw new Error("数组须等长非空");
  let n01 = 0; // A fail, B pass
  let n10 = 0; // A pass, B fail
  for (let i = 0; i < a.length; i++) {
    if (a[i] === false && b[i] === true) n01 += 1;
    if (a[i] === true && b[i] === false) n10 += 1;
  }
  const n = n01 + n10;
  if (n === 0) return 1;
  const k = Math.min(n01, n10);
  // 双侧二项精确：P(X<=k 或 X>=n-k)，X~Bin(n, 0.5)
  let p = 0;
  const coeff = (nn: number, kk: number): number => {
    let c = 1;
    for (let i = 0; i < kk; i++) c = (c * (nn - i)) / (i + 1);
    return c;
  };
  for (let i = 0; i <= k; i++) p += coeff(n, i);
  p *= 2 * Math.pow(0.5, n);
  return Math.min(1, p);
}
