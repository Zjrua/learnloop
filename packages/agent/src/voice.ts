/** 语音、联网、文档切图解析与手写推导 OCR：碎片时间里用嘴回答，随手丢链接、PDF/PPT 或手写照片进来。
 *
 * DeepSeek 的语音识别 / 合成、联网工具、文档解析（/v1/files）、OCR（/v1/tools/ocr）是独立于对话模型的接口
 * （与 LEARNLOOP_* 那套模型配置无关），用 DEEPSEEK_API_KEY 配置；没配就不开语音，联网问答退回普通问答，
 * 本地 .md/.txt 文档仍可直接读取。接口形态照 DeepSeek 官方文档
 * （api-docs.deepseek.com/zh-cn/guides/asr、tts、web_tools、files、ocr）。 */

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { stripThinking, type LlmMessage } from "./llm.ts";

export type VoiceConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
};

/** 语音、联网、文档与 OCR 能力的配置：DEEPSEEK_API_KEY（可选 DEEPSEEK_BASE_URL，默认官方）。没配返回 undefined。 */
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

export type DocumentInput =
  | string
  | {
      readonly bytes: Uint8Array;
      readonly filename: string;
      readonly mimeType?: string;
    };

export type DocumentPurpose = "rich_layout_recognition" | "text_recognition" | "user_data";

export type ParsedDocument = {
  readonly filename: string;
  readonly text: string;
  readonly fileId?: string;
  readonly purpose?: DocumentPurpose;
  readonly pageCount?: number;
};

export type ParseDocumentOptions = {
  readonly purpose?: DocumentPurpose;
  readonly fetch?: typeof fetch;
};

export type ImageInput = {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mimeType?: string;
};

export type VisionFallbackConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly prompt?: string;
};

export type OcrOptions = {
  /** OCR 接口未配置或失败时，可选回退到 OpenAI 兼容视觉模型（chat/completions + image_url data URI） */
  readonly visionFallback?: VisionFallbackConfig;
  readonly fetch?: typeof fetch;
};

export type OcrResult = {
  readonly text: string;
  readonly raw: string;
  readonly engine: "ocr" | "vision";
};

/** 图片 OCR：输入图片字节，返回清理后的纯文本 / LaTeX。 */
export type ImageOcr = (image: ImageInput) => Promise<string>;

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

const LOCAL_TEXT_EXTS = new Set([".md", ".markdown", ".txt"]);
const USER_DATA_EXTS = new Set([
  ".csv",
  ".xlsx",
  ".xls",
  ".epub",
  ".mobi",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".py",
  ".ts",
  ".js",
  ".tsx",
  ".jsx",
  ".java",
  ".go",
  ".rs",
  ".c",
  ".cpp",
  ".h",
  ".sql",
  ".sh",
]);

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
};

/** 根据文件名推断 MIME 类型（常见文档/图片格式）。 */
export function inferMimeType(filename: string | undefined, fallback = "application/octet-stream"): string {
  if (filename === undefined) return fallback;
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? fallback;
}

/** 根据文件扩展名选择默认的 DeepSeek /v1/files 解析 purpose。 */
function inferDocumentPurpose(filename: string): DocumentPurpose {
  const ext = extname(filename).toLowerCase();
  return USER_DATA_EXTS.has(ext) ? "user_data" : "rich_layout_recognition";
}

function isLocalPlainText(filename: string, mimeType?: string): boolean {
  const ext = extname(filename).toLowerCase();
  if (LOCAL_TEXT_EXTS.has(ext)) return true;
  if (mimeType === undefined) return false;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "text/plain" || base === "text/markdown";
}

type PageLike = string | { readonly text?: unknown; readonly content?: unknown; readonly markdown?: unknown };

function extractTextFromPayload(payload: unknown): { text: string; fileId?: string; pageCount?: number } {
  if (typeof payload === "string") return { text: payload };
  if (typeof payload !== "object" || payload === null) return { text: "" };
  const obj = payload as Record<string, unknown>;
  const inner =
    typeof obj.data === "object" && obj.data !== null ? (obj.data as Record<string, unknown>) : undefined;
  const source = inner ?? obj;
  const fileId =
    typeof obj.id === "string"
      ? obj.id
      : typeof source.id === "string"
        ? source.id
        : typeof source.file_id === "string"
          ? source.file_id
          : undefined;
  const rawPageCount = source.page_count ?? obj.page_count;
  let pageCount = typeof rawPageCount === "number" && Number.isFinite(rawPageCount) ? rawPageCount : undefined;

  for (const key of ["markdown", "content", "text"] as const) {
    const val = source[key] ?? obj[key];
    if (typeof val === "string" && val.trim() !== "") {
      return {
        text: val,
        ...(fileId === undefined ? {} : { fileId }),
        ...(pageCount === undefined ? {} : { pageCount }),
      };
    }
  }

  const pages = Array.isArray(source.pages)
    ? (source.pages as PageLike[])
    : Array.isArray(obj.pages)
      ? (obj.pages as PageLike[])
      : undefined;
  if (pages !== undefined) {
    if (pageCount === undefined) pageCount = pages.length;
    const parts: string[] = [];
    for (const p of pages) {
      if (typeof p === "string") {
        if (p.trim() !== "") parts.push(p);
      } else if (typeof p === "object" && p !== null) {
        const piece =
          typeof p.markdown === "string"
            ? p.markdown
            : typeof p.content === "string"
              ? p.content
              : typeof p.text === "string"
                ? p.text
                : "";
        if (piece.trim() !== "") parts.push(piece);
      }
    }
    return {
      text: parts.join("\n\n"),
      ...(fileId === undefined ? {} : { fileId }),
      ...(pageCount === undefined ? {} : { pageCount }),
    };
  }

  return {
    text: "",
    ...(fileId === undefined ? {} : { fileId }),
    ...(pageCount === undefined ? {} : { pageCount }),
  };
}

/** 清理 DeepSeek OCR / 版面识别返回的坐标与定位标签（<｜ref｜> / <｜det｜> / <｜box｜>[[...]]），
 *  保留正文与 LaTeX 数学推导。兼容全角竖线「｜」与半角「|」。 */
export function stripOcrMarkup(raw: string): string {
  // 1. 去掉紧跟在 det/box 前的纯版面类型标签（如 <｜ref｜>equation<｜/ref｜><｜det｜>[[...]]<｜/det｜>）
  let text = raw.replace(
    /<[｜|]ref[｜|]>\s*(?:text|title|sub_title|equation|formula|table|image|figure|caption|image_caption|table_caption|header|footer|list|code)\s*<[｜|]\/ref[｜|]>\s*(?=<[｜|](?:det|box)[｜|]>)/gi,
    "",
  );
  // 2. 去掉坐标块：<｜det｜>[[x1,y1,x2,y2]]<｜/det｜> 或 <｜box｜>[[x1,y1,x2,y2]]（含闭合与无闭合形态）
  text = text.replace(
    /<[｜|](?:det|box)[｜|]>(?:\s*\[[\d\s,.\[\]-]+\])?\s*(?:<[｜|]\/(?:det|box)[｜|]>)?/gi,
    "",
  );
  // 3. 去掉包裹正文的定位起止标签，保留标签内的实际文字/公式
  text = text.replace(/<[｜|]\/?(?:ref|det|box|grounding|page)[｜|]>/gi, "");
  // 4. 规整换行与尾随空白
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 文档切图与版面解析：
 *  - 本地 .md / .txt 直接 UTF-8 读取，不走网络、不依赖 DEEPSEEK_API_KEY；
 *  - PDF / PPT / Word / 图片等走 DeepSeek POST /v1/files（multipart file + purpose），
 *    兼容响应直接返回正文或返回 file id 后拉取 /v1/files/:id/content 两种形态。 */
export async function parseDocumentFile(
  input: DocumentInput,
  config: VoiceConfig | undefined,
  options: ParseDocumentOptions = {},
): Promise<ParsedDocument> {
  const filename = typeof input === "string" ? basename(input) : input.filename;
  const mimeType = typeof input === "string" ? inferMimeType(filename) : input.mimeType ?? inferMimeType(filename);

  // 本地 Markdown / 纯文本直读，零网络开销
  if (isLocalPlainText(filename, mimeType)) {
    const text =
      typeof input === "string" ? await readFile(input, "utf8") : new TextDecoder("utf-8").decode(input.bytes);
    return { filename, text };
  }

  if (config === undefined) {
    throw new Error("解析非纯文本文档需要 DEEPSEEK_API_KEY（DeepSeek /v1/files 接口）");
  }

  const bytes = typeof input === "string" ? new Uint8Array(await readFile(input)) : input.bytes;
  const purpose = options.purpose ?? inferDocumentPurpose(filename);
  const doFetch = options.fetch ?? fetch;

  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);

  const res = await doFetch(`${config.baseUrl}/v1/files`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}` },
    body: form,
  });
  if (!res.ok) await fail(res, "文档解析");

  const contentType = res.headers.get("content-type") ?? "";
  let extracted: { text: string; fileId?: string; pageCount?: number };
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as unknown;
    extracted = extractTextFromPayload(data);
  } else {
    extracted = { text: await res.text() };
  }

  // OpenAI Files 两步形态：上传返回 id，正文需 GET /v1/files/:id/content
  if (extracted.text.trim() === "" && extracted.fileId !== undefined) {
    const contentRes = await doFetch(`${config.baseUrl}/v1/files/${encodeURIComponent(extracted.fileId)}/content`, {
      method: "GET",
      headers: { Authorization: `Bearer ${config.apiKey}` },
    });
    if (!contentRes.ok) await fail(contentRes, "获取文档解析正文");
    const cType = contentRes.headers.get("content-type") ?? "";
    if (cType.includes("application/json")) {
      const cData = (await contentRes.json()) as unknown;
      const inner = extractTextFromPayload(cData);
      extracted = {
        text: inner.text,
        fileId: extracted.fileId,
        ...(inner.pageCount !== undefined
          ? { pageCount: inner.pageCount }
          : extracted.pageCount !== undefined
            ? { pageCount: extracted.pageCount }
            : {}),
      };
    } else {
      extracted = { ...extracted, text: await contentRes.text() };
    }
  }

  const cleaned = stripOcrMarkup(extracted.text);
  if (cleaned === "") throw new Error("文档解析返回空内容");

  return {
    filename,
    text: cleaned,
    purpose,
    ...(extracted.fileId === undefined ? {} : { fileId: extracted.fileId }),
    ...(extracted.pageCount === undefined ? {} : { pageCount: extracted.pageCount }),
  };
}

const DEFAULT_VISION_OCR_PROMPT = [
  "Transcribe all handwritten or printed text and mathematical derivations from this image faithfully into clean Markdown and LaTeX.",
  "Keep every intermediate step in order. Do NOT solve, fix mistakes, or add missing steps—transcribe strictly what is written.",
].join(" ");

function inferImageFilename(mimeType?: string): string {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase();
  if (base === "image/jpeg") return "image.jpg";
  if (base === "image/webp") return "image.webp";
  if (base === "image/gif") return "image.gif";
  return "image.png";
}

async function ocrViaVision(
  image: ImageInput,
  vision: VisionFallbackConfig,
  doFetch: typeof fetch,
): Promise<OcrResult> {
  const mime = image.mimeType ?? inferMimeType(image.filename, "image/png");
  const dataUri = `data:${mime};base64,${Buffer.from(image.bytes).toString("base64")}`;
  const res = await doFetch(`${vision.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${vision.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: vision.model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: vision.prompt ?? DEFAULT_VISION_OCR_PROMPT },
            { type: "image_url", image_url: { url: dataUri } },
          ],
        },
      ],
      max_tokens: 4096,
      temperature: 0,
    }),
  });
  if (!res.ok) await fail(res, "视觉模型识别");
  const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
  const raw = data.choices?.[0]?.message?.content;
  if (typeof raw !== "string" || raw.trim() === "") throw new Error("视觉模型识别返回空内容");
  const text = stripOcrMarkup(stripThinking(raw));
  if (text === "") throw new Error("视觉模型识别返回空内容");
  return { text, raw, engine: "vision" };
}

/** 手写推导与图片 OCR：
 *  优先调用 DeepSeek POST /v1/tools/ocr（multipart file），用 stripOcrMarkup 去除坐标标签得到干净文本/LaTeX；
 *  若 OCR 未配置或调用失败且提供了 options.visionFallback，则回退到 OpenAI 兼容视觉模型（image_url data URI）。 */
export async function ocrImage(
  image: ImageInput,
  config: VoiceConfig | undefined,
  options: OcrOptions = {},
): Promise<OcrResult> {
  const doFetch = options.fetch ?? fetch;

  if (config !== undefined) {
    try {
      const filename = image.filename ?? inferImageFilename(image.mimeType);
      const mime = image.mimeType ?? inferMimeType(filename, "image/png");
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(image.bytes)], { type: mime }), filename);
      const res = await doFetch(`${config.baseUrl}/v1/tools/ocr`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiKey}` },
        body: form,
      });
      if (!res.ok) await fail(res, "图片 OCR");
      const contentType = res.headers.get("content-type") ?? "";
      const raw = contentType.includes("application/json")
        ? extractTextFromPayload((await res.json()) as unknown).text
        : await res.text();
      if (raw.trim() === "") throw new Error("图片 OCR 返回空内容");
      const text = stripOcrMarkup(raw);
      if (text === "") throw new Error("图片 OCR 清理后没有有效文字");
      return { text, raw, engine: "ocr" };
    } catch (ocrErr) {
      if (options.visionFallback === undefined) throw ocrErr;
      return ocrViaVision(image, options.visionFallback, doFetch);
    }
  }

  if (options.visionFallback !== undefined) {
    return ocrViaVision(image, options.visionFallback, doFetch);
  }
  throw new Error("图片识别需要 DEEPSEEK_API_KEY（DeepSeek OCR 接口）或视觉模型配置");
}

/** 快捷包装：把 VoiceConfig（可选带视觉回退）转成 ImageOcr 回调。 */
export const deepseekOcr =
  (config: VoiceConfig | undefined, options: OcrOptions = {}): ImageOcr =>
  async (image) =>
    (await ocrImage(image, config, options)).text;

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
}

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
