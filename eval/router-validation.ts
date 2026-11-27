/** Router + Assessor 真实中文意图评测集：检验飞书/终端碎片消息的两阶段路由准确率。
 *
 * - Stage 1 (gate)：显式指令、在途答题绑定、纯链接、空语音，必须 0 token 命中确定性规则。
 * - Stage 2 (assessor)：口语化追问、碎片时间求题、日常复盘/环境排障闲聊、群消息与表情噪音，检验模型四分类（learn / practice / chat / ignore）。
 */

import { gate, route, type Assessor, type Decision, type RouterInput } from "@learnloop/daemon";
import { wilsonCi } from "./stats.ts";

export type RouteOutcome = "study" | "micro" | "chat" | "ignore" | "attach" | "ingest" | "plan" | "status" | "stop";

export type RouterValSample = RouterInput & {
  readonly id: string;
  readonly stage: "gate" | "assessor";
  readonly expected: RouteOutcome;
  readonly note: string;
};

export function decisionOutcome(d: Decision): RouteOutcome {
  if (d.action === "attach") return "attach";
  if (d.action === "ignore") return "ignore";
  return d.intent.kind;
}

export function buildRouterValidationSet(): RouterValSample[] {
  const rows: Omit<RouterValSample, "id">[] = [
    // ---- Stage 1: Deterministic Gate（10 条，0 Token） ----
    { stage: "gate", text: "来一题", hasAudio: false, asked: false, expected: "micro", note: "显式要题" },
    { stage: "gate", text: "不会，用语音给我讲讲注意力机制", hasAudio: false, asked: true, expected: "study", note: "卡住求语音讲解（优先于答题绑定）" },
    { stage: "gate", text: "刚才那道题是什么意思？", hasAudio: false, asked: false, expected: "study", note: "指代追问上一题" },
    { stage: "gate", text: "今天学什么？", hasAudio: false, asked: false, expected: "plan", note: "查看今日学习计划" },
    { stage: "gate", text: "进度", hasAudio: false, asked: false, expected: "status", note: "查看掌握度状态" },
    { stage: "gate", text: "不学了！", hasAudio: false, asked: true, expected: "stop", note: "收起在途题目" },
    {
      stage: "gate",
      text: "因为最后一步要么跨 1 阶要么跨 2 阶，所以状态转移是 dp[i] = dp[i-1] + dp[i-2]",
      hasAudio: false,
      asked: true,
      expected: "attach",
      note: "在途题目的正常作答直投",
    },
    { stage: "gate", text: "", hasAudio: true, asked: false, expected: "micro", note: "空闲时发纯语音条触发出题" },
    { stage: "gate", text: "看看这篇 https://arxiv.org/abs/2307.08691", hasAudio: false, asked: false, expected: "ingest", note: "随手转发论文链接摄取" },
    { stage: "gate", text: "   ", hasAudio: false, asked: false, expected: "ignore", note: "纯空白消息忽略" },

    // ---- Stage 2: LLM Assessor — learn -> study（4 条） ----
    {
      stage: "assessor",
      text: "刚才那步为什么要除以根号 d 我还是没太转过弯来",
      hasAudio: false,
      asked: false,
      expected: "study",
      note: "口语表达没理解推导步骤（应进陪学而非出题）",
    },
    {
      stage: "assessor",
      text: "反向传播里矩阵转置的维度老是对不上，到底该怎么推导啊？",
      hasAudio: false,
      asked: false,
      expected: "study",
      note: "卡在数学维度推导求梳理",
    },
    {
      stage: "assessor",
      text: "我对 LoRA 为什么把 B 初始化成 0 而 A 用高斯分布这点很困惑",
      hasAudio: false,
      asked: false,
      expected: "study",
      note: "陈述概念困惑（求讲解）",
    },
    {
      stage: "assessor",
      text: "自回归解码的时候为什么 Q 不能像 K 和 V 那样一起缓存起来？",
      hasAudio: false,
      asked: false,
      expected: "study",
      note: "针对核心课程机制追问为什么",
    },

    // ---- Stage 2: LLM Assessor — practice -> micro（4 条） ----
    {
      stage: "assessor",
      text: "现在坐地铁刚好有五分钟空闲，给我整道小题练练手吧",
      hasAudio: false,
      asked: false,
      expected: "micro",
      note: "通勤微碎片时间主动求题",
    },
    {
      stage: "assessor",
      text: "刚把注意力机制那章看完了，出个问题检验一下我真懂了没",
      hasAudio: false,
      asked: false,
      expected: "micro",
      note: "学完一节后主动要求自测",
    },
    {
      stage: "assessor",
      text: "午休睡醒脑子有点木，抽一道之前学过的概念题帮我醒醒脑",
      hasAudio: false,
      asked: false,
      expected: "micro",
      note: "口语化求抽查复习题",
    },
    {
      stage: "assessor",
      text: "这块我觉得自己掌握得差不多了，来考我一道题试试看",
      hasAudio: false,
      asked: false,
      expected: "micro",
      note: "非标准句式请求被考",
    },

    // ---- Stage 2: LLM Assessor — chat（4 条） ----
    {
      stage: "assessor",
      text: "今天加班改了一整天线上事故，脑子转不动了，跟你吐槽两句",
      hasAudio: false,
      asked: false,
      expected: "chat",
      note: "日常情绪交流与闲聊",
    },
    {
      stage: "assessor",
      text: "我刚才试着给组里实习生复述了一遍双指针，感觉比自己闷头看书清楚多了",
      hasAudio: false,
      asked: false,
      expected: "chat",
      note: "分享学习体会（非求讲也非求考）",
    },
    {
      stage: "assessor",
      text: "最近大模型领域有什么值得关注的开源新模型发布吗？",
      hasAudio: false,
      asked: false,
      expected: "chat",
      note: "行业动态开放问答（走联网问答）",
    },
    {
      stage: "assessor",
      text: "我在 Windows 终端里跑 Python 脚本报了 UnicodeEncodeError，一般怎么排查？",
      hasAudio: false,
      asked: false,
      expected: "chat",
      note: "日常开发环境报错排查",
    },

    // ---- Stage 2: LLM Assessor — ignore（4 条） ----
    { stage: "assessor", text: "收到👌", hasAudio: false, asked: false, expected: "ignore", note: "简短收到确认不需回复" },
    { stage: "assessor", text: "哈哈哈哈笑死我了", hasAudio: false, asked: false, expected: "ignore", note: "纯语气词笑声" },
    {
      stage: "assessor",
      text: "@全体成员 今晚八点半组会改到三楼会议室，请大家准时参加",
      hasAudio: false,
      asked: false,
      expected: "ignore",
      note: "群聊行政通知噪音",
    },
    { stage: "assessor", text: "[动画表情]", hasAudio: false, asked: false, expected: "ignore", note: "IM 表情占位文本" },
  ];

  return rows.map((r, i) => ({ id: `R${i + 1}`, ...r }));
}

export type RouterValResult = {
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly accuracyCi: readonly [number, number];
  readonly gatePassed: number;
  readonly gateTotal: number;
  readonly assessorPassed: number;
  readonly assessorTotal: number;
  readonly failures: readonly {
    readonly id: string;
    readonly stage: "gate" | "assessor";
    readonly text: string;
    readonly expected: RouteOutcome;
    readonly actual: RouteOutcome;
    readonly note: string;
  }[];
};

export async function runRouterValidation(
  samples: readonly RouterValSample[],
  assessor: Assessor,
  concurrency = 4,
): Promise<RouterValResult> {
  // 先校验所有标注为 assessor 的样本确实不会被 gate 提前截走
  for (const s of samples) {
    if (s.stage === "assessor" && gate(s) !== undefined) {
      throw new Error(`样本 ${s.id} 标注为 assessor，但被 gate 提前命中：${s.text}`);
    }
  }

  const actuals = new Array<RouteOutcome>(samples.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++;
      const s = samples[idx];
      if (s === undefined) return;
      actuals[idx] = decisionOutcome(await route(assessor, s));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, samples.length)) }, () => worker()));

  let passed = 0;
  let gatePassed = 0;
  let gateTotal = 0;
  let assessorPassed = 0;
  let assessorTotal = 0;
  const failures: RouterValResult["failures"][number][] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const actual = actuals[i]!;
    const ok = actual === s.expected;
    if (ok) passed += 1;
    else failures.push({ id: s.id, stage: s.stage, text: s.text, expected: s.expected, actual, note: s.note });

    if (s.stage === "gate") {
      gateTotal += 1;
      if (ok) gatePassed += 1;
    } else {
      assessorTotal += 1;
      if (ok) assessorPassed += 1;
    }
  }

  return {
    total: samples.length,
    passed,
    accuracy: passed / samples.length,
    accuracyCi: wilsonCi(passed, samples.length),
    gatePassed,
    gateTotal,
    assessorPassed,
    assessorTotal,
    failures,
  };
}
