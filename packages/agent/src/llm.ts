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

/** 非流式补全。reasoning 模型的思考内容被剥离，只取 content。 */
export async function chat(config: LlmConfig, messages: readonly LlmMessage[], maxTokens = 2048): Promise<string> {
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
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`LLM ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; reasoning_content?: string | null } }[];
  };
  const msg = data.choices?.[0]?.message;
  if (msg?.content === undefined || msg.content === null || msg.content === "") {
    // 有些 reasoning 模型把正文放 reasoning_content；都空才算失败
    if (msg?.reasoning_content) return msg.reasoning_content;
    throw new Error("LLM 返回空内容");
  }
  return msg.content;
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
