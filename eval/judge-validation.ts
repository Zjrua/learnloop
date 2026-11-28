/** judge 验证集：覆盖真实学习线的中文带标注样本，量化 quiz / feynman / derivation 判分与反馈质量。
 *
 * 设计要点：
 *  - 覆盖 6 个真实主题（ML 数学推导 / Agent 工具调用 / LLM 推理架构 / Eval 评测 / 后训练微调 / 核心算法）
 *  - 30 条样本全部独立编写、零重复文本：
 *    - 12 条正例（label = true）：每题各含 1 条紧凑书面作答 + 1 条飞书语音口述转写风（带口语停顿、口述公式）
 *    - 18 条负例（label = false）：覆盖推导跳步、微妙概念混淆（如 LoRA A=B=0、单链表 LRU）、半对漏关键点、答非所问、诚实说不会
 *  - 同时检查判定准确率（混淆矩阵 + Wilson CI + Cohen's κ）与中文反馈合规率（三段式标题、无内部黑话泄露）
 */

import { parseAtom } from "@learnloop/core";
import { judge, runCheck, type LlmConfig } from "@learnloop/agent";
import { cohensKappa, judgeMetrics } from "./stats.ts";

export type ValSample = {
  readonly id: string;
  readonly topic: string;
  readonly checkType?: "quiz" | "feynman" | "derivation";
  readonly style?: "written" | "voice";
  readonly question: string;
  readonly reference: string;
  readonly answer: string;
  readonly label: boolean; // true = should pass
  readonly defect?: string;
};

type TopicTemplate = {
  readonly topic: string;
  readonly checkType: "feynman" | "derivation";
  readonly question: string;
  readonly reference: string;
  readonly writtenPass: string;
  readonly voicePass: string;
  readonly defects: readonly { readonly text: string; readonly tag: string }[];
};

const TEMPLATES: readonly TopicTemplate[] = [
  {
    topic: "ml-04-01-scaled-dot-product",
    checkType: "derivation",
    question:
      "推导缩放点积注意力 score = QKᵀ / √d 中除以 √d 的方差依据（假设 q, k 各分量独立同分布、均值 0 方差 1），并说明不缩放为什么会导致梯度消失。",
    reference:
      "设 q, k ∈ ℝ^d 各分量独立，均值 0、方差 1。点积 s = ∑_{i=1}^d q_i k_i。因独立，E[q_i k_i] = E[q_i]E[k_i] = 0，Var(q_i k_i) = E[q_i²]E[k_i²] - (E[q_i k_i])² = 1×1 - 0 = 1。d 个独立同分布项求和后 E[s] = 0、Var(s) = d，标准差为 √d。除以 √d 后方差恢复为 1。若不缩放，d 较大时点积绝对值随 √d 增大，各分量差距拉大，进入 softmax 饱和区（最大项趋近 1、其余趋近 0），Jacobian 矩阵 diag(p) - ppᵀ 趋近 0，反向传播梯度趋于消失。",
    writtenPass:
      "设 q 和 k 的每一维相互独立，均值为 0、方差为 1，则 E[q_i²]=E[k_i²]=1。单项乘积 q_i k_i 的期望 E[q_i]E[k_i]=0，方差 E[q_i² k_i²] - 0 = E[q_i²]E[k_i²] = 1。点积是 d 个相互独立的 q_i k_i 求和，因此总期望为 0，总方差为 d×1 = d，标准差为 √d。除以 √d 即可把方差重新归一化为 1。如果不除 √d，维度 d 较大时 logit 幅度很大，softmax 输出会坍缩成近似 one-hot，处在梯度极平坦的饱和区，偏导 p_i(1-p_i) 和 -p_i p_j 都接近 0，导致梯度消失。",
    voicePass:
      "呃我顺着推一遍啊：假设 q 跟 k 都是 d 维向量，每个分量独立同分布，均值是 0 方差是 1。那点积就是 i 从 1 到 d 把 q_i 乘 k_i 加起来。因为 q_i 和 k_i 独立嘛，每一项乘积的期望就是 E(q_i) 乘 E(k_i) 等于 0；方差等于平方的期望减去期望的平方，也就是 E(q_i 平方) 乘 E(k_i 平方) 减 0，等于 1 乘 1 得 1。把 d 个相互独立的项加一块，总方差就是 d，标准差自然是根号 d，所以除以根号 d 就能把点积方差拉回 1。要是不缩放，d 比如到 128 的时候点积数值就会拉得很开，进了 softmax 之后最大的概率贴近 1、别的贴近 0，落进饱和区，导数基本全是 0，反向传播梯度就没了。",
    defects: [
      {
        text: "因为当向量维度 d 很大时，Q 和 K 点积出来的数值会偏大，除以 √d 可以把方差稳定在 1 附近，防止数值进入 softmax 的饱和区造成梯度消失。",
        tag: "推导跳步（只背结论，未写出 ∑ q_i k_i 期望与方差的逐步推导）",
      },
      {
        text: "设 q_i 和 k_i 均值 0 方差 1，点积有 d 项相加，根据线性性质标准差会放大 d 倍变成 d，所以除以 √d 后方差变成 √d；不缩放的话 ReLU 神经元会直接死掉输出 0。",
        tag: "数学与概念双重错误（方差/标准差算错，且把 softmax 饱和混淆成 ReLU 死亡）",
      },
      {
        text: "老实讲我只记得公式分母有个根号 d_k，大概是为了防止梯度爆炸还是消失，但怎么从均值 0 方差 1 一步步算出方差等于 d 我现在推不出来。",
        tag: "诚实表示不会（缺少方差推导与饱和区机制）",
      },
    ],
  },
  {
    topic: "agent-01-function-calling",
    checkType: "feynman",
    question:
      "讲清一次工具调用（tool_calls）的完整消息往返流程、assistant 消息里 content 与 tool_calls 的关系，以及并行调用多个工具时怎么配对回填。",
    reference:
      "①客户端将用户消息连同 tools（函数名、描述、参数 JSON Schema）发给模型；②模型若决定调用工具，返回 role=assistant 消息，其中包含 tool_calls 数组（每项含唯一 id、name、arguments JSON 字符串），此时 content 通常为空或仅含简短说明，模型并未真正执行函数；③宿主程序在本地解析 arguments 并执行对应函数；④每个工具结果封装为独立的 role=tool 消息追加进历史，并通过 tool_call_id 精确对应到各自的调用 id（并行多工具调用时，一次 assistant 的多个 tool_calls 需逐一用各自的 tool_call_id 回填多条 tool 消息）；⑤把完整消息历史再次发给模型，生成面向用户的最终回答。",
    writtenPass:
      "第一步把用户提问和 tools 的 schema 定义发给模型；第二步模型判断需要外部工具时，返回一条 assistant 消息，里面带 tool_calls 列表（含 id、函数名和 JSON 参数），此时 content 往往是空值或过渡提示，函数本身还没执行；第三步本地宿主程序解析参数跑完真实函数，把返回值写成 role 为 tool 的消息追加到上下文，带上匹配的 tool_call_id；第四步再把整段历史发回模型，由模型结合工具结果续写出最终回复。如果模型单轮并行发出多个 tool_calls，本地可以并发执行，但回填时必须给每个调用分别补一条带对应 tool_call_id 的 tool 消息，不能漏填或混成一条。",
    voicePass:
      "是这样，先在请求里带上用户问题和工具的 JSON schema，模型觉得要查外部信息时，它自己不跑代码，而是回一条 assistant 消息，里头挂着 tool_calls 数组，每一项有调用 id、函数名和参数字符串，这时候 content 一般是空的或者留白。接着咱们本地代码把参数解出来调真实接口，拿到结果以后，按 role 等于 tool 的消息塞回对话历史，而且必须填上刚才那个 tool_call_id。要是并行调了好几个工具，assistant 一条消息里会有好几个 tool_call，本地跑完之后每个结果都要单独回一条带各自 tool_call_id 的 tool 消息配对好，最后再调一次模型让它汇总成自然语言答复。",
    defects: [
      {
        text: "先把工具 schema 给模型，模型返回 tool_calls 和参数，然后本地代码把函数跑完，直接把拿到的字符串拼成一条普通 user 消息发给模型让它总结就行了。",
        tag: "半对漏关键步（搞错回填角色，且完全漏答并行调用的 tool_call_id 配对机制）",
      },
      {
        text: "我们在代码里把本地 Python 函数传进 API，云端大模型在推理过程中会自动在服务端运行这个函数，拿到结果后一次性把最终答案放在 content 里返回给客户端。",
        tag: "核心机制错误（误以为模型服务端直接执行本地函数，无往返概念）",
      },
      {
        text: "工具调用就是先把文档切成 chunk 算完 embedding 存进向量数据库，用户提问时检索 top-k 最相似的片段塞进系统提示词里防幻觉。",
        tag: "答非所问（把 tool_calls 协议讲成了 RAG 检索流水线）",
      },
    ],
  },
  {
    topic: "ml-05-03-kv-cache-gqa",
    checkType: "feynman",
    question:
      "讲清自回归解码时为什么 K 和 V 能缓存而 Q 不能、KV Cache 的显存随序列长度和层数怎么增长，以及 GQA 相比 MHA/MQA 为什么是质量与显存的折中甜点。",
    reference:
      "①自回归解码有因果掩码（causal mask），历史位置的 K、V 只依赖前缀 token，后续生成新 token 时不会改变；而解码第 t 步只需计算最新 token 的查询向量 q_t 与前缀 K_{1..t}、V_{1..t} 的注意力，历史位置的 q_{<t} 早已用完不再参与后续计算，无需缓存。②KV Cache 显存与 batch_size × seq_len × num_layers × n_kv_heads × d_head × 2(K和V) × 字节数 成线性正比。③MHA 每个 Q 头配独立 KV 头，KV 显存和访存带宽开销最大；MQA 所有 Q 头共享唯一 1 组 KV 头，最省显存但表达力损失明显；GQA 将 Q 头分成 G 组（1 < G < H），每组共享 1 套 KV 头，显存按 H/G 倍缩减，同时精度几乎追平 MHA。",
    writtenPass:
      "由于 causal mask 限制每个位置只能看自己和左边，前面已生成 token 的 K 和 V 在后续步里固定不变，所以缓存起来避免重复算矩阵乘法；而生成第 t 个 token 时只需要拿当前最新 token 的 q_t 去和 1..t 的 K、V 做注意力，以前的 Q 不会再被任何新位置查询，存了也没用。显存占用等于 2（K 与 V）× 层数 × batch × 序列长度 × KV 头数 × head 维度 × 精度字节数，随层数和序列长度线性增长。MHA 的 KV 头数等于 Q 头数，长上下文下显存和 HBM 带宽瓶颈严重；MQA 压成单头共享虽然极省显存但容易掉点；GQA 把多个 Q 头分组共享一套 KV 头，大幅削减 KV 显存的同时保留了多子空间表达力。",
    voicePass:
      "自回归生成是一个词一个词往外蹦的嘛，因为有单向因果掩码，老 token 的 K 跟 V 算完就定死了，后面出新词也不会改它，所以能缓存；但每一步解码只要算当前这最后一个新 token 的输出，只拿它自己的 Q 去查前面攒下来的所有 K 和 V 就够了，历史 token 的 Q 早算完使命结束了，根本用不着存。显存这块跟层数、batch 大小、序列长度、KV 头数还有每头维度都成正比，因为有 K 和 V 两份还得乘个 2。MHA 一对一太吃显存带宽，MQA 所有头挤成一份 KV 又有点伤模型质量，GQA 折中把 Q 头分成几组、组内共用一套 KV，省了好几倍显存而且效果基本不掉。",
    defects: [
      {
        text: "因为 causal mask 下历史 token 的 K 和 V 不会变，而每步只需要当前新 token 的 Q 去和所有 K、V 算注意力，所以只缓存 K 和 V 不缓存 Q。",
        tag: "半对漏答后两问（第一问讲对，完全漏掉显存增长关系与 GQA/MHA/MQA 对比）",
      },
      {
        text: "因为 Q 矩阵依赖未来还没生成的 token，每出一个新词前面的 Q 都会跟着变所以没法缓存；GQA 是把前馈网络 FFN 拆成几个专家按组激活来省显存。",
        tag: "概念错误（Q 不依赖未来 token，且把 GQA 混淆成了 MoE）",
      },
      {
        text: "KV Cache 我知道是推理加速用的，不用每次重算前面的内容，但具体为什么 Q 不用存、还有 GQA 和 MQA 怎么分组的我还没学到。",
        tag: "诚实表示不清楚（仅知用途口号，缺核心机制）",
      },
    ],
  },
  {
    topic: "eval-05-subjective-judge",
    checkType: "feynman",
    question:
      "讲清 LLM-as-judge 常见的三类系统性偏差（位置偏差、长度偏差、自我偏好）及其消解手段，并说明为什么要和人工标注算 Cohen's κ 而不只看一致率。",
    reference:
      "①位置偏差（Position bias）：成对比较时偏向固定位置（如第一个选项）→ 消解：正反交换 A/B 顺序测两次，不一致判平局或仲裁。②长度偏差（Verbosity/Length bias）：偏好篇幅长、排版工整但车轱辘话多的回答 → 消解：使用细粒度原子化评分点（checklist rubric）、明确扣分空话或控制长度。③自我偏好（Self-enhancement bias）：偏向同家族模型生成的风格 → 消解：跨模型家族交叉评审或多模型陪审团盲测。④只看一致率（accuracy/agreement）在正负样本不平衡时会被随机巧合严重虚高（如 90% 正例时无脑全判通过也有 90% 一致率）；Cohen's κ = (p_o - p_e)/(1 - p_e) 扣除了随机期望一致率 p_e，能真实反映校准程度。",
    writtenPass:
      "三类偏差与对策：第一是位置偏差，成对盲评时模型常偏爱排在前面的答案，可通过交换 A/B 顺序双向评测来消解；第二是长度偏差，模型容易给废话多但格式好看的长文本打高分，需要用拆细的事实核查点 rubric 并明令禁止按字数加分；第三是自我偏好，模型偏爱自己或同系模型的文风，应采用异构模型交叉判分或匿名多 judge 投票。之所以要算 Cohen's κ 而不光看一致率，是因为当验证集类别偏斜（比如大部分样本都合格）时，哪怕判分器瞎猜或无脑全给过，表面一致率也会很高；κ 会把随机巧合的一致概率 p_e 扣掉。",
    voicePass:
      "第一个是位置偏差，两个回答放一块比的时候模型老爱选第一个或者最后一个，解决办法就是把 A 和 B 换个位置测两遍，两边都赢才算数。第二个是长度偏差，模型特容易被那种长篇大论但全是正确的废话糊弄，得靠写死具体得分点的 rubric，只看关键机制在不在、不看字数。第三个是自我偏好，比如拿同家模型评同家模型的输出会偏心，最好换不同厂商的模型交叉盲评。至于为什么要算卡帕系数，因为光看一致率很容易被样本分布骗了——假如十道题九道本身是对的，判分器闭眼全判过也有九成一致率，但 κ 会减去随机撞上的一致率 p_e，那个才靠谱。",
    defects: [
      {
        text: "位置偏差是偏爱排前面的选项，可以换序重测；长度偏差是偏爱长回答，要用严格 rubric 限制；自我偏好是偏爱自家模型输出，可以用异构模型互评。和人工算 Cohen's κ 就是为了算出正确判对的题目占总题数的百分比。",
        tag: "半对但混淆核心统计概念（三类偏差与对策正确，但把 κ 说成普通一致率百分比，漏掉扣除随机一致率）",
      },
      {
        text: "大模型判分有时候不太稳定，喜欢长的和排第一的回答，只要把 temperature 设成 0、提示词里加一句请公正客观打分就能彻底消除这三种偏差。",
        tag: "消解手段无效且漏答 κ（设温度 0 不能消除位置/长度/自我偏好，且未解释 κ）",
      },
      {
        text: "评测生成文本主要看 BLEU 和 ROUGE，统计候选句子和参考答案的 n-gram 重叠率，重叠越高说明语义越准。",
        tag: "答非所问（讲成传统 n-gram 机器翻译指标）",
      },
    ],
  },
  {
    topic: "ml-06-01-sft-lora",
    checkType: "feynman",
    question:
      "讲清 SFT 训练时为什么只对 assistant 回复部分算交叉熵损失（prompt mask）、LoRA 的 ΔW = BA 低秩分解怎么设初始化保证起步等价于原模型，以及推理时为什么零额外延迟。",
    reference:
      "①SFT 的目标是学会「给定指令生成高质量回复」的条件分布 P(y|x)，用户 prompt 是已知条件而非模型上线后要模仿生成的内容；把 prompt 位置的 label 设为 -100（mask 掉不计 loss），能避免模型浪费容量去背诵千奇百怪的用户提问格式、防止短回复被长 prompt 稀释梯度。②LoRA 冻结预训练权重 W₀ ∈ ℝ^{d×k}，旁路并联低秩矩阵 B ∈ ℝ^{d×r}、A ∈ ℝ^{r×k}（r ≪ min(d,k)）；初始化时 A 用高斯随机初始化、B 初始化为全 0，使得初始时刻 ΔW = BA = 0，前向输出与原模型完全一致且梯度非零可正常反向传播。③推理部署时直接离线合并 W = W₀ + (α/r)BA，前向依然只做一次同尺寸矩阵乘法，因此零额外推理延迟。",
    writtenPass:
      "SFT 学的是给定上文条件生成回复，prompt 是用户输入条件而不是模型该预测的目标；如果不 mask 掉 prompt，长指令会把短回答的 loss 权重冲淡，还会让模型去拟合用户提问的口吻。LoRA 冻结原权重 W₀，增加旁路 ΔW = BA（r 远小于原维度）；初始化时必须一个随机（如 A 用高斯分布）、另一个全零（B=0），这样第 0 步 BA=0 完全等价于原模型，同时又不会因为两个都为 0 导致梯度锁死。推理时直接把 (α/r)BA 加回到 W₀ 里合成单张权重矩阵，结构跟微调前一样，没有任何额外算子开销。",
    voicePass:
      "SFT 训练的时候咱们要学的是怎么回答问题，不是学怎么替用户提问，要是把 prompt 也算进交叉熵里，尤其 prompt 很长、回复很短的时候，梯度全被题干带跑了，所以要把 prompt 部分的 label mask 掉只算 assistant 回复的 loss。LoRA 那块是冻住原来的大矩阵 W₀，旁边挂 B 乘 A 两个窄矩阵；初始化很有讲究，A 用正态随机初始化，B 设成全 0，这样刚开训的时候 B 乘 A 等于 0，输出跟原模型一模一样，而且 A 不是 0 所以 B 第一步就能拿到梯度。等上线推理的时候，直接把算好的 BA 乘上缩放系数加进 W₀ 合并掉，跑起来还是原来那一次矩阵乘，所以零额外延迟。",
    defects: [
      {
        text: "SFT 只算回复 loss 是因为 prompt 是条件不用模型学生成，防止长 prompt 稀释梯度。LoRA 是冻住 W₀ 训练 ΔW=BA，为了保证起步跟原模型完全等价，把 A 和 B 两个矩阵全都初始化为全 0 矩阵就行；推理时把 BA 加回 W₀ 所以没额外延迟。",
        tag: "经典致命概念错误（A 和 B 同时初始化为全 0 会导致鞍点梯度恒为 0，参数永远无法更新）",
      },
      {
        text: "LoRA 就是加两个小矩阵 B 和 A 来减少训练参数省显存，推理的时候可以把它们加回原来的权重矩阵里所以不会变慢。",
        tag: "严重漏答（完全未回答 SFT prompt mask 原因及 LoRA 的初始化方式）",
      },
      {
        text: "我记得 LoRA 推理时能合并回原权重所以不增加延迟，但 SFT 为什么要把 prompt 掩码掉、还有 A 和 B 怎么初始化我记混了。",
        tag: "诚实表示记混（仅答出合并权重一点，缺前两问机制）",
      },
    ],
  },
  {
    topic: "lc0146-lru-cache",
    checkType: "feynman",
    question:
      "讲清 O(1) 实现 LRU 缓存需要哪两种数据结构配合、各自承担什么职责，以及 get 和 put（含容量满淘汰）时指针与哈希表怎么同步更新。",
    reference:
      "①需要「哈希表 + 双向链表」配合：哈希表存 key → 链表节点指针，负责 O(1) 定位节点；双向链表按最近访问时间排序（如头近尾久），利用前驱与后继指针实现 O(1) 摘除任意已知节点与头尾插入（单链表找前驱需 O(n) 不可行），且链表节点需同时存 key 和 value。②get(key)：哈希表未命中返回 -1；命中则把该节点从双向链表原位置摘下移到表头（标记最近刚用过），返回 value。③put(key, val)：若已存在则更新 value 并移到表头；若不存在则新建节点插入表头并写入哈希表，若此时容量超限，弹出链表尾部最久未用节点，并用该节点里存的 key 同步删掉哈希表对应项。",
    writtenPass:
      "O(1) 的 LRU 必须用哈希表配合双向链表：哈希表把 key 映射到链表节点地址，保证 O(1) 查找；双向链表维护访问先后顺序，因为有 prev 和 next 指针，拿到节点就能 O(1) 把它从中间摘出来挪到链表头，并且节点内部必须同时存 key 和 val。get 时查哈希表，不存在回 -1，存在就把该节点摘下插到表头再返回值。put 时如果 key 已在表里，改 val 并挪到表头；如果是新 key，建新节点插表头并登记进哈希表，一旦超出 capacity，就把表尾最老的节点摘掉，同时拿节点上存的 key 把哈希表里的记录也删掉。",
    voicePass:
      "这题得拿哈希表加双向链表一块用：哈希表存 key 到链表节点的映射，负责 O(1) 找人；双向链表排新旧顺序，比如越靠头越新、越靠尾越老，而且必须得是双向链表，因为把中间某个节点拎出来挪到头的时候得直接改它前驱和后继，单链表没法 O(1) 找前驱。操作上，get 命中之后除了返回值，还得顺手把这个节点摘下来挪到链表最前面；put 如果 key 原来就有，更新值再挪到最前面；如果是新插入，插到头、写进哈希表，要是超容量了就把链表尾巴那个最久没用的节点踢掉，而且节点里一定要存它自己的 key，靠这个 key 回头把哈希表里那一项也同步删干净。",
    defects: [
      {
        text: "用哈希表加单向链表就能 O(1) 搞定：哈希表存 key 到节点指针，get 命中时把节点移到链表头，put 满了就把链表尾删掉并同步删哈希表。",
        tag: "关键数据结构错误（单向链表即使拿到节点指针也无法 O(1) 修改前驱完成摘除与删尾）",
      },
      {
        text: "哈希表负责 O(1) 查节点，双向链表存顺序。get 时直接从哈希表查出节点返回 value；put 新元素插到链表头，满了就把链表尾删掉。",
        tag: "漏掉两个关键不变量（get 命中未更新链表顺序，且淘汰尾部时未提节点存 key 同步删哈希表）",
      },
      {
        text: "缓存常见三大问题是穿透、击穿和雪崩，可以用布隆过滤器防穿透、互斥锁防击穿、给过期时间加随机抖动防雪崩。",
        tag: "答非所问（讲成分布式缓存运维问题而非 LRU 数据结构实现）",
      },
    ],
  },
];

/** 6 真实课程主题 × (书面正例 + 语音口述正例 + 3 类真实负例) = 30 样本。 */
export function buildValidationSet(): ValSample[] {
  const samples: ValSample[] = [];
  let id = 0;
  for (const t of TEMPLATES) {
    samples.push({
      id: `S${++id}`,
      topic: t.topic,
      checkType: t.checkType,
      style: "written",
      question: t.question,
      reference: t.reference,
      answer: t.writtenPass,
      label: true,
    });
    samples.push({
      id: `S${++id}`,
      topic: t.topic,
      checkType: t.checkType,
      style: "voice",
      question: t.question,
      reference: t.reference,
      answer: t.voicePass,
      label: true,
    });
    for (const d of t.defects) {
      samples.push({
        id: `S${++id}`,
        topic: t.topic,
        checkType: t.checkType,
        style: "written",
        question: t.question,
        reference: t.reference,
        answer: d.text,
        label: false,
        defect: d.tag,
      });
    }
  }
  return samples;
}

/** 校验判分反馈是否遵守中文输出、无黑话泄露、且未通过时具备完整三段标题。 */
export function isFeedbackCompliant(predictedPass: boolean, feedback: string): boolean {
  if (!/\p{Script=Han}/u.test(feedback)) return false;
  if (/LearnLoop|ka\/[\w-]+/u.test(feedback)) return false;
  if (!predictedPass) {
    return (
      feedback.includes("**已掌握部分**") &&
      feedback.includes("**主要欠缺**") &&
      feedback.includes("**思考方向**")
    );
  }
  return feedback.trim().length > 0;
}

export type JudgeValResult = {
  /** 只统计已判定（pass / fail）的样本 */
  readonly confusion: { tp: number; fp: number; fn: number; tn: number };
  readonly metrics: ReturnType<typeof judgeMetrics>;
  readonly kappa: number;
  readonly degenerateBaseline: ReturnType<typeof judgeMetrics>;
  /** 反馈文本的语言与分段格式合规统计 */
  readonly feedbackCompliance: {
    readonly compliant: number;
    readonly total: number;
    readonly badIds: readonly string[];
  };
  /** judge 返回 unavailable（判分器自身故障）的样本：不计入混淆矩阵 / κ / 退化基线，单独计数 */
  readonly unavailable: number;
  readonly unavailableIds: readonly string[];
  /** 已判定样本的逐条结果（不含 unavailable 的） */
  readonly samples: readonly {
    id: string;
    topic: string;
    label: boolean;
    predicted: boolean;
    ok: boolean;
    feedbackOk: boolean;
    feedback: string;
    defect?: string;
  }[];
};

export type JudgeValOptions = {
  readonly concurrency?: number;
  /** 生产条件模式：不传专家参考答案，复现真实原子库（67/67 个 feynman/derivation 原子无 check.answer，reference 回退到 prompt）。 */
  readonly productionMode?: boolean;
};

/** 跑 judge 验证：经真实 runCheck（确保 derivation 前缀等完整生效），按输入顺序汇总结果。 */
export async function runJudgeValidation(
  llm: LlmConfig,
  samples: readonly ValSample[] = buildValidationSet(),
  concurrencyOrOpts: number | JudgeValOptions = 4,
): Promise<JudgeValResult> {
  const opts: JudgeValOptions =
    typeof concurrencyOrOpts === "number" ? { concurrency: concurrencyOrOpts } : concurrencyOrOpts;
  const concurrency = opts.concurrency ?? 4;
  const productionMode = opts.productionMode === true;
  const outcomes = new Array<Awaited<ReturnType<typeof runCheck>>>(samples.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++;
      const s = samples[idx];
      if (s === undefined) return;
      const type = s.checkType ?? "feynman";
      const atom = parseAtom({
        id: `ka/${s.topic}`,
        title: s.topic,
        kind: type === "derivation" ? "derivation" : "concept",
        check:
          productionMode && type !== "quiz"
            ? { type, prompt: s.question }
            : { type, prompt: s.question, answer: s.reference },
      });
      outcomes[idx] = await runCheck(atom, {
        cwd: process.cwd(),
        answer: s.answer,
        judge: (q, ref, a) => judge(llm, q, ref, a),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, samples.length)) }, () => worker()));

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let compliant = 0;
  const badIds: string[] = [];
  const rows: JudgeValResult["samples"][number][] = [];
  const unavailableIds: string[] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const r = outcomes[i]!;
    if (r.verdict === "unavailable") {
      unavailableIds.push(s.id);
      continue;
    }
    const predictedPass = r.verdict === "pass";
    if (s.label === false && !predictedPass) tp += 1;
    else if (s.label === true && !predictedPass) fp += 1;
    else if (s.label === false && predictedPass) fn += 1;
    else tn += 1;

    const feedbackOk = isFeedbackCompliant(predictedPass, r.detail);
    if (feedbackOk) compliant += 1;
    else badIds.push(s.id);

    rows.push({
      id: s.id,
      topic: s.topic,
      label: s.label,
      predicted: predictedPass,
      ok: s.label === predictedPass,
      feedbackOk,
      feedback: r.detail,
      ...(s.defect === undefined ? {} : { defect: s.defect }),
    });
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
    degenerateBaseline: judgeMetrics({ tp: 0, fp: 0, fn: tp + fn, tn: fp + tn }),
    feedbackCompliance: { compliant, total: rows.length, badIds },
    unavailable: unavailableIds.length,
    unavailableIds,
    samples: rows,
  };
}
