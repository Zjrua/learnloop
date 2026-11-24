/** 语音与联网：碎片时间里用嘴回答，随手丢一个链接进来。
 *
 * DeepSeek 的语音识别 / 合成、联网工具是独立于对话模型的接口（与 LEARNLOOP_* 那套模型配置无关），
 * 用 DEEPSEEK_API_KEY 配置；没配就不开语音，联网问答退回普通问答。接口形态照 DeepSeek 官方文档
 * （api-docs.deepseek.com/zh-cn/guides/asr、tts、web_tools）。 */

import type { LlmMessage } from "./llm.ts";

export type VoiceConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
};

/** 语音与联网能力的配置：DEEPSEEK_API_KEY（可选 DEEPSEEK_BASE_URL，默认官方）。没配返回 undefined。 */
export function loadVoiceConfig(env: Record<string, string | undefined> = process.env): VoiceConfig | undefined {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (apiKey === undefined || apiKey === "") return undefined;
  const baseUrl = env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
  return { baseUrl: baseUrl.replace(/\/$/, ""), apiKey };
}

export type Audio = {
  readonly bytes: Uint8Array;
  /** 文件名带扩展名：服务端按内容判断格式，扩展名只是给 multipart 一个像样的名字 */
  readonly filename: string;
};

/** 语音转文字。失败抛错——由调用方决定怎么向学生解释。 */
export type Transcriber = (audio: Audio) => Promise<string>;

/** 文字转语音：返回音频字节与 MIME 类型。 */
export type Synthesizer = (text: string) => Promise<{ readonly bytes: Uint8Array; readonly mime: string }>;

async function fail(res: Response, what: string): Promise<never> {
  const body = await res.text().catch(() => "");
  throw new Error(`${what} ${res.status}: ${body.slice(0, 200)}`);
}

/** POST /v1/tools/asr：multipart 的 file 字段。16 位 PCM WAV 或 Ogg Opus，最长 120 秒、最大 8 MiB；
 *  语种自动识别。响应 { request_id, text, duration_ms }。 */
export const deepseekAsr =
  (config: VoiceConfig): Transcriber =>
  async (audio) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio.bytes)]), audio.filename);
    const res = await fetch(`${config.baseUrl}/v1/tools/asr`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
    });
    if (!res.ok) await fail(res, "语音识别");
    const data = (await res.json()) as { text?: unknown };
    if (typeof data.text !== "string") throw new Error("语音识别的返回里没有 text");
    return data.text;
  };

/** POST /v1/tools/tts：JSON { text, voice_id?, format? }，响应体就是音频（默认 wav）。 */
export const deepseekTts =
  (config: VoiceConfig): Synthesizer =>
  async (text) => {
    const res = await fetch(`${config.baseUrl}/v1/tools/tts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, voice_id: "stella" }),
    });
    if (!res.ok) await fail(res, "语音合成");
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      mime: res.headers.get("content-type") ?? "audio/wav",
    };
  };

export type WebAnswer = {
  readonly text: string;
  /** 回答引用的链接（去重） */
  readonly sources: readonly string[];
};

type Annotation = { type?: string; url_citation?: { url?: string } };

/** 带联网工具的问答：在 tools 里声明 DeepSeek 的服务端工具，搜索与抓取在服务端完成，
 *  只有模型 token 计费。单轮问答不需要回传 server_tool_calls。 */
export async function webChat(
  config: VoiceConfig,
  messages: readonly LlmMessage[],
  model = "deepseek-flash",
): Promise<WebAnswer> {
  const res = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }],
    }),
  });
  if (!res.ok) await fail(res, "联网问答");
  const data = (await res.json()) as { choices?: { message?: { content?: string | null; annotations?: Annotation[] } }[] };
  const message = data.choices?.[0]?.message;
  if (message?.content === undefined || message.content === null || message.content === "") {
    throw new Error("联网问答返回空内容");
  }
  const sources = [
    ...new Set(
      (message.annotations ?? [])
        .filter((a) => a.type === "url_citation" && a.url_citation?.url !== undefined)
        .map((a) => a.url_citation!.url!),
    ),
  ];
  return { text: message.content, sources };
};

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** 抓一个网页并去掉标签，取正文前 maxChars 个字。拿不到正文（重定向到应用、需要登录）时返回空串。 */
export async function fetchPageText(url: string, maxChars = 12_000): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (learnloop)" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`抓取 ${res.status}: ${url}`);
  // HTML 会被去掉标签；纯文本 / markdown 没有标签，下面几个替换原样通过
  return (await res.text())
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}
