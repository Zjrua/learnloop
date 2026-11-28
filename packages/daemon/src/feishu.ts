/** 飞书通道：碎片学习的主战场——手机上发一句话或一段语音，就能完成一道检验。
 *
 * 分两层，都可在测试里替换：
 *  - 长连接（收事件、收卡片回调）用飞书官方 SDK 的 WSClient，不需要公网回调地址；
 *  - 发消息 / 发卡片 / 更新卡片 / 回话题 / 取 token / 下载语音，直接走开放平台的 HTTP 接口。
 *
 * 话题 key 的约定：单聊是 feishu:chat:<chat_id>，话题（root_id）是 feishu:topic:<root_id>。
 * 主动触达发到哪里：配置了 LEARNLOOP_FEISHU_CHAT_ID 就发到那个单聊；没配的话，学生第一次在单聊里
 * 发来消息时，daemon 记住那个会话。群里的顶层消息不处理——那多半不是对助手说的，更不能当成某道题的回答。
 *
 * 卡片：发件箱里带卡片的消息发成交互卡片，按钮的 value 里放着分派用的标识（act）、发到哪个话题（thread）、
 * 说的是哪个知识点（atom）。学生点按钮 → 飞书经长连接推来 card.action.trigger 回调 → 转成一条入站消息交给
 * daemon（和发消息走同一条路）。点过的卡片把按钮收掉：一张卡片只做一次决定。
 *
 * 谁算「学生」：默认谁能给机器人发消息谁就是——这是单人工具。机器人能被谁看到由应用的可控范围决定；
 * 想再加一道保险，配 LEARNLOOP_FEISHU_OPEN_ID，别人的消息一律不理。
 *
 * ⚠️ 卡片能显示不需要额外配置；按钮要有反应，开发者后台里「回调配置」的订阅方式也得是长连接。 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import { inferMimeType } from "@learnloop/agent";
import type { OutboundCard } from "@learnloop/durable";
import { describeError } from "./errors.ts";

const execFileAsync = promisify(execFile);

export type FeishuConfig = {
  readonly appId: string;
  readonly appSecret: string;
  /** 主动触达发到哪个会话（与学生的单聊 chat_id）。不配也行：学生在单聊里发来第一条消息后记住 */
  readonly defaultChatId?: string;
  /** 只理这个人的消息（open_id） */
  readonly allowOpenId?: string;
  readonly encryptKey?: string;
  readonly verificationToken?: string;
};

/** LEARNLOOP_FEISHU_APP_ID / _APP_SECRET 必填；_CHAT_ID、_OPEN_ID、_ENCRYPT_KEY、_VERIFICATION_TOKEN 可选。没配够返回 undefined。 */
export function loadFeishuConfig(env: Record<string, string | undefined> = process.env): FeishuConfig | undefined {
  const appId = env.LEARNLOOP_FEISHU_APP_ID ?? "";
  const appSecret = env.LEARNLOOP_FEISHU_APP_SECRET ?? "";
  if (appId === "" || appSecret === "") return undefined;
  const chatId = env.LEARNLOOP_FEISHU_CHAT_ID ?? "";
  const openId = env.LEARNLOOP_FEISHU_OPEN_ID ?? "";
  const encryptKey = env.LEARNLOOP_FEISHU_ENCRYPT_KEY ?? "";
  const verificationToken = env.LEARNLOOP_FEISHU_VERIFICATION_TOKEN ?? "";
  return {
    appId,
    appSecret,
    ...(chatId === "" ? {} : { defaultChatId: chatId }),
    ...(openId === "" ? {} : { allowOpenId: openId }),
    ...(encryptKey === "" ? {} : { encryptKey }),
    ...(verificationToken === "" ? {} : { verificationToken }),
  };
}

/** 适配器依赖的外部能力。默认实现：SDK 长连接 + 全局 fetch。 */
export type FeishuTransport = {
  /** 建立长连接；每收到一条消息事件就调用 handler，每收到一次卡片回调就调用 onAction（返回值同步回给飞书做 toast / 卡片更新） */
  listen(
    config: FeishuConfig,
    handler: (event: unknown) => void,
    onAction: (event: unknown) => unknown,
    onError: (error: Error) => void,
    onConnected: () => void,
  ): { close(): void };
  fetch: typeof fetch;
};

const sdkTransport: FeishuTransport = {
  listen: (config, handler, onAction, onError, onConnected) => {
    const dispatcher = new EventDispatcher({
      ...(config.encryptKey === undefined ? {} : { encryptKey: config.encryptKey }),
      ...(config.verificationToken === undefined ? {} : { verificationToken: config.verificationToken }),
    });
    dispatcher.register({
      "im.message.receive_v1": async (data) => {
        handler(data);
      },
      // 卡片按钮的回调走同一条长连接；同步返回 toast / card 让点击立刻有反馈
      "card.action.trigger": async (data: unknown) => onAction(data),
    });
    const ws = new WSClient({ appId: config.appId, appSecret: config.appSecret });
    ws.start({ eventDispatcher: dispatcher }).then(onConnected).catch(onError);
    return { close: () => ws.close({ force: true }) };
  },
  fetch: (input, init) => fetch(input, init),
};

type FeishuMessage = {
  message_id: string;
  root_id?: string;
  chat_id: string;
  chat_type: string;
  message_type: string;
  content: string;
};

export type ParsedEvent =
  | { readonly kind: "text"; readonly threadKey: string; readonly messageId: string; readonly text: string; readonly home: boolean }
  | { readonly kind: "audio"; readonly threadKey: string; readonly messageId: string; readonly fileKey: string; readonly home: boolean }
  | { readonly kind: "image"; readonly threadKey: string; readonly messageId: string; readonly imageKey: string; readonly home: boolean }
  | {
      readonly kind: "file";
      readonly threadKey: string;
      readonly messageId: string;
      readonly fileKey: string;
      readonly filename: string;
      readonly home: boolean;
    };

type FeishuUserMessage = {
  readonly message: FeishuMessage;
  readonly sender?: { readonly sender_type?: string; readonly sender_id?: { readonly open_id?: string } };
};

const isUserMessage = (event: unknown): event is FeishuUserMessage =>
  typeof event === "object" &&
  event !== null &&
  (event as FeishuUserMessage).message !== undefined &&
  (event as FeishuUserMessage).sender?.sender_type === "user";

/** 发消息的人（open_id）。 */
export function senderOpenId(event: unknown): string | undefined {
  return isUserMessage(event) ? event.sender?.sender_id?.open_id : undefined;
}

/** 把一条 im.message.receive_v1 事件判成「文字」「语音」「图片」「文件」或「不处理」。纯函数。
 *  - 单聊（p2p）：threadKey 为 feishu:chat:<chat_id>，标为主场会话 home = true。
 *  - 群话题内（带 root_id）：threadKey 为 feishu:topic:<root_id>。
 *  - 群顶层消息：仅当 @机器人 时响应，并以该消息 id 作为新话题根（feishu:topic:<message_id>），
 *    机器人随后用 reply_in_thread: true 把整轮回复收敛进该话题，避免污染主群流。 */
export function parseEvent(event: unknown): ParsedEvent | undefined {
  if (!isUserMessage(event)) return undefined;
  const m = event.message;
  const inTopic = typeof m.root_id === "string" && m.root_id !== "";

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(m.content) as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const rawText = m.message_type === "text" && typeof body.text === "string" ? body.text : undefined;
  const mentionedInGroup = m.chat_type === "group" && !inTopic && rawText !== undefined && /@_user_\d+/.test(rawText);
  if (m.chat_type !== "p2p" && !inTopic && !mentionedInGroup) return undefined;

  const threadKey = inTopic
    ? `feishu:topic:${m.root_id}`
    : mentionedInGroup
      ? `feishu:topic:${m.message_id}`
      : `feishu:chat:${m.chat_id}`;
  const home = m.chat_type === "p2p";

  if (m.message_type === "audio") {
    return typeof body.file_key === "string" && body.file_key !== ""
      ? { kind: "audio", threadKey, messageId: m.message_id, fileKey: body.file_key, home }
      : undefined;
  }
  if (m.message_type === "image") {
    return typeof body.image_key === "string" && body.image_key !== ""
      ? { kind: "image", threadKey, messageId: m.message_id, imageKey: body.image_key, home }
      : undefined;
  }
  if (m.message_type === "file") {
    if (typeof body.file_key !== "string" || body.file_key === "") return undefined;
    const rawName = typeof body.file_name === "string" ? body.file_name.trim() : "";
    const filename = rawName === "" ? `${m.message_id}.bin` : rawName;
    return { kind: "file", threadKey, messageId: m.message_id, fileKey: body.file_key, filename, home };
  }
  if (rawText === undefined) return undefined;
  // @某人 在 content 里是 @_user_N 占位符，对助手没有意义
  const text = rawText.replace(/@_user_\d+/g, "").trim();
  return text === "" ? undefined : { kind: "text", threadKey, messageId: m.message_id, text, home };
}

/** 单聊里发来的、我们处理不了的消息类型（表情、卡片转发、位置……）：回一句话，别让学生对着沉默的机器人等。 */
function unsupportedChat(event: unknown): string | undefined {
  if (!isUserMessage(event)) return undefined;
  const m = event.message;
  const inTopic = typeof m.root_id === "string" && m.root_id !== "";
  if (inTopic || m.chat_type !== "p2p") return undefined;
  if (
    m.message_type === "text" ||
    m.message_type === "audio" ||
    m.message_type === "image" ||
    m.message_type === "file"
  ) {
    return undefined;
  }
  return `feishu:chat:${m.chat_id}`;
}

/** 一次卡片按钮点击（card.action.trigger 回调）。 */
export type CardAction = {
  /** 被点的那张卡片的消息 id：更新卡片用 */
  readonly messageId: string;
  readonly chatId: string;
  /** 谁点的 */
  readonly openId: string | undefined;
  /** 按钮随身带的参数：act / thread / atom（见 cardJson） */
  readonly value: Readonly<Record<string, unknown>>;
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/** 从 card.action.trigger 回调里取出一次点击。SDK 把事件体交给处理器；也兼容整个事件包着传进来的形态。
 *  不是按钮点击、或认不出是哪张卡片，返回 undefined。纯函数。 */
export function parseCardAction(event: unknown): CardAction | undefined {
  if (!isObject(event)) return undefined;
  const body = isObject(event.event) ? event.event : event;
  const action = isObject(body.action) ? body.action : undefined;
  const context = isObject(body.context) ? body.context : undefined;
  const operator = isObject(body.operator) ? body.operator : undefined;
  const messageId = context?.open_message_id ?? body.open_message_id;
  const chatId = context?.open_chat_id ?? body.open_chat_id;
  if (action === undefined || typeof messageId !== "string" || typeof chatId !== "string") return undefined;
  return {
    messageId,
    chatId,
    openId: typeof operator?.open_id === "string" ? operator.open_id : undefined,
    value: isObject(action.value) ? action.value : {},
  };
}

const CARD_TONE = { pass: "green", fail: "orange", warn: "grey", neutral: "wathet", ask: "indigo" } as const;
/** 卡片标题的上限：再长会被飞书截断，不如自己截得体面。 */
const TITLE_MAX = 40;

/** 卡片 JSON 2.0 的 markdown 组件原生支持围栏代码块、行内代码与标题，只需整理多余空行。 */
export function toLarkMd(body: string): string {
  return body.replace(/\n{3,}/g, "\n\n").trim();
}

/** 把 learnloop 的卡片渲染成飞书卡片（JSON 2.0 结构）。
 *  - header：纯文字标题 + 可选副标题（题型、学习线、状态）+ 语义配色
 *  - body：正文 markdown（带 element_id="body_md" 供流式打字机更新，原生支持代码块）
 *  - 交互区：hr 分割线 + 纵向全宽按钮（一行一个，移动端不截断）+ 灰色脚注 */
export function cardJson(
  card: OutboundCard,
  threadKey: string,
  options?: { readonly streaming?: boolean },
): Record<string, unknown> {
  const title = card.title.length > TITLE_MAX ? `${card.title.slice(0, TITLE_MAX)}…` : card.title;
  const buttons = (card.actions ?? []).map((a) => ({
    tag: "button",
    text: { tag: "plain_text", content: a.label },
    type: a.primary === true ? "primary" : "default",
    width: "fill",
    behaviors: [
      {
        type: "callback",
        value: { act: a.id, thread: threadKey, ...(card.atomId === undefined ? {} : { atom: card.atomId }) },
      },
    ],
  }));
  const hasFooter = buttons.length > 0 || card.note !== undefined;
  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
      ...(options?.streaming === true ? { streaming_mode: true } : {}),
    },
    header: {
      title: { tag: "plain_text", content: title },
      ...(card.subtitle === undefined ? {} : { subtitle: { tag: "plain_text", content: card.subtitle } }),
      template: CARD_TONE[card.tone],
    },
    body: {
      elements: [
        { tag: "markdown", element_id: "body_md", content: toLarkMd(card.body) },
        ...(hasFooter ? [{ tag: "hr" }] : []),
        ...buttons,
        ...(card.note === undefined ? [] : [{ tag: "markdown", content: `<font color='grey'>${card.note}</font>` }]),
      ],
    },
  };
}

/** 点击卡片按钮时的即时提示语（在 card.action.trigger 响应里同步回给飞书，3 秒内弹出 toast）。 */
function actionToast(act: string): string {
  switch (act) {
    case "study":
      return "正在为你准备讲解…";
    case "study_voice":
      return "正在为你准备语音讲解…";
    case "again":
      return "正在出题…";
    case "stop":
      return "好的，已收起";
    default:
      return "已收到，正在处理…";
  }
}

export type OpusAudio = { readonly bytes: Uint8Array; readonly durationMs: number };

/** 把 DeepSeek TTS 产出的 wav/pcm 异步转成飞书要求的 Ogg Opus，并读出时长（毫秒）。
 *  依赖本机 ffmpeg / ffprobe；全程异步 execFile，不阻塞事件循环。 */
export async function transcodeToOpus(audio: { readonly bytes: Uint8Array; readonly mime: string }): Promise<OpusAudio> {
  const id = randomUUID().slice(0, 8);
  const ext = audio.mime.includes("ogg") || audio.mime.includes("opus") ? "ogg" : "wav";
  const inputPath = join(tmpdir(), `learnloop-tts-${id}.${ext}`);
  const outputPath = join(tmpdir(), `learnloop-tts-${id}.opus.ogg`);
  await writeFile(inputPath, audio.bytes);
  try {
    const opusPath = ext === "ogg" ? inputPath : outputPath;
    if (ext !== "ogg") {
      await execFileAsync("ffmpeg", ["-y", "-i", inputPath, "-c:a", "libopus", "-b:a", "24k", outputPath]);
    }
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      opusPath,
    ]);
    const seconds = Number.parseFloat(stdout.trim());
    const durationMs = Number.isFinite(seconds) && seconds > 0 ? Math.max(1000, Math.round(seconds * 1000)) : 2000;
    const bytes = new Uint8Array(await readFile(opusPath));
    return { bytes, durationMs };
  } finally {
    await rm(inputPath, { force: true }).catch(() => {});
    await rm(outputPath, { force: true }).catch(() => {});
  }
}

/** 飞书这两个错误码是请求里没带 token、或 token 无效：换一个新的再试一次就有救。 */
const TOKEN_ERRORS = new Set([99991661, 99991663]);

export type FeishuChannel = {
  readonly channel: import("./channel.ts").Channel;
  /** 开始收事件；启动时先验一次凭证 */
  start(): void;
  stop(): void;
};

const TOKEN_SKEW_MS = 60_000;
/** 记得住多少次点击（飞书会重推同一次点击） */
const SEEN_CLICKS_LIMIT = 1000;
/** 缓存多少张已发卡片（仅用于在用户点按钮时收起按钮，有界防长跑泄漏） */
const SENT_CARDS_LIMIT = 500;

/** 飞书接口的响应外壳：code 为 0 才算成功。 */
type FeishuResponse = {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  expire?: number;
  data?: { message_id?: string; reaction_id?: string; file_key?: string; card_id?: string };
};

export function createFeishuChannel(
  config: FeishuConfig,
  options: {
    readonly transport?: FeishuTransport;
    readonly domain?: string;
    readonly onLog?: (line: string) => void;
    /** 测试用：替换 ffmpeg/ffprobe 转码 */
    readonly transcode?: (audio: { readonly bytes: Uint8Array; readonly mime: string }) => Promise<OpusAudio>;
  } = {},
): FeishuChannel {
  const transport = options.transport ?? sdkTransport;
  const base = (options.domain ?? "https://open.feishu.cn").replace(/\/$/, "");
  const log = options.onLog ?? (() => {});
  const doFetch = transport.fetch;
  const toOpus = options.transcode ?? transcodeToOpus;

  let inbound: ((msg: import("./channel.ts").InboundMessage) => Promise<void>) | undefined;
  let cached: { value: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  let connection: { close(): void } | undefined;

  /** fetch；网络层失败时带上原因抛出（发件箱会按退避重试，日志里要看得出是哪一类问题）。 */
  async function fetchOrThrow(url: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(url, init);
    } catch (e) {
      throw new Error(`连不上飞书接口：${describeError(e)}`);
    }
  }

  function requestToken(): Promise<string> {
    return (async () => {
      const res = await fetchOrThrow(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
      });
      const data = (await res.json()) as FeishuResponse;
      if (data.code !== 0 || data.tenant_access_token === undefined) {
        // 不回显接口的 msg：取 token 失败的报错可能带着请求参数
        throw new Error(`取 tenant_access_token 失败（code ${data.code ?? res.status}）——核对 LEARNLOOP_FEISHU_APP_ID / _APP_SECRET`);
      }
      cached = { value: data.tenant_access_token, expiresAt: Date.now() + (data.expire ?? 7200) * 1000 - TOKEN_SKEW_MS };
      return cached.value;
    })();
  }

  /** tenant token：缓存到过期前；并发请求共用同一次在途请求。 */
  async function tenantToken(): Promise<string> {
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
    pending ??= requestToken().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  async function call(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    freshToken = false,
  ): Promise<FeishuResponse> {
    if (freshToken) cached = undefined;
    const used = await tenantToken();
    const res = await fetchOrThrow(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${used}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as FeishuResponse;
    if (data.code === 0) return data;
    // token 被提前作废（比如后台重置了 secret）：缓存的那份可能还能「用」两小时，不刷新会一直失败
    if (!freshToken && TOKEN_ERRORS.has(data.code ?? -1)) return call(method, path, body, true);
    throw new Error(`飞书接口 ${data.code}：${data.msg ?? res.status}`);
  }

  /** 上传 Opus 语音文件（file_type=opus + duration 毫秒），返回 file_key。需要 im:resource 或 im:resource:upload 权限。 */
  async function uploadAudio(opus: OpusAudio, freshToken = false): Promise<string> {
    if (freshToken) cached = undefined;
    const form = new FormData();
    form.append("file_type", "opus");
    form.append("file_name", "reply.ogg");
    form.append("duration", String(opus.durationMs));
    form.append("file", new Blob([new Uint8Array(opus.bytes)], { type: "audio/ogg" }), "reply.ogg");
    const res = await fetchOrThrow(`${base}/open-apis/im/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tenantToken()}` },
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as FeishuResponse;
    if (data.code === 0 && typeof data.data?.file_key === "string") return data.data.file_key;
    if (!freshToken && (res.status === 401 || res.status === 403 || TOKEN_ERRORS.has(data.code ?? -1))) {
      return uploadAudio(opus, true);
    }
    throw new Error(`上传语音失败（飞书 ${data.code ?? res.status}：${data.msg ?? ""}）`);
  }

  /** 下载消息附件（语音/文件 type=file，图片 type=image），复用 im:message:readonly 授权与 token 自动刷新。 */
  async function downloadResource(
    messageId: string,
    key: string,
    resourceType: "file" | "image",
    label: string,
    freshToken = false,
  ): Promise<{ bytes: Uint8Array; contentType?: string }> {
    if (freshToken) cached = undefined;
    const res = await fetchOrThrow(
      `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${resourceType}`,
      { headers: { Authorization: `Bearer ${await tenantToken()}` } },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => undefined)) as FeishuResponse | undefined;
      // 401 / 403，或 token 相关的错误码：多半是 token 的事，换一个新的再试一次；别的原因原样报错
      if (!freshToken && (res.status === 401 || res.status === 403 || TOKEN_ERRORS.has(data?.code ?? -1))) {
        return downloadResource(messageId, key, resourceType, label, true);
      }
      throw new Error(`下载${label}失败 ${res.status}${data?.code === undefined ? "" : `（飞书 ${data.code}：${data.msg ?? ""}）`}`);
    }
    const rawCt = res.headers.get("content-type")?.split(";")[0]?.trim();
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      ...(rawCt === undefined || rawCt === "" ? {} : { contentType: rawCt }),
    };
  }

  function detectImageMime(bytes: Uint8Array, contentType?: string): { mimeType: string; ext: string } {
    if (contentType !== undefined && contentType.startsWith("image/")) {
      const ext = contentType === "image/jpeg" ? "jpg" : contentType.slice("image/".length) || "png";
      return { mimeType: contentType, ext };
    }
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return { mimeType: "image/png", ext: "png" };
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { mimeType: "image/jpeg", ext: "jpg" };
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return { mimeType: "image/gif", ext: "gif" };
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return { mimeType: "image/webp", ext: "webp" };
    }
    return { mimeType: "image/png", ext: "png" };
  }

  function handleEvent(event: unknown): void {
    const parsed = parseEvent(event);
    const sender = senderOpenId(event);
    const who = sender === undefined ? "" : `（${sender}）`;
    if (parsed === undefined) {
      // 处理不了的消息类型：单聊里回一句，免得学生对着沉默的机器人等
      const threadKey = unsupportedChat(event);
      if (threadKey !== undefined && allowedOpenId(sender)) {
        void channel
          .send(threadKey, { text: "这种消息我还看不懂，发文字、语音、图片或文件就好。" })
          .catch((e: unknown) => log(`回复失败：${describeError(e)}`));
      }
      return;
    }
    if (!allowedOpenId(sender)) {
      log(`不理 ${parsed.threadKey}${who} 的消息：不是允许的那个人`);
      return;
    }
    if (inbound === undefined) return;
    const deliver = (
      extra: Partial<Pick<import("./channel.ts").InboundMessage, "audio" | "image" | "file">> = {},
      summary?: string,
    ): void => {
      const shown =
        summary ??
        (parsed.kind === "text"
          ? parsed.text.slice(0, 40)
          : parsed.kind === "audio"
            ? "语音"
            : parsed.kind === "image"
              ? "图片"
              : `文件（${parsed.filename}）`);
      log(`← [${parsed.threadKey}]${who} ${shown}`);
      void inbound!({
        id: parsed.messageId,
        threadKey: parsed.threadKey,
        text: parsed.kind === "text" ? parsed.text : "",
        ...extra,
        ...(parsed.home ? { home: true } : {}),
      }).catch((e: unknown) => log(`处理飞书消息出错：${describeError(e)}`));
    };
    if (parsed.kind === "audio") {
      void downloadResource(parsed.messageId, parsed.fileKey, "file", "语音")
        .then(({ bytes }) => deliver({ audio: { bytes, filename: `${parsed.messageId}.ogg` } }))
        .catch((e: unknown) => {
          // 语音没取下来：直接告诉学生，别把一条「没有文字的消息」交给 daemon
          log(`语音下载失败：${describeError(e)}`);
          void channel
            .send(parsed.threadKey, { text: "这段语音没取下来，请再发一次，或者直接打字。" })
            .catch((err: unknown) => log(`发送下载失败提示出错：${describeError(err)}`));
        });
      return;
    }
    if (parsed.kind === "image") {
      void downloadResource(parsed.messageId, parsed.imageKey, "image", "图片")
        .then(({ bytes, contentType }) => {
          const { mimeType, ext } = detectImageMime(bytes, contentType);
          deliver({ image: { bytes, mimeType, filename: `${parsed.messageId}.${ext}` } });
        })
        .catch((e: unknown) => {
          log(`图片下载失败：${describeError(e)}`);
          void channel
            .send(parsed.threadKey, { text: "这张图片没取下来，请再发一次。" })
            .catch((err: unknown) => log(`发送下载失败提示出错：${describeError(err)}`));
        });
      return;
    }
    if (parsed.kind === "file") {
      void downloadResource(parsed.messageId, parsed.fileKey, "file", "文件")
        .then(({ bytes, contentType }) => {
          const guessed = inferMimeType(parsed.filename, "");
          const mimeType =
            contentType !== undefined && contentType !== "application/octet-stream"
              ? contentType
              : guessed !== ""
                ? guessed
                : undefined;
          deliver({
            file: {
              bytes,
              filename: parsed.filename,
              ...(mimeType === undefined ? {} : { mimeType }),
            },
          });
        })
        .catch((e: unknown) => {
          log(`文件下载失败：${describeError(e)}`);
          void channel
            .send(parsed.threadKey, { text: "这个文件没取下来，请再发一次。" })
            .catch((err: unknown) => log(`发送下载失败提示出错：${describeError(err)}`));
        });
      return;
    }
    deliver();
  }

  /** 配了 LEARNLOOP_FEISHU_OPEN_ID 就只理这个人的消息和点击。 */
  function allowedOpenId(openId: string | undefined): boolean {
    return config.allowOpenId === undefined || openId === config.allowOpenId;
  }

  // 发出去的卡片：按钮点回来时把这张卡片的按钮收掉。进程重启或超过上限淘汰后只是不收按钮，功能照常。
  const sentCards = new Map<string, OutboundCard>();
  const seenClicks = new Set<string>();

  function rememberCard(messageId: string, card: OutboundCard): void {
    sentCards.delete(messageId);
    sentCards.set(messageId, card);
    if (sentCards.size > SENT_CARDS_LIMIT) {
      const oldest = sentCards.keys().next().value;
      if (oldest !== undefined) sentCards.delete(oldest);
    }
  }

  function handleAction(event: unknown): Record<string, unknown> | undefined {
    const click = parseCardAction(event);
    if (click === undefined) return undefined;
    const act = click.value.act;
    if (typeof act !== "string" || act === "") return undefined;
    // 飞书会重推同一次点击
    const key = `${click.messageId}:${click.openId ?? ""}:${act}`;
    if (seenClicks.has(key)) return { toast: { type: "info", content: "已经在处理了…" } };
    seenClicks.add(key);
    if (seenClicks.size > SEEN_CLICKS_LIMIT) {
      const oldest = seenClicks.values().next().value;
      if (oldest !== undefined) seenClicks.delete(oldest);
    }
    // 回到发这张卡片的话题上（value 里带着）；老卡片没带的话，就当它在这个单聊里
    const threadKey = typeof click.value.thread === "string" && click.value.thread !== "" ? click.value.thread : `feishu:chat:${click.chatId}`;
    if (!allowedOpenId(click.openId)) {
      log(`不理 ${threadKey}${click.openId === undefined ? "" : `（${click.openId}）`} 的点击：不是允许的那个人`);
      return undefined;
    }
    if (inbound === undefined) return undefined;
    log(`← [${threadKey}] 点了「${act}」`);
    const card = sentCards.get(click.messageId);
    let updatedCard: OutboundCard | undefined;
    if (card !== undefined) {
      sentCards.delete(click.messageId);
      const label = card.actions?.find((a) => a.id === act)?.label.replace(/^[^\p{Script=Han}A-Za-z0-9]+/u, "").trim();
      updatedCard = {
        ...card,
        actions: [],
        note: `已选：${label ?? act}${card.note === undefined ? "" : `\n${card.note}`}`,
      };
    }
    void inbound!({
      id: `card:${key}`,
      threadKey,
      text: "",
      button: { id: act, value: click.value },
      // feishu:chat: 开头的就是与机器人的单聊（群里的顶层消息从来不处理，不会出现别的 chat 话题）
      ...(threadKey.startsWith("feishu:chat:") ? { home: true } : {}),
    }).catch((e: unknown) => log(`处理卡片按钮出错：${describeError(e)}`));
    // 同步返回 toast 与更新后的卡片（收起按钮），用户点完立刻看到反馈
    return {
      toast: { type: "info", content: actionToast(act) },
      ...(updatedCard === undefined ? {} : { card: { type: "raw", data: cardJson(updatedCard, "") } }),
    };
  }

  /** 发送任意类型的飞书消息：
   *  - 群话题（feishu:topic:<root_id>）：用 v1 reply + reply_in_thread: true 收敛在同一话题内
   *  - 单聊（feishu:chat:<chat_id>）：若提供 replyTo（om_...），直接引用回复该消息（单聊不支持 reply_in_thread）
   *  - 否则按 chat_id 常规发送 */
  async function sendPayload(threadKey: string, msg_type: string, content: string, replyTo?: string): Promise<FeishuResponse> {
    const topic = /^feishu:topic:(.+)$/.exec(threadKey);
    if (topic !== null) {
      return call("POST", `/open-apis/im/v1/messages/${encodeURIComponent(topic[1]!)}/reply`, {
        msg_type,
        content,
        reply_in_thread: true,
      });
    }
    if (replyTo !== undefined && replyTo.startsWith("om_")) {
      return call("POST", `/open-apis/im/v1/messages/${encodeURIComponent(replyTo)}/reply`, {
        msg_type,
        content,
      });
    }
    return call("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
      receive_id: chatIdOf(threadKey),
      msg_type,
      content,
    });
  }

  /** CardKit 2.0 流式更新节流间隔（毫秒）：控制在 ~4 次/秒以内，兼顾顺滑与限流。 */
  const STREAM_THROTTLE_MS = 250;

  const channel: import("./channel.ts").Channel = {
    name: "feishu",
    send: async (threadKey, msg) => {
      // 带卡片就发交互卡片（按钮点回来时按 value 分派）；否则发文字
      const card = msg.card;
      const content = JSON.stringify(card === undefined ? { text: msg.text } : cardJson(card, threadKey));
      const msg_type = card === undefined ? "text" : "interactive";
      const sent = await sendPayload(threadKey, msg_type, content, msg.replyTo);
      const messageId = sent.data?.message_id;
      if (card !== undefined && typeof messageId === "string") rememberCard(messageId, card);
    },
    sendAudio: async (threadKey, audio) => {
      const opus = await toOpus(audio);
      const file_key = await uploadAudio(opus);
      await sendPayload(threadKey, "audio", JSON.stringify({ file_key }));
    },
    typing: async (messageId) => {
      // 卡片回调等合成 id 不是消息 id，跳过表情回复
      if (!messageId.startsWith("om_")) return async () => {};
      try {
        const res = await call("POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
          reaction_type: { emoji_type: "Typing" },
        });
        const reactionId = res.data?.reaction_id;
        if (typeof reactionId !== "string" || reactionId === "") return async () => {};
        return async () => {
          await call(
            "DELETE",
            `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
          ).catch(() => {});
        };
      } catch (e) {
        log(`贴敲键盘表情失败（不影响回复）：${describeError(e)}`);
        return async () => {};
      }
    },
    startStream: async (threadKey, initialCard, replyTo) => {
      let cardId: string;
      let messageId: string | undefined;
      try {
        const created = await call("POST", "/open-apis/cardkit/v1/cards", {
          type: "card_json",
          data: JSON.stringify(cardJson(initialCard, threadKey, { streaming: true })),
        });
        if (typeof created.data?.card_id !== "string" || created.data.card_id === "") {
          throw new Error("创建流式卡片未返回 card_id");
        }
        cardId = created.data.card_id;
        const sent = await sendPayload(
          threadKey,
          "interactive",
          JSON.stringify({ type: "card", data: { card_id: cardId } }),
          replyTo,
        );
        messageId = sent.data?.message_id;
      } catch (e) {
        log(`开启流式卡片失败，回退普通卡片（若报权限错请开通 cardkit:card:write）：${describeError(e)}`);
        return undefined;
      }

      let seq = 0;
      let chain: Promise<void> = Promise.resolve();
      let lastSentAt = 0;
      let latestContent = initialCard.body;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let closed = false;

      const pushContent = (content: string): Promise<void> => {
        const run = chain
          .then(async () => {
            if (closed) return;
            seq += 1;
            await call("PUT", `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/body_md/content`, {
              content: toLarkMd(content),
              sequence: seq,
              uuid: randomUUID(),
            });
            lastSentAt = Date.now();
          })
          .catch((e: unknown) => {
            log(`流式更新正文失败：${describeError(e)}`);
          });
        chain = run;
        return run;
      };

      const replaceCard = (finalCard: OutboundCard): Promise<void> => {
        closed = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const run = chain
          .then(async () => {
            seq += 1;
            await call("PUT", `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, {
              card: {
                type: "card_json",
                data: JSON.stringify(cardJson(finalCard, threadKey, { streaming: false })),
              },
              sequence: seq,
              uuid: randomUUID(),
            });
            if (typeof messageId === "string") rememberCard(messageId, finalCard);
          })
          .catch((e: unknown) => {
            log(`收尾流式卡片失败：${describeError(e)}`);
          });
        chain = run;
        return run;
      };

      return {
        update: async (content: string) => {
          if (closed || content === latestContent) return;
          latestContent = content;
          const elapsed = Date.now() - lastSentAt;
          if (elapsed >= STREAM_THROTTLE_MS) {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            await pushContent(latestContent);
          } else if (timer === undefined) {
            timer = setTimeout(() => {
              timer = undefined;
              void pushContent(latestContent);
            }, STREAM_THROTTLE_MS - elapsed);
          }
        },
        finish: (finalCard) => replaceCard(finalCard),
        abort: (fallbackText) =>
          replaceCard({
            ...initialCard,
            tone: "warn",
            body: fallbackText ?? "生成中断，请稍后重试。",
            actions: [],
          }),
      };
    },
    onMessage: (handler) => {
      inbound = handler;
    },
  };

  return {
    channel,
    start: () => {
      // 启动时先验一次凭证：app_id / secret 不对要立刻说出来，而不是等第一条回复发不出去
      void tenantToken()
        .then(() => log("飞书凭证可用"))
        .catch((e: unknown) => log(`飞书凭证校验失败：${describeError(e)}——发第一条消息时会再试`));
      connection = transport.listen(
        config,
        handleEvent,
        handleAction,
        (e) => log(`飞书长连接出错：${e.message}`),
        () => log("已连上飞书长连接，等待消息"),
      );
    },
    stop: () => {
      connection?.close();
      connection = undefined;
    },
  };
}

/** feishu:chat:<chat_id> → <chat_id>；别的话题 key 发不出去。 */
function chatIdOf(threadKey: string): string {
  const chat = /^feishu:chat:(.+)$/.exec(threadKey);
  if (chat === null) throw new Error(`不认识的话题 ${threadKey}`);
  return chat[1]!;
}
