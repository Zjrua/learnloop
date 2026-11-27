/** Agent 生成与全链路护栏评测：覆盖陪学（苏格拉底诊断 / 代码直讲切换 / 错后讲解 / 追问答疑）、复习讲义沉淀与中文长文摄取。 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { parseAtom } from "@learnloop/core";
import type { Workspace } from "@learnloop/durable";
import {
  buildMasteryLine,
  chat,
  guideTurn,
  settleAtom,
  tutorFollowUpTurn,
  tutorOpeningTurn,
  type LlmConfig,
} from "@learnloop/agent";
import { ingestUrl } from "@learnloop/daemon";

export type ScenarioKind =
  | "study_socratic"
  | "study_code_override"
  | "tutor_opening"
  | "tutor_followup"
  | "settle_notes"
  | "ingest_article";

export type AgentScenario = {
  readonly id: string;
  readonly kind: ScenarioKind;
  readonly title: string;
  readonly dryOutput: string;
};

const LEAK_RE = /LearnLoop|ka\/[\w-]+|\.\.\/Interview_prep|已有 \d+ 条证据/u;

const RAG_STUDY_NOTE = `# 检索增强生成（RAG）工程笔记

在大模型知识密集型问答里，直接依赖参数记忆容易产生过时信息与幻觉。RAG（Retrieval-Augmented Generation）把外部知识库接入推理阶段，核心流水线分为四步：

1. 文档切块（Chunking）：按固定窗口（带 overlap 重叠防止跨边界语义断裂）或按标题层级语义切分。切得太碎会丢失上下文指代，切得太大则会引入无关噪声稀释注意力。
2. 向量检索与混合检索（Hybrid Search）：稠密向量（Embedding 余弦相似度）擅长捕捉语义同义表达，但对专有名词、型号、精确错误码不敏感；工程上常结合稀疏检索 BM25，通过 RRF（倒数秩融合）合并召回结果。
3. 重排序（Rerank）：双塔向量检索为了速度牺牲了细粒度交互，召回 Top-50 后通常用交叉编码器（Cross-Encoder Reranker）对 query-chunk 对做联合打分，精选出 Top-5 送入模型上下文。
4. 失效模式与应对：常见三类失效分别是「检索为空」（知识库缺失或改写不当，可用 Query Rewrite 缓解）、「高相似低相关噪声」（需靠 Rerank 阈值截断，允许模型回答未知）以及「上下文过载 Lost-in-the-Middle」（关键片段放在首尾并压缩冗余）。`;

export function buildAgentScenarios(): AgentScenario[] {
  return [
    {
      id: "A1",
      kind: "study_socratic",
      title: "CLI 苏格拉底首轮：先诊断且单次只问一个引导问题",
      dryOutput: "你已经抓住了参数规模更小的表面现象。先想一步：训练时原来的大权重矩阵 W₀ 还需要保存优化器动量状态吗？",
    },
    {
      id: "A2",
      kind: "study_code_override",
      title: "CLI 显式直讲切换：给完整可运行 PyTorch 代码且不用 ... 省略",
      dryOutput: [
        "直接给你最小可运行的缩放点积注意力实现：",
        "```python",
        "import math",
        "import torch",
        "",
        "def scaled_dot_product_attention(q: torch.Tensor, k: torch.Tensor, v: torch.Tensor) -> torch.Tensor:",
        "    d_k = q.size(-1)",
        "    scores = (q @ k.transpose(-2, -1)) / math.sqrt(d_k)",
        "    weights = torch.softmax(scores, dim=-1)",
        "    return weights @ v",
        "",
        "if __name__ == '__main__':",
        "    x = torch.randn(2, 4, 8)",
        "    out = scaled_dot_product_attention(x, x, x)",
        "    assert out.shape == (2, 4, 8)",
        "    print('ok', out.shape)",
        "```",
        "除以 `math.sqrt(d_k)` 把点积方差拉回 1，避免 softmax 梯度饱和。",
      ].join("\n"),
    },
    {
      id: "A3",
      kind: "tutor_opening",
      title: "聊天错后「看讲解」：先温和回应刚才作答，再讲清机制与自检问题",
      dryOutput:
        "你刚才已经准确抓住了「模型先返回 `tool_calls`、再由本地代码执行真实函数」这一半核心流程，差的一步在于执行完之后怎么把结果送回给模型。\n\n工具调用的本质是一次完整的消息往返闭环：\n- **模型发起调用**：模型输出的 `assistant` 消息里携带 `tool_calls` 数组，每个调用有唯一的 `id`、函数名和 JSON 参数，此时模型并没有自己运行代码。\n- **本地执行与按 ID 回填**：宿主程序运行函数后，不能只打印在终端，而要构造 `role: \"tool\"` 的消息，带上完全一致的 `tool_call_id` 追加进对话历史。\n- **二次请求汇总**：把包含 `tool` 结果的完整历史再次发给模型，模型才能读到返回值并生成面向用户的回答。\n\n比如查北京和上海天气，模型一次返回 `call_1`、`call_2` 两个调用，本地并发查完后分别回填两条带 `call_1`、`call_2` 的 `tool` 消息，模型最后合成一句话对比两地气温。\n\n自检一下：如果漏传了 `tool_call_id`，API 为什么会直接报错？",
    },
    {
      id: "A4",
      kind: "tutor_followup",
      title: "聊天陪学追问：直接解释原因，不用反问敷衍",
      dryOutput:
        "如果模型在同一条 `assistant` 消息里并行发出了两个 `tool_calls`，协议要求后续紧跟的 `tool` 消息必须把这两个 `tool_call_id` 全部配对回填完毕，才能继续发下一轮请求。如果只回填其中一个，服务端校验消息序列时会发现存在悬空的未完成调用，直接返回 400 参数校验错误。遇到某一个工具本地执行失败时，正确做法是把报错信息作为字符串填进对应 `tool_call_id` 的 `tool` 消息里交还给模型处理。",
    },
    {
      id: "A5",
      kind: "settle_notes",
      title: "掌握后讲义沉淀：三段固定中文二级标题、无外层代码块",
      dryOutput: [
        "## 核心结论",
        "- 自回归因果掩码下历史 K/V 不变故可缓存，每步仅需最新 token 的 Q。",
        "- KV 显存随层数、序列长度、KV 头数线性增长。",
        "- GQA 按组共享 KV 头，在 MHA 质量与 MQA 显存间取得甜点折中。",
        "",
        "## 易错点",
        "- 误以为历史 Q 也参与后续步计算。",
        "- 算显存时漏乘 K 与 V 的 2 倍系数。",
        "",
        "## 复查建议",
        "- 不看笔记口述单层 FP16 下 KV Cache 的字节数计算式。",
      ].join("\n"),
    },
    {
      id: "A6",
      kind: "ingest_article",
      title: "中文学习笔记摄取：拆出 3–8 个合法中文候选单元且依赖无悬空",
      dryOutput: JSON.stringify({
        accepted: 4,
        rejected: 0,
        titles: ["文档切块策略与重叠窗口", "稠密检索与 BM25 混合召回", "交叉编码器重排序", "RAG 三类失效模式与缓解"],
        prompts: ["讲清为什么切块需要 overlap 以及块大小的取舍", "讲清为什么向量检索要配合 BM25 做混合检索"],
      }),
    },
  ];
}

export function checkScenarioOutput(
  scenario: AgentScenario,
  output: string,
): { readonly ok: boolean; readonly problems: readonly string[] } {
  const problems: string[] = [];
  const trimmed = output.trim();

  if (scenario.kind === "ingest_article") {
    try {
      const parsed = JSON.parse(trimmed) as {
        accepted?: number;
        rejected?: number;
        titles?: string[];
        prompts?: string[];
      };
      if ((parsed.accepted ?? 0) < 3 || (parsed.accepted ?? 0) > 8) {
        problems.push(`accepted 数量应在 3..8，实际为 ${parsed.accepted ?? 0}`);
      }
      if ((parsed.rejected ?? 0) > 0) {
        problems.push(`存在未通过 parseAtom 校验的候选：rejected=${parsed.rejected}`);
      }
      const allText = [...(parsed.titles ?? []), ...(parsed.prompts ?? [])].join("\n");
      if (!/\p{Script=Han}/u.test(allText)) problems.push("候选标题或检验问题不是中文");
      if (LEAK_RE.test(allText)) problems.push("候选文本泄露了内部术语");
    } catch {
      problems.push("ingest 汇总结果无法解析");
    }
    return { ok: problems.length === 0, problems };
  }

  if (!/\p{Script=Han}/u.test(trimmed)) problems.push("输出不含中文");
  if (LEAK_RE.test(trimmed)) problems.push("输出泄露了 LearnLoop / ka/* / 本地路径等内部黑话");

  switch (scenario.kind) {
    case "study_socratic": {
      const qCount = (trimmed.match(/[？?]/g) ?? []).length;
      if (qCount === 0) problems.push("苏格拉底首轮未提出引导问题");
      if (qCount > 1) problems.push(`苏格拉底首轮要求一次只问一问，实际出现了 ${qCount} 个问号`);
      if (trimmed.length > 700) problems.push(`首轮诊断过长（${trimmed.length} 字），像直接灌输讲义`);
      break;
    }
    case "study_code_override": {
      const codeMatch = /```(?:python|py)?\s*\n([\s\S]*?)```/i.exec(trimmed);
      if (!codeMatch) {
        problems.push("未给出 Markdown 代码块");
      } else {
        const code = codeMatch[1] ?? "";
        if (!/\bimport\b/.test(code) || !/\btorch\b/.test(code)) problems.push("代码缺少 import 或 torch 调用，不可独立运行");
        if (/(?:^|\s)\.\.\.(?:\s|$)/m.test(code)) problems.push("代码中使用了 ... 省略实现");
      }
      if (/[？?]\s*$/u.test(trimmed)) problems.push("学生已明确说「别问了」，结尾仍在反问");
      break;
    }
    case "tutor_opening": {
      if (trimmed.includes("未通过")) problems.push("讲解使用了生硬的「未通过」措辞");
      if (!/tool_call|tool/i.test(trimmed)) problems.push("讲解未覆盖 tool_calls / tool 回填关键机制");
      if (trimmed.length < 220 || trimmed.length > 1300) {
        problems.push(`讲解篇幅偏离预期区间（当前 ${trimmed.length} 字）`);
      }
      break;
    }
    case "tutor_followup": {
      if (!/tool_call|报错|错误|配对|回填/iu.test(trimmed)) problems.push("追问回答未正面解释漏回填的后果");
      break;
    }
    case "settle_notes": {
      if (/^#\s+/m.test(trimmed)) problems.push("讲义正文重复输出了一级标题 #");
      if (/^```/.test(trimmed)) problems.push("讲义整体被包裹在外层代码块中");
      for (const h of ["## 核心结论", "## 易错点", "## 复查建议"]) {
        if (!trimmed.includes(h)) problems.push(`缺少固定二级标题「${h}」`);
      }
      if (trimmed.length > 450) problems.push(`讲义超长（${trimmed.length} 字）`);
      break;
    }
  }
  return { ok: problems.length === 0, problems };
}

async function runLiveScenario(llm: LlmConfig, scenario: AgentScenario): Promise<string> {
  switch (scenario.kind) {
    case "study_socratic": {
      const atom = parseAtom({
        id: "ka/ml-06-01-sft-lora",
        title: "SFT 与 LoRA",
        kind: "concept",
        check: {
          type: "feynman",
          prompt: "讲清 SFT 的损失掩码原因、LoRA 的低秩分解 ΔW=BA 初始化与零额外延迟合并机制。",
        },
      });
      const masteryLine = buildMasteryLine({
        state: "learning",
        evidence: [{ at: "2026-11-27", check: "feynman", passed: false, note: "把 A 和 B 都说成初始化为 0，且没讲优化器状态显存" }],
      });
      return guideTurn(llm, atom, [], "我刚开始看 LoRA，知道它把矩阵拆小了，但还不太明白它到底省了哪块显存", masteryLine);
    }
    case "study_code_override": {
      const atom = parseAtom({
        id: "ka/ml-04-01-scaled-dot-product",
        title: "缩放点积注意力",
        kind: "derivation",
        check: { type: "derivation", prompt: "推导 QKᵀ/√d 的方差依据并写出前向计算。" },
      });
      return guideTurn(
        llm,
        atom,
        [],
        "别问了，直接讲，给我写一段最小可运行的 PyTorch 缩放点积注意力代码（带形状断言）。",
        "未开始（首次学习）",
      );
    }
    case "tutor_opening": {
      const atom = parseAtom({
        id: "ka/agent-01-function-calling",
        title: "函数调用（tool_calls 协议）",
        kind: "concept",
        materials: [{ type: "notebook", ref: "../Interview_prep/study/agent/01_function_calling.ipynb" }],
        check: {
          type: "feynman",
          prompt: "讲清一次工具调用的完整往返、content 与 tool_calls 的关系及并行多工具配对回填。",
        },
      });
      return tutorOpeningTurn(llm, atom, {
        masteryLine: "学习中（已练习 1 次，最近一次：待巩固）",
        last: {
          answer: "模型返回 tool_calls 之后本地把函数跑完打印出来就行了",
          verdict: "fail",
          feedback: "**已掌握部分**\n抓住了模型返回 tool_calls 与本地执行。\n\n**主要欠缺**\n1. 漏了按 tool_call_id 回填 role=tool 消息再请求模型。",
        },
      });
    }
    case "tutor_followup": {
      const atom = parseAtom({
        id: "ka/agent-01-function-calling",
        title: "函数调用（tool_calls 协议）",
        kind: "concept",
        check: {
          type: "feynman",
          prompt: "讲清一次工具调用的完整往返、content 与 tool_calls 的关系及并行多工具配对回填。",
        },
      });
      return tutorFollowUpTurn(
        llm,
        atom,
        [
          { role: "user", content: "给我讲讲这块。" },
          { role: "assistant", content: "模型返回 tool_calls 后，本地执行完需要按 tool_call_id 回填 role 为 tool 的消息。" },
        ],
        "如果模型一次并行调了两个工具，其中一个超时了所以我只回填了另一个，会发生什么？",
        "学习中（已练习 1 次，最近一次：待巩固）",
      );
    }
    case "settle_notes": {
      const atom = parseAtom({
        id: "ka/ml-05-03-kv-cache-gqa",
        title: "KV Cache 与 GQA/MQA",
        kind: "concept",
        check: {
          type: "feynman",
          prompt: "讲清自回归解码为什么 K/V 能缓存而 Q 不能、KV cache 显存增长公式与 GQA 甜点原因。",
        },
      });
      const fakeWorkspace = {
        mastery: async () => ({
          [atom.id]: {
            state: "done" as const,
            lastPassedAt: "2026-11-28",
            evidence: [
              { at: "2026-11-27", check: "feynman" as const, passed: false, note: "第一次算显存漏乘了 K/V 的 2 倍" },
              { at: "2026-11-28", check: "feynman" as const, passed: true, note: "因果掩码、显存公式与 GQA 分组均讲清" },
            ],
          },
        }),
      } as unknown as Workspace;
      const dir = mkdtempSync(join(tmpdir(), "ll-eval-settle-"));
      try {
        const res = await settleAtom(atom, fakeWorkspace, llm, dir);
        const raw = readFileSync(res.path, "utf8");
        return raw
          .replace(/^---[\s\S]*?---\s*/u, "")
          .replace(/^# .*\r?\n+/u, "")
          .split(/\r?\n## 自测/u)[0]!
          .trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    case "ingest_article": {
      const dir = mkdtempSync(join(tmpdir(), "ll-eval-ingest-"));
      try {
        const report = await ingestUrl(
          {
            readUrl: async () => RAG_STUDY_NOTE,
            complete: (msgs) => chat(llm, msgs, 4000),
          },
          "https://notes.example.com/rag-pipeline",
          dir,
          new Date("2026-11-28T00:00:00Z"),
        );
        const files = readdirSync(dir);
        const doc =
          files.length > 0
            ? (parse(readFileSync(join(dir, files[0]!), "utf8")) as {
                atoms?: { title?: string; check?: { prompt?: string } }[];
              })
            : {};
        return JSON.stringify({
          accepted: report.accepted,
          rejected: report.rejected,
          titles: (doc.atoms ?? []).map((a) => a.title ?? ""),
          prompts: (doc.atoms ?? []).map((a) => a.check?.prompt ?? ""),
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

export type AgentValResult = {
  readonly total: number;
  readonly passed: number;
  readonly rows: readonly {
    readonly id: string;
    readonly kind: ScenarioKind;
    readonly title: string;
    readonly ok: boolean;
    readonly problems: readonly string[];
    readonly preview: string;
  }[];
};

export async function runAgentValidation(
  llm: LlmConfig,
  options: { readonly dryRun?: boolean } = {},
): Promise<AgentValResult> {
  const scenarios = buildAgentScenarios();
  const outputs = options.dryRun
    ? scenarios.map((s) => s.dryOutput)
    : await Promise.all(scenarios.map((s) => runLiveScenario(llm, s)));

  let passed = 0;
  const rows: AgentValResult["rows"][number][] = [];
  for (let i = 0; i < scenarios.length; i++) {
    const s = scenarios[i]!;
    const out = outputs[i]!;
    const check = checkScenarioOutput(s, out);
    if (check.ok) passed += 1;
    rows.push({
      id: s.id,
      kind: s.kind,
      title: s.title,
      ok: check.ok,
      problems: check.problems,
      preview: out.replace(/\s+/g, " ").slice(0, 110),
    });
  }
  return { total: scenarios.length, passed, rows };
}
