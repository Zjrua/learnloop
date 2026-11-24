/** 飞书通道：碎片学习的主战场——手机上发一句话或一段语音，就能完成一道检验。
 *
 * 分两层，都可在测试里替换：
 *  - 长连接（收事件）用飞书官方 SDK 的 WSClient，不需要公网回调地址；
 *  - 发消息 / 回话题 / 取 token / 下载语音，直接走开放平台的 HTTP 接口。
 *
 * 话题 key 的约定：单聊是 feishu:chat:<chat_id>，话题（root_id）是 feishu:topic:<root_id>。
 * 主动触达发到哪里：配置了 LEARNLOOP_FEISHU_CHAT_ID 就发到那个单聊；没配的话，学生第一次在单聊里
 * 发来消息时，daemon 记住那个会话。群里的顶层消息不处理——那多半不是对助手说的，更不能当成某道题的回答。
 *
 * 谁算「学生」：默认谁能给机器人发消息谁就是——这是单人工具。机器人能被谁看到由应用的可控范围决定；
 * 想再加一道保险，配 LEARNLOOP_FEISHU_OPEN_ID，别人的消息一律不理。
 *
 * ⚠️ 这一层需要凭证才能端到端验证：逻辑有单测覆盖，SDK 调用有类型检查，真实收发见 docs/usage.md「飞书通道」。 */

import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";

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
  /** 建立长连接；每收到一个事件就调用 handler */
  listen(
    config: FeishuConfig,
    handler: (event: unknown) => void,
    onError: (error: Error) => void,
    onConnected: () => void,
  ): { close(): void };
  fetch: typeof fetch;
};

const sdkTransport: FeishuTransport = {
  listen: (config, handler, onError, onConnected) => {
    const dispatcher = new EventDispatcher({
      ...(config.encryptKey === undefined ? {} : { encryptKey: config.encryptKey }),
      ...(config.verificationToken === undefined ? {} : { verificationToken: config.verificationToken }),
    });
    dispatcher.register({
      "im.message.receive_v1": async (data) => {
        handler(data);
      },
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
  | { readonly kind: "audio"; readonly threadKey: string; readonly messageId: string; readonly fileKey: string; readonly home: boolean };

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

/** 把一条 im.message.receive_v1 事件判成「文字」「语音」或「不处理」。纯函数。
 *  home = 这是学生与机器人的单聊：主动触达可以发到这里。 */
export function parseEvent(event: unknown): ParsedEvent | undefined {
  if (!isUserMessage(event)) return undefined;
  const m = event.message;
  const inTopic = typeof m.root_id === "string" && m.root_id !== "";
  if (m.chat_type !== "p2p" && !inTopic) return undefined;
  const threadKey = inTopic ? `feishu:topic:${m.root_id}` : `feishu:chat:${m.chat_id}`;
  const home = m.chat_type === "p2p";

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(m.content) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (m.message_type === "audio") {
    return typeof body.file_key === "string"
      ? { kind: "audio", threadKey, messageId: m.message_id, fileKey: body.file_key, home }
      : undefined;
  }
  if (m.message_type !== "text" || typeof body.text !== "string") return undefined;
  // @某人 在 content 里是 @_user_N 占位符，对助手没有意义
  const text = body.text.replace(/@_user_\d+/g, "").trim();
  return text === "" ? undefined : { kind: "text", threadKey, messageId: m.message_id, text, home };
}

/** 单聊里发来的、我们处理不了的消息类型（图片、文件、表情……）：回一句话，别让学生对着沉默的机器人等。 */
function unsupportedChat(event: unknown): string | undefined {
  if (!isUserMessage(event)) return undefined;
  const m = event.message;
  const inTopic = typeof m.root_id === "string" && m.root_id !== "";
  if (inTopic || m.chat_type !== "p2p") return undefined;
  if (m.message_type === "text" || m.message_type === "audio") return undefined;
  return `feishu:chat:${m.chat_id}`;
}

/** 错误的说明。Node 的 fetch 在网络层失败时只有一句「fetch failed」，真正的原因（连接被重置、DNS…）在 cause 里。 */
export function describeError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const cause = e instanceof Error ? (e.cause as { code?: string; message?: string } | undefined) : undefined;
  if (cause === undefined || cause === null) return message;
  const detail = cause.code ?? cause.message;
  return detail === undefined ? message : `${message}（${detail}）`;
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

/** 飞书接口的响应外壳：code 为 0 才算成功。 */
type FeishuResponse = { code?: number; msg?: string; tenant_access_token?: string; expire?: number };

export function createFeishuChannel(
  config: FeishuConfig,
  options: { readonly transport?: FeishuTransport; readonly domain?: string; readonly onLog?: (line: string) => void } = {},
): FeishuChannel {
  const transport = options.transport ?? sdkTransport;
  const base = (options.domain ?? "https://open.feishu.cn").replace(/\/$/, "");
  const log = options.onLog ?? (() => {});
  const doFetch = transport.fetch;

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

  async function call(method: "GET" | "POST", path: string, body?: unknown, freshToken = false): Promise<FeishuResponse> {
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

  /** 下载消息里的语音。文件名只是给转写服务一个像样的扩展名；服务端按内容判断格式。 */
  async function download(messageId: string, fileKey: string, freshToken = false): Promise<{ bytes: Uint8Array; filename: string }> {
    if (freshToken) cached = undefined;
    const res = await fetchOrThrow(
      `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=file`,
      { headers: { Authorization: `Bearer ${await tenantToken()}` } },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => undefined)) as FeishuResponse | undefined;
      // 401 / 403，或 token 相关的错误码：多半是 token 的事，换一个新的再试一次；别的原因原样报错
      if (!freshToken && (res.status === 401 || res.status === 403 || TOKEN_ERRORS.has(data?.code ?? -1))) {
        return download(messageId, fileKey, true);
      }
      throw new Error(`下载语音失败 ${res.status}${data?.code === undefined ? "" : `（飞书 ${data.code}：${data.msg ?? ""}）`}`);
    }
    return { bytes: new Uint8Array(await res.arrayBuffer()), filename: `${messageId}.ogg` };
  }

  function handleEvent(event: unknown): void {
    const parsed = parseEvent(event);
    const sender = senderOpenId(event);
    const who = sender === undefined ? "" : `（${sender}）`;
    if (parsed === undefined) {
      // 处理不了的消息类型：单聊里回一句，免得学生对着沉默的机器人等
      const threadKey = unsupportedChat(event);
      if (threadKey !== undefined && allowed(event)) {
        void channel
          .send(threadKey, { text: "这种消息我还看不懂，发文字或语音就好。" })
          .catch((e: unknown) => log(`回复失败：${describeError(e)}`));
      }
      return;
    }
    if (!allowed(event)) {
      log(`不理 ${parsed.threadKey}${who} 的消息：不是允许的那个人`);
      return;
    }
    if (inbound === undefined) return;
    const deliver = (audio?: { bytes: Uint8Array; filename: string }): void => {
      log(`← [${parsed.threadKey}]${who} ${parsed.kind === "audio" ? "语音" : parsed.text.slice(0, 40)}`);
      void inbound!({
        id: parsed.messageId,
        threadKey: parsed.threadKey,
        text: parsed.kind === "text" ? parsed.text : "",
        ...(audio === undefined ? {} : { audio }),
        ...(parsed.home ? { home: true } : {}),
      }).catch((e: unknown) => log(`处理飞书消息出错：${describeError(e)}`));
    };
    if (parsed.kind === "audio") {
      void download(parsed.messageId, parsed.fileKey)
        .then((audio) => deliver(audio))
        .catch((e: unknown) => {
          // 语音没取下来：直接告诉学生，别把一条「没有文字的消息」交给 daemon
          log(`语音下载失败：${describeError(e)}`);
          void channel
            .send(parsed.threadKey, { text: "这段语音没取下来，请再发一次，或者直接打字。" })
            .catch(() => {});
        });
      return;
    }
    deliver();
  }

  /** 配了 LEARNLOOP_FEISHU_OPEN_ID 就只理这个人的消息。 */
  function allowed(event: unknown): boolean {
    return config.allowOpenId === undefined || senderOpenId(event) === config.allowOpenId;
  }

  const channel: import("./channel.ts").Channel = {
    name: "feishu",
    send: async (threadKey, msg) => {
      const content = JSON.stringify({ text: msg.text });
      const topic = /^feishu:topic:(.+)$/.exec(threadKey);
      if (topic !== null) {
        // 回到同一个话题里：问题与回答挨在一起
        await call("POST", `/open-apis/im/v2/messages/${encodeURIComponent(topic[1]!)}/reply`, {
          msg_type: "text",
          content,
          reply_in_thread: true,
        });
        return;
      }
      const chat = /^feishu:chat:(.+)$/.exec(threadKey);
      if (chat !== null) {
        await call("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
          receive_id: chat[1],
          msg_type: "text",
          content,
        });
        return;
      }
      throw new Error(`不认识的话题 ${threadKey}`);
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
