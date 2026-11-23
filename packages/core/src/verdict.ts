/** 检验判定的三态。pass / fail 是真实判定；unavailable = 没有产生判定（判分器自身故障），不是证据。 */
export type Verdict = "pass" | "fail" | "unavailable";

/** unavailable 的原因。词表对齐 pi-durable 的 `RunFailureReason`（dist/harness/live.d.ts）：
 *  no_model = 没配置 judge LLM；model_error = LLM 调用失败或输出不可解析（含重试后）；
 *  nothing_to_answer = 没有作答内容，请求根本没发出；faulted = 判分器自身没能跑起来（verify 命令无法执行）。 */
export type UnavailableReason = "no_model" | "model_error" | "nothing_to_answer" | "faulted";
