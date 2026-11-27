/** LLM 客户端：直连 OpenAI 兼容端点（chat/completions）。
 *
 * 不用 pi-ai 的 provider 体系——那个面向多 provider 目录管理，这里只需要
 * 一个 base_url + key + model 的最小封装（本地 oMLX / 远端 newapi 都行）。
 * learnloop 的 agent 面向单一用户自托管场景，配置来自 .env 文件。
 */

export type LlmConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
};

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

export function loadLlmConfig(env: Record<string, string | undefined> = process.env): LlmConfig {
  const baseUrl = env.LEARNLOOP_BASE_URL;
  const apiKey = env.LEARNLOOP_API_KEY;
  const model = env.LEARNLOOP_MODEL;
  if (baseUrl === undefined || apiKey === undefined || model === undefined) {
    throw new Error(
      "缺少 LEARNLOOP_BASE_URL / LEARNLOOP_API_KEY / LEARNLOOP_MODEL 环境变量（或 .env 文件）",
    );
  }
  return { baseUrl: baseUrl.replace(/\/$/, ""), apiKey, model };
}

/** 去掉正文里内联的思考块（<think>…</think>）：那是模型的草稿，不是给学生的回答。
 *  没有闭合的思考块说明输出在思考阶段就被截断了，整段都算草稿。 */
export function stripThinking(text: string): string {
  const rest = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  return /<think>/i.test(rest) ? "" : rest.trim();
}

/** 非流式补全：只取正文（content）。
 *
 *  绝不把 reasoning_content 当回答返回。思考占满输出额度时正文为空，以前会把一大段英文推理
 *  当成导师的话回给学生，还会被记进对话历史。现在：确实是被截断（finish_reason = length，
 *  网关没给时也按此处理）就加倍额度重试一次；仍然没有正文就抛错，由调用方决定怎么向学生解释。 */
export async function chat(config: LlmConfig, messages: readonly LlmMessage[], maxTokens = 2048): Promise<string> {
  let budget = maxTokens;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        max_tokens: budget,
        temperature: 0.7,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`LLM ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      choices?: { finish_reason?: string; message?: { content?: string | null } }[];
    };
    const choice = data.choices?.[0];
    const content = typeof choice?.message?.content === "string" ? stripThinking(choice.message.content) : "";
    if (content !== "") return content;
    if (choice?.finish_reason === "stop") break;
    budget *= 2;
  }
  throw new Error("LLM 没有给出正文（思考占满了输出额度）");
}

/** 流式补全（SSE）：逐段回调正文累积文本（绝不输出 reasoning_content 或 <think> 草稿）。
 *  若网关未返回 SSE 或未产生正文，自动回退到非流式 chat()。 */
export async function chatStream(
  config: LlmConfig,
  messages: readonly LlmMessage[],
  onDelta: (accumulated: string) => void,
  maxTokens = 2048,
): Promise<string> {
  const res = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.7,
      stream: true,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`LLM ${res.status}: ${body.slice(0, 200)}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || res.body === null) {
    const text = await chat(config, messages, maxTokens);
    onDelta(text);
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  let raw = "";
  let lastEmitted = "";

  const emitVisible = (): void => {
    // 去掉已闭合的 <think>...</think>；未闭合的 <think> 之后的内容暂不对外展示
    const withoutClosed = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
    const openIdx = withoutClosed.search(/<think>/i);
    const visible = (openIdx === -1 ? withoutClosed : withoutClosed.slice(0, openIdx)).trimStart();
    if (visible !== "" && visible !== lastEmitted) {
      lastEmitted = visible;
      onDelta(visible);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
    let nl = sseBuf.indexOf("\n");
    while (nl !== -1) {
      const line = sseBuf.slice(0, nl).trim();
      sseBuf = sseBuf.slice(nl + 1);
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload !== "" && payload !== "[DONE]") {
          try {
            const parsed = JSON.parse(payload) as {
              choices?: { delta?: { content?: string | null } }[];
            };
            const piece = parsed.choices?.[0]?.delta?.content;
            if (typeof piece === "string" && piece !== "") {
              raw += piece;
              emitVisible();
            }
          } catch {
            // 忽略残片或心跳
          }
        }
      }
      nl = sseBuf.indexOf("\n");
    }
  }

  const final = stripThinking(raw);
  if (final !== "") {
    if (final !== lastEmitted) onDelta(final);
    return final;
  }
  // 思考占满输出额度时回退非流式重试（加倍预算）
  const fallback = await chat(config, messages, maxTokens * 2);
  onDelta(fallback);
  return fallback;
}

/** 从 .env / .env.omlx 加载配置到 process.env（不覆盖已有）。 */
export async function loadEnvFile(path: string): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m !== null && m[1] !== undefined && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2] ?? "";
    }
  }
}
