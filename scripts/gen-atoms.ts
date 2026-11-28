/** 一次性生成脚本：把 Interview_prep 四线教材（notebook 级）批量写成 atoms/*.yaml。
 *
 * 数据表即策展层：标题/依赖/check prompt 全部人工逐条审定，重跑幂等覆盖同名文件。
 * 用法：node --experimental-strip-types scripts/gen-atoms.ts [atomsDir]
 */

import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

export type Row = {
  slug: string;
  title: string;
  kind: "concept" | "algorithm" | "derivation" | "project-skill";
  line: string;
  tags: string[];
  deps: string[];
  estimateMin: number;
  checkType: "quiz" | "feynman" | "code-problem" | "derivation";
  prompt: string;
  material: string;
  /** 主 notebook 之外的补充素材（外部文章 / 设计文档的 url） */
  extraMaterials?: { type: string; ref: string }[];
};

/** 仓库既有原子（deps 可指向它们） */
const EXISTING = new Set([
  "dp-fundamentals", "hash-table", "linked-list", "queue-bfs", "sort-partition",
  "tree-recursion", "two-pointers", "softmax-derivation",
  "lc0015", "lc0042", "lc0053", "lc0070", "lc0102", "lc0104", "lc0141", "lc0146", "lc0206", "lc0215",
]);

/** 外部补充素材的 url：仓库与分支写死，ROWS 里只写文件名 */
const FA = (file: string) => ({ type: "url", ref: `https://github.com/humanlayer/12-factor-agents/blob/main/content/${file}.md` });
const DSH = (file: string) => ({ type: "url", ref: `https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/${file}.md` });

export const ROWS: Row[] = [
  // ========================= ml 线（D2L 主路径 00-06，28 篇） =========================
  {
    slug: "ml-00-01-linear-algebra", title: "线性代数基础（张量运算与矩阵乘法）",
    kind: "concept", line: "ml", tags: ["math"], deps: [], estimateMin: 90,
    checkType: "feynman",
    prompt: "不看笔记讲清：矩阵乘法的「组合/投影」两种读法、按轴 reduce 与广播的形状语义、L2 范数为什么能度量距离；说明为什么深度学习的一切计算都能落到矩阵乘法上。",
    material: "../Interview_prep/study/ml/00_math_basics/01_linear_algebra.ipynb",
  },
  {
    slug: "ml-00-02-calculus", title: "微积分与链式法则（梯度基础）",
    kind: "derivation", line: "ml", tags: ["math"], deps: [], estimateMin: 90,
    checkType: "derivation",
    prompt: "从 f(g(x)) 的导数推出链式法则的向量/矩阵形式（Jacobian），并解释 autograd 为什么只需要「前向记录计算图 + 反向应用链式法则」就能得到任意复合函数的梯度。",
    material: "../Interview_prep/study/ml/00_math_basics/02_calculus.ipynb",
  },
  {
    slug: "ml-00-03-probability", title: "概率基础（分布/期望/极大似然）",
    kind: "concept", line: "ml", tags: ["math"], deps: [], estimateMin: 90,
    checkType: "feynman",
    prompt: "以伯努利为例推出极大似然估计的步骤，说明「最小化负对数似然」与「最大化似然」的等价性，以及它与交叉熵损失的联系。",
    material: "../Interview_prep/study/ml/00_math_basics/03_probability.ipynb",
  },
  {
    slug: "ml-01-01-tensor-ops", title: "PyTorch 张量操作",
    kind: "concept", line: "ml", tags: ["pytorch"], deps: ["ml-00-01-linear-algebra"], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清 shape/view/reshape 的语义与坑（view 的连续性要求）、broadcasting 规则、按轴操作（dim 参数）；现场手写 2-3 个易错示例。",
    material: "../Interview_prep/study/ml/01_pytorch_basics/01_tensor_ops.ipynb",
  },
  {
    slug: "ml-01-02-autograd", title: "autograd 计算图",
    kind: "concept", line: "ml", tags: ["pytorch"], deps: ["ml-01-01-tensor-ops", "ml-00-02-calculus"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清前向构建计算图、反向沿图求导的机制：叶子节点/requires_grad/detach 各自的作用、为什么 backward() 之后图会被释放；标量对非标量张量的梯度怎么求。",
    material: "../Interview_prep/study/ml/01_pytorch_basics/02_autograd.ipynb",
  },
  {
    slug: "ml-01-03-data-loading", title: "Dataset/DataLoader 与数据管道",
    kind: "concept", line: "ml", tags: ["pytorch"], deps: ["ml-01-01-tensor-ops"], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清 Dataset 的 __getitem__/__len__ 协议与 DataLoader 的 batch/shuffle/num_workers 语义、collate_fn 在做什么、为什么 GPU 训练要 pin_memory + non_blocking。",
    material: "../Interview_prep/study/ml/01_pytorch_basics/03_data_loading.ipynb",
  },
  {
    slug: "ml-02-01-linear-regression", title: "线性回归（解析解/SGD/极大似然）",
    kind: "derivation", line: "ml", tags: ["fundamentals"], deps: ["ml-01-02-autograd"], estimateMin: 120,
    checkType: "derivation",
    prompt: "推出线性回归的解析解 w*=(XᵀX)⁻¹Xᵀy（含 XᵀX 可逆条件的讨论），并从高斯噪声假设经极大似然推出 MSE 损失；说明解析解与 SGD 各自的适用场景。",
    material: "../Interview_prep/study/ml/02_ml_basics/01_linear_regression.ipynb",
  },
  {
    slug: "ml-02-02-logistic-softmax", title: "softmax 回归与交叉熵",
    kind: "concept", line: "ml", tags: ["fundamentals"], deps: ["ml-02-01-linear-regression"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清从 sigmoid 二分类到 softmax 多分类的推广、为什么用交叉熵而不是 MSE（数值稳定性与梯度形式两个角度）、训练时 label 怎么组织；口述 one-hot 下损失对 logit 的梯度形状（此处只需给出结论与直觉，不要求逐步推导）。",
    material: "../Interview_prep/study/ml/02_ml_basics/02_logistic_softmax.ipynb",
  },
  {
    slug: "ml-02-03-optimizers", title: "优化器（SGD/动量/Adam 家族）",
    kind: "concept", line: "ml", tags: ["fundamentals", "optimization"], deps: ["ml-02-01-linear-regression"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 SGD+动量的一阶/二阶矩直觉、Adam 的四个步骤（矩估计/偏差修正/步长更新）、AdamW 把权重衰减从梯度里拿出来的原因；什么时候 SGD 泛化更好、为什么。",
    material: "../Interview_prep/study/ml/02_ml_basics/03_optimizers.ipynb",
  },
  {
    slug: "ml-02-04-regularization", title: "正则化（权重衰减/Dropout）",
    kind: "concept", line: "ml", tags: ["fundamentals"], deps: ["ml-02-01-linear-regression"], estimateMin: 90,
    checkType: "feynman",
    prompt: "从贝叶斯先验角度讲 L2 正则的概率直觉、Dropout 训练/推理行为差异（scale 补偿）、为什么 Dropout 与 BN 一起用要小心。",
    material: "../Interview_prep/study/ml/02_ml_basics/04_regularization.ipynb",
  },
  {
    slug: "ml-02-05-model-selection", title: "模型选择（欠/过拟合与验证）",
    kind: "concept", line: "ml", tags: ["fundamentals"], deps: ["ml-02-03-optimizers", "ml-02-04-regularization"], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清欠拟合/过拟合的诊断信号（训练/验证误差形态）、K 折交叉验证的适用条件、早停与正则强度的选择逻辑；数据增强为什么算正则化。",
    material: "../Interview_prep/study/ml/02_ml_basics/05_model_selection.ipynb",
  },
  {
    slug: "ml-03-01-mlp", title: "多层感知机（隐藏层与普适逼近）",
    kind: "concept", line: "ml", tags: ["dl"], deps: ["ml-02-02-logistic-softmax"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清为什么需要隐藏层与非线性激活（线性堆叠仍是线性）、MLP 参数量的计算、宽度 vs 深度的表达力差异；普适逼近定理说了什么、没说什么。",
    material: "../Interview_prep/study/ml/03_nn_basics/01_mlp.ipynb",
  },
  {
    slug: "ml-03-02-backprop", title: "反向传播（计算图上的链式法则）",
    kind: "derivation", line: "ml", tags: ["dl", "math"], deps: ["ml-03-01-mlp", "ml-01-02-autograd"], estimateMin: 120,
    checkType: "derivation",
    prompt: "对一个两层 MLP 逐层写出前向与反向的矩阵维度流（说明 dL/dW₁ 的形状怎么来的），推出 batch 维度下梯度是各样本梯度的平均；解释梯度流经激活函数时的衰减/爆炸条件。",
    material: "../Interview_prep/study/ml/03_nn_basics/02_backprop.ipynb",
  },
  {
    slug: "ml-03-03-activation-norm", title: "激活函数与归一化",
    kind: "concept", line: "ml", tags: ["dl"], deps: ["ml-03-01-mlp"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 sigmoid/tanh/ReLU/GELU 的饱和区与梯度行为、BN 的训练/推理统计量差异（running stats 为什么必须有）、LN 为什么适合 Transformer（与 batch 无关）；BN 放激活前还是后的常见选择。",
    material: "../Interview_prep/study/ml/03_nn_basics/03_activation_norm.ipynb",
  },
  {
    slug: "ml-03-04-training-flow", title: "训练管线全流程",
    kind: "concept", line: "ml", tags: ["dl", "engineering"], deps: ["ml-03-02-backprop", "ml-03-03-activation-norm", "ml-02-03-optimizers"], estimateMin: 120,
    checkType: "feynman",
    prompt: "合卷默写完整训练循环——从零实现版（数据批次/前向/损失/反向/参数更新/梯度清零）与 nn.Module+optim 简洁版对照，讲清每个步骤漏掉会发生什么（如忘 zero_grad 的后果）。",
    material: "../Interview_prep/study/ml/03_nn_basics/04_training_flow.ipynb",
  },
  {
    slug: "ml-03-05-cnn-basics", title: "卷积神经网络基础",
    kind: "concept", line: "ml", tags: ["cnn"], deps: ["ml-03-03-activation-norm"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清卷积的局部连接与权值共享为什么适合图像、输出尺寸公式 (H+2p-k)/s+1 的推导、channel 的语义、1×1 卷积的用途；pooling 与 stride 下采样的取舍。",
    material: "../Interview_prep/study/ml/03_nn_basics/05_cnn_basics.ipynb",
  },
  {
    slug: "ml-03-06-rnn-basics", title: "循环神经网络基础",
    kind: "concept", line: "ml", tags: ["sequence"], deps: ["ml-03-01-mlp"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 RNN 按时间步展开与隐藏状态传递、BPTT 为什么梯度会消失/爆炸（Jacobian 连乘）、LSTM 门控如何缓解；为什么 RNN 难以并行——这如何引出 attention。",
    material: "../Interview_prep/study/ml/03_nn_basics/06_rnn_basics.ipynb",
  },
  {
    slug: "ml-04-01-scaled-dot-product", title: "缩放点积注意力",
    kind: "derivation", line: "ml", tags: ["attention"], deps: ["ml-03-06-rnn-basics"], estimateMin: 90,
    checkType: "derivation",
    prompt: "推导注意力 score=QKᵀ/√d 中 √d 的方差论证（q,k 分量 iid 均值 0 方差 1 时 score 方差为 d），并说明大 logit 如何令 softmax 梯度饱和、缩放如何缓解；从 seq2seq 的对齐需求讲注意力的动机。",
    material: "../Interview_prep/study/ml/04_attention/01_scaled_dot_product.ipynb",
  },
  {
    slug: "ml-04-02-multi-head-attention", title: "多头注意力",
    kind: "concept", line: "ml", tags: ["attention"], deps: ["ml-04-01-scaled-dot-product"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清多头为什么有效（不同子空间的不同对齐模式）、Q/K/V 的角色与维度预算（d_model = h × d_head）、拼接后投影的作用；causal mask 在 Decoder 中的作用位置。",
    material: "../Interview_prep/study/ml/04_attention/02_multi_head_attention.ipynb",
  },
  {
    slug: "ml-04-03-flash-attention", title: "FlashAttention（IO 感知的注意力）",
    kind: "concept", line: "ml", tags: ["attention", "systems"], deps: ["ml-04-02-multi-head-attention"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清注意力的显存瓶颈（N² 中间矩阵）、FlashAttention 的 tiling + online softmax 思想为什么能减少 HBM 读写而不改数学结果、compute-bound vs memory-bound 的判别。",
    material: "../Interview_prep/study/ml/04_attention/03_flash_attention.ipynb",
  },
  {
    slug: "ml-05-01-transformer-block", title: "Transformer 块（注意力+FFN+残差）",
    kind: "concept", line: "ml", tags: ["transformer"], deps: ["ml-04-02-multi-head-attention", "ml-03-03-activation-norm"], estimateMin: 120,
    checkType: "feynman",
    prompt: "合卷画出 Transformer block 全图并标注每个张量 shape（含 batch 维）：MHA → 残差 → LN → FFN → 残差 → LN；讲清 residual stream 视角与 Pre-LN/Post-LN 的训练稳定性差异。",
    material: "../Interview_prep/study/ml/05_transformer/01_transformer_block.ipynb",
  },
  {
    slug: "ml-05-02-positional-encoding", title: "位置编码（正弦/RoPE）",
    kind: "derivation", line: "ml", tags: ["transformer"], deps: ["ml-04-01-scaled-dot-product"], estimateMin: 90,
    checkType: "derivation",
    prompt: "推导正弦位置编码的相对性质（PE(t+k) 可表为 PE(t) 的旋转），讲清 RoPE 的旋转矩阵形式为什么使内积只依赖相对位置、长度外推问题与 NTK 缩放/线性插值的应对。",
    material: "../Interview_prep/study/ml/05_transformer/02_positional_encoding.ipynb",
  },
  {
    slug: "ml-05-03-kv-cache-gqa", title: "KV Cache 与 GQA/MQA",
    kind: "concept", line: "ml", tags: ["transformer", "inference"], deps: ["ml-05-01-transformer-block"], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清自回归解码为什么 K/V 能缓存而 Q 不能、KV cache 的显存增长公式与 MHA/MQA/GQA 的头数折减、为什么 GQA 是质量与显存的甜点位。",
    material: "../Interview_prep/study/ml/05_transformer/03_kv_cache_gqa.ipynb",
  },
  {
    slug: "ml-05-04-norm-ffn-params", title: "Norm 位置/FFN 设计/参数分布",
    kind: "concept", line: "ml", tags: ["transformer"], deps: ["ml-05-01-transformer-block"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 Pre-LN vs Post-LN 的梯度路径差异、FFN 的 4x 扩展比与 SwiGLU 门控形式（参数量怎么换算）、一个 7B 级模型的参数都分布在哪些矩阵（≈12·d² 近似的来历）。",
    material: "../Interview_prep/study/ml/05_transformer/04_norm_ffn_params.ipynb",
  },
  {
    slug: "ml-06-01-sft-lora", title: "SFT 与 LoRA",
    kind: "concept", line: "ml", tags: ["posttraining"], deps: ["ml-05-01-transformer-block"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 SFT 的数据形态（instruction/response）与损失掩码（只对 response 计损的原因）、LoRA 的低秩分解 ΔW=BA 数学形式与推理时的权重合并、为什么 LoRA 几乎不掉点还能省显存。",
    material: "../Interview_prep/study/ml/06_posttraining/01_sft_lora.ipynb",
  },
  {
    slug: "ml-06-02-ppo", title: "PPO（RLHF 的策略梯度）",
    kind: "derivation", line: "ml", tags: ["posttraining", "rl"], deps: ["ml-03-04-training-flow", "ml-05-01-transformer-block"], estimateMin: 120,
    checkType: "derivation",
    prompt: "从策略梯度定理推出 PPO 的 clipped surrogate objective（含重要性采样比与 KL 惩罚的来历），讲清 RLHF 里 policy/value/reward/reference 四个模型各自的作用。",
    material: "../Interview_prep/study/ml/06_posttraining/02_ppo.ipynb",
  },
  {
    slug: "ml-06-03-dpo", title: "DPO（直接偏好优化）",
    kind: "concept", line: "ml", tags: ["posttraining"], deps: ["ml-06-02-ppo"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 DPO 的推导链（Bradley-Terry 偏好模型 → 最优策略闭式解 → 消掉 reward 的损失函数），与 PPO-RLHF 的工程复杂度对比；DPO 为什么怕 offline 分布偏移。",
    material: "../Interview_prep/study/ml/06_posttraining/03_dpo.ipynb",
  },
  {
    slug: "ml-06-04-grpo", title: "GRPO（组相对策略优化）",
    kind: "concept", line: "ml", tags: ["posttraining"], deps: ["ml-06-02-ppo"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 GRPO 去掉 value model、用同 prompt 组内 reward 标准化当 advantage 的做法，与 PPO 的显存/样本效率对比；为什么它适合可验证奖励（verifiable reward）任务。",
    material: "../Interview_prep/study/ml/06_posttraining/04_grpo.ipynb",
  },

  // ========================= agent 线（9 章；00-02 学过将导入 done） =========================
  {
    slug: "agent-00-protocols", title: "LLM API 协议与对话循环",
    kind: "concept", line: "agent", tags: [], deps: [], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清 chat completions 的消息结构（system/user/assistant/tool 的组织方式）、流式增量的拼接、多轮对话为什么要全量重发历史；token 用量与上下文窗口的核算。",
    material: "../Interview_prep/study/agent/00_protocols.ipynb",
    extraMaterials: [FA("factor-01-natural-language-to-tool-calls"), FA("factor-04-tools-are-structured-outputs")],
  },
  {
    slug: "agent-01-function-calling", title: "函数调用（tool_calls 协议）",
    kind: "concept", line: "agent", tags: [], deps: ["agent-00-protocols"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清一次工具调用的完整往返（模型返回 tool_calls → 本地执行 → tool 角色按 tool_call_id 回填 → 模型续写）、content 与 tool_calls 的互斥关系、并行多工具调用的配对回填。",
    material: "../Interview_prep/study/agent/01_function_calling.ipynb",
  },
  {
    slug: "agent-02-react", title: "ReAct 循环（推理+行动交织）",
    kind: "concept", line: "agent", tags: [], deps: ["agent-01-function-calling"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 ReAct 的 Thought/Action/Observation 循环为什么优于纯 CoT（行动可验证、观察外置记忆）、循环的终止条件设计、与 while-loop agent 骨架的等价性。",
    material: "../Interview_prep/study/agent/02_react.ipynb",
    extraMaterials: [FA("factor-08-own-your-control-flow"), FA("factor-10-small-focused-agents")],
  },
  {
    slug: "agent-03-mcp", title: "MCP（模型上下文协议）",
    kind: "concept", line: "agent", tags: [], deps: ["agent-01-function-calling"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清 MCP 的 client/server 架构与 tools/resources/prompts 三类原语、stdio vs HTTP 传输的取舍、与直接 function calling 的差异（生态复用与动态发现）；一次 tool 调用在 MCP 里的完整流程。",
    material: "../Interview_prep/study/agent/03_mcp.ipynb",
  },
  {
    slug: "agent-04-memory", title: "Agent 记忆系统",
    kind: "concept", line: "agent", tags: [], deps: ["agent-02-react"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清工作记忆（上下文窗口）与长期记忆（外部存储）的分层、写入/检索策略（摘要压缩/向量化/时间衰减）、为什么记忆系统本质是把状态外置出上下文窗口。",
    material: "../Interview_prep/study/agent/04_memory.ipynb",
  },
  {
    slug: "agent-05-planning", title: "Agent 规划与任务分解",
    kind: "concept", line: "agent", tags: [], deps: ["agent-02-react"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 plan-then-execute 与反应式执行的取舍、子任务的状态机管理、失败重试与降级路径的设计；什么时候规划的开销不划算。",
    material: "../Interview_prep/study/agent/05_planning.ipynb",
    extraMaterials: [FA("factor-03-own-your-context-window"), FA("appendix-13-pre-fetch"), DSH("000-philosophy"), DSH("001-domain")],
  },
  {
    slug: "agent-06-rag", title: "RAG（检索增强生成）",
    kind: "concept", line: "agent", tags: [], deps: ["agent-01-function-calling"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 chunk 策略/embedding/向量检索/rerank 的流水线、为什么 RAG 比微调更适合知识密集任务、混合检索与三类失效模式（检索空/噪声/过载）的应对。",
    material: "../Interview_prep/study/agent/06_rag.ipynb",
  },
  {
    slug: "agent-07-capstone", title: "Agent 综合项目",
    kind: "project-skill", line: "agent", tags: [], deps: ["agent-03-mcp", "agent-04-memory", "agent-05-planning"], estimateMin: 120,
    checkType: "feynman",
    prompt: "复盘项目：讲清架构选型（哪些模块用了 MCP/记忆/规划）、一次端到端请求经过的所有组件、最难的三个工程决策与当时的备选方案。",
    material: "../Interview_prep/study/agent/07_capstone.ipynb",
    extraMaterials: [DSH("000-philosophy"), DSH("001-domain")],
  },
  {
    slug: "agent-08-evaluation", title: "Agent 评测",
    kind: "concept", line: "agent", tags: [], deps: ["agent-02-react"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清 agent 评测与单轮 LLM 评测的差异（轨迹 vs 终态）、常用维度（任务完成率/工具调用正确性/成本延迟）、LLM-as-judge 在 agent 场景的坑。",
    material: "../Interview_prep/study/agent/08_evaluation.ipynb",
    extraMaterials: [FA("factor-02-own-your-prompts"), DSH("001-domain")],
  },

  // ========================= eval 线（8 章，重开——全部新学） =========================
  {
    slug: "eval-00-overview", title: "Agent 评测总览",
    kind: "concept", line: "eval", tags: [], deps: [], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清评测的判分范式轴（精确匹配/程序判分/模型判分/人工）各自的适用与失效域、benchmark 的构成要件（任务集+判分器+报告协议）、为什么「平均分」会撒谎。",
    material: "../Interview_prep/study/eval/00_overview.ipynb",
  },
  {
    slug: "eval-01-reporting-metrics", title: "报告与指标体系",
    kind: "concept", line: "eval", tags: [], deps: ["eval-00-overview"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清混淆矩阵衍生的 precision/recall/F1 的取舍场景、micro vs macro 聚合对类别不平衡的敏感度、为什么置信区间（Wilson）必报、多指标并列的报告组织。",
    material: "../Interview_prep/study/eval/01_reporting_metrics.ipynb",
  },
  {
    slug: "eval-02-exact-match", title: "精确匹配与归一化",
    kind: "concept", line: "eval", tags: [], deps: ["eval-00-overview"], estimateMin: 60,
    checkType: "feynman",
    prompt: "讲清 exact match 之前要做哪些归一化（空白/大小写/Unicode/顺序）、EM 与包含匹配的严格度阶梯、什么任务上 EM 是金标准、什么时候它系统性失真。",
    material: "../Interview_prep/study/eval/02_exact_match.ipynb",
  },
  {
    slug: "eval-03-final-state", title: "终态判定",
    kind: "concept", line: "eval", tags: [], deps: ["eval-01-reporting-metrics"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清终态判定对环境快照的依赖（文件系统/数据库/进程状态）、非确定输出的容忍窗口、超时与部分完成的计分策略。",
    material: "../Interview_prep/study/eval/03_final_state.ipynb",
  },
  {
    slug: "eval-04-verifier-coding", title: "程序判分（代码验证器）",
    kind: "concept", line: "eval", tags: [], deps: ["eval-00-overview"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清代码任务的判分谱系（单测通过/属性检查/对拍参考实现）、测试套件泄漏进训练集的污染问题、pass@k 的含义与无偏估计。",
    material: "../Interview_prep/study/eval/04_verifier_coding.ipynb",
  },
  {
    slug: "eval-05-subjective-judge", title: "模型判分（LLM-as-judge）",
    kind: "concept", line: "eval", tags: [], deps: ["eval-00-overview"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清 judge 的 prompt 结构（rubric/评分尺度/证据引用）、位置偏差/长度偏差/自我偏好三类系统偏差及消解手段（换序/盲测/多 judge）、与人工标注的一致性校准（Cohen's κ）。",
    material: "../Interview_prep/study/eval/05_subjective_judge.ipynb",
    extraMaterials: [FA("factor-02-own-your-prompts")],
  },
  {
    slug: "eval-06-interactive-science", title: "交互式评测与科学工作流",
    kind: "concept", line: "eval", tags: [], deps: ["eval-02-exact-match"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清静态数据集评测与交互式轨迹评测的差异、假设-实验-结论循环怎么落地成评测协议、消融与对照设计（随机种子/顺序效应）。",
    material: "../Interview_prep/study/eval/06_interactive_science.ipynb",
  },
  {
    slug: "eval-07-continuous-index", title: "连续基准与综合指数",
    kind: "concept", line: "eval", tags: [], deps: ["eval-05-subjective-judge", "eval-06-interactive-science"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清连续基准的防过拟合手段（滚动数据/私有 held-out）与综合指数的加权陷阱、指数跨版本的可比性问题、排行榜偏差如何扭曲研究目标。",
    material: "../Interview_prep/study/eval/07_continuous_index.ipynb",
  },

  // ========================= llm-arch 线（机制篇 00-07——一读，导入 done 后靠 review 驱动重学） =========================
  {
    slug: "arch-00-map", title: "现代 LLM 架构总览地图",
    kind: "concept", line: "arch", tags: [], deps: [], estimateMin: 60,
    checkType: "feynman",
    prompt: "画出现代 decoder-only 架构的分层地图（embedding → blocks → head），标注 MLA/MoE/线性注意力/gated attention/稀疏注意力/RoPE 各自替换的位置；用一句话说清每个改动的动机（显存/算力/长序列）。",
    material: "../Interview_prep/study/llm-arch/00_map.ipynb",
  },
  {
    slug: "arch-01-mla", title: "MLA（多头潜在注意力）",
    kind: "concept", line: "arch", tags: ["attention"], deps: ["ml-04-02-multi-head-attention"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清 MLA 的低秩压缩 KV 路径（c_KV 潜向量 + 解耦 RoPE 的原因）、与 MHA/GQA/MQA 的 KV 显存对比量化、为什么 DeepSeek 系列选它。",
    material: "../Interview_prep/study/llm-arch/01_mla.ipynb",
  },
  {
    slug: "arch-02-moe", title: "MoE（混合专家）",
    kind: "concept", line: "arch", tags: [], deps: ["ml-05-01-transformer-block"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清稀疏 MoE 的 router/top-k 选择与负载均衡损失、专家数 vs 激活参数数的换算、共享专家与细粒度专家的设计考量、推理成本为什么按激活参数算。",
    material: "../Interview_prep/study/llm-arch/02_moe.ipynb",
  },
  {
    slug: "arch-03-linear-gdn", title: "线性注意力与门控 DeltaNet",
    kind: "concept", line: "arch", tags: ["attention"], deps: ["ml-04-01-scaled-dot-product", "ml-03-06-rnn-basics"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清线性注意力把 softmax(QKᵀ)V 改写为 φ(Q)(φ(K)ᵀV) 的复杂度收益与表达力代价、Gated DeltaNet 的状态空间视角、什么任务上线性注意力还追不上 softmax 注意力。",
    material: "../Interview_prep/study/llm-arch/03_linear_gdn.ipynb",
  },
  {
    slug: "arch-04-gated-attention", title: "门控注意力",
    kind: "concept", line: "arch", tags: ["attention"], deps: ["ml-04-02-multi-head-attention"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清在注意力输出上加门控的动机（残差流污染控制）、gating 的实现形式与参数开销、与残差流解读（residual stream 视角）的关联。",
    material: "../Interview_prep/study/llm-arch/04_gated_attention.ipynb",
  },
  {
    slug: "arch-05-sparse", title: "稀疏注意力",
    kind: "concept", line: "arch", tags: ["attention"], deps: ["ml-04-02-multi-head-attention"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清稀疏注意力的模式分类（局部窗口/全局 token/块状/流式）、NSA 类设计的显存与长序列收益、为什么稀疏化与 FlashAttention 是正交的两件事。",
    material: "../Interview_prep/study/llm-arch/05_sparse.ipynb",
  },
  {
    slug: "arch-06-position", title: "位置编码演进",
    kind: "concept", line: "arch", tags: [], deps: ["ml-05-02-positional-encoding"], estimateMin: 90,
    checkType: "feynman",
    prompt: "梳理绝对正弦 → 可学习 → RoPE → 上下文扩展（YaRN/NTK 缩放/长程继续训练）的演进逻辑，每一步解决上一代的什么问题；NoPE 论点的现状。",
    material: "../Interview_prep/study/llm-arch/06_position.ipynb",
  },
  {
    slug: "arch-07-recipe", title: "训练配方（recipe）",
    kind: "concept", line: "arch", tags: [], deps: ["ml-05-01-transformer-block"], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清现代训练配方的组成（数据配比与课程、LR 调度与 warmup、批量调度、初始化）、超参与模型规模的 scaling 关系、为什么说配方是架构的另一半。",
    material: "../Interview_prep/study/llm-arch/07_recipe.ipynb",
  },

  // ========================= quant 线（6 章收官——导入 done，review 维持） =========================
  {
    slug: "quant-01-market-data", title: "市场数据（价格/复权/收益）",
    kind: "concept", line: "quant", tags: [], deps: [], estimateMin: 90,
    checkType: "feynman",
    prompt: "讲清不复权/后复权价格在除息日的差异（结合具体数值例子，如除息日不复权跌 -5.74% 而后复权涨 +0.98%）、对数收益 vs 简单收益、波动率的年化口径。",
    material: "../Interview_prep/study/quant/01_market_data/01_price_and_returns.ipynb",
  },
  {
    slug: "quant-02-factors", title: "因子模型（CAPM/FF3/IC）",
    kind: "concept", line: "quant", tags: [], deps: ["quant-01-market-data"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清 CAPM/FF3 的回归形式与因子暴露的含义、IC/RankIC 的计算口径、分层回测与市值中性化各自回答什么问题。",
    material: "../Interview_prep/study/quant/02_factors/02_factor_models.ipynb",
  },
  {
    slug: "quant-03-backtest", title: "事件驱动回测引擎",
    kind: "concept", line: "quant", tags: [], deps: ["quant-02-factors"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清事件驱动与向量化回测的差异（以及两者在无摩擦条件下对齐到机器精度如 2e-16 的自检口径）、摩擦阶梯的拆解（成本/滑点/执行时点各蒸发多少）、前视偏差的两档实例与防法。",
    material: "../Interview_prep/study/quant/03_backtest/03_event_backtest.ipynb",
  },
  {
    slug: "quant-04-methodology", title: "方法论（多重检验与过拟合）",
    kind: "concept", line: "quant", tags: [], deps: ["quant-03-backtest"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清 Bonferroni/BH-FDR 与置换检验的族错误率控制、数据挖掘偏差的随机因子对照实验设计、purged CV + 禁运期为什么是时序任务必须、PSR/DSR 的直觉。",
    material: "../Interview_prep/study/quant/04_methodology/04_overfitting.ipynb",
  },
  {
    slug: "quant-05-portfolio", title: "组合优化",
    kind: "concept", line: "quant", tags: [], deps: ["quant-02-factors"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清估计期双频口径（月频 μ/日频 Σ 的 Epps 折中）、「优化器=噪声放大器」的自助实验逻辑、long-only/单票上限的约束阶梯、ERC 与 Black-Litterman 各自的角色。",
    material: "../Interview_prep/study/quant/05_portfolio/05_portfolio_opt.ipynb",
  },
  {
    slug: "quant-06-ml-quant", title: "ML 量化（GBDT 排序）",
    kind: "concept", line: "quant", tags: [], deps: ["quant-02-factors", "quant-03-backtest"], estimateMin: 120,
    checkType: "feynman",
    prompt: "讲清截面 z-score 标签的特征矩阵构造、随机 5 折 vs walk-forward+禁运的泄漏定量（IC 虚增约 1.5 倍）、置换标签零假设对照的作用、Newey-West 修正的用途。",
    material: "../Interview_prep/study/quant/06_ml_quant/06_ml_ranking.ipynb",
  },
];

export function renderAtomYaml(r: Row): string {
  const doc = {
    id: `ka/${r.slug}`,
    title: r.title,
    kind: r.kind,
    ...(r.deps.length > 0 ? { deps: r.deps.map((d) => `ka/${d}`) } : {}),
    estimate_min: r.estimateMin,
    tags: [r.line, ...r.tags],
    materials: [{ type: "notebook", ref: r.material }, ...(r.extraMaterials ?? [])],
    check: { type: r.checkType, prompt: r.prompt },
  };
  return stringify(doc, { lineWidth: 100 });
}

async function main(): Promise<void> {
  const atomsDir = process.argv[2] ?? "atoms";
  // 自检 1：表内 slug 唯一
  const seen = new Set<string>();
  for (const r of ROWS) {
    if (seen.has(r.slug)) throw new Error(`重复 slug: ${r.slug}`);
    seen.add(r.slug);
  }
  // 自检 2：deps 必须指向表内或既有原子
  for (const r of ROWS) {
    for (const d of r.deps) {
      if (!seen.has(d) && !EXISTING.has(d)) throw new Error(`${r.slug} 的 dep 悬空: ${d}`);
      if (d === r.slug) throw new Error(`${r.slug} 自依赖`);
    }
  }
  let n = 0;
  for (const r of ROWS) {
    await writeFile(join(atomsDir, `${r.slug}.yaml`), renderAtomYaml(r), "utf8");
    n += 1;
  }
  console.log(`written ${n} atoms → ${atomsDir}`);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
