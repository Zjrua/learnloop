/** 错误的说明：带出 cause。Node 的 fetch 在网络层失败时只有一句「fetch failed」，真正的原因（连接被重置、DNS…）在 cause 里；
 *  pi-durable 的 SessionFailed 同样把存储层的拒绝原因放在 cause 里。日志里要看得出是哪一类问题。 */
export function describeError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const cause = e instanceof Error ? (e.cause as { code?: string; message?: string } | undefined) : undefined;
  if (cause === undefined || cause === null) return message;
  const detail = cause.code ?? cause.message;
  return detail === undefined ? message : `${message}（${detail}）`;
}
