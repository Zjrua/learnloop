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

import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { OutboundCard } from "@learnloop/durable";
import { describeError } from "./errors.ts";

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

/** 一段语音从下载到交给 daemon 最多等多久（等 token、下载、读响应体都算在内）。
 *  超时按「没取下来」处理：告诉学生再说一次，题继续等——一个卡住的下载不能一直占着这个话题的队。 */
export const VOICE_DOWNLOAD_TIMEOUT_MS = 60_000;

/** 取 tenant_access_token 的请求最多等多久。请求悬挂（连不上也不报错）时不能让 pending 永不清除、
 *  之后所有发送都卡死：到点掐断在途的请求，下一次发送重新取。 */
export const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

/** 适配器依赖的外部能力。默认实现：SDK 长连接 + 全局 fetch。 */
export type FeishuTransport = {
  /** 建立长连接；每收到一条消息事件就调用 handler，每收到一次卡片回调就调用 onAction */
  listen(
    config: FeishuConfig,
    handler: (event: unknown) => void,
    onAction: (event: unknown) => void,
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
      // 卡片按钮的回调走同一条长连接（SDK 自己的 Channel 模块也是这么注册的）
      "card.action.trigger": async (data: unknown) => {
        onAction(data);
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
function unsupportedChat(event: unknown): { readonly threadKey: string; readonly messageId: string } | undefined {
  if (!isUserMessage(event)) return undefined;
  const m = event.message;
  const inTopic = typeof m.root_id === "string" && m.root_id !== "";
  if (inTopic || m.chat_type !== "p2p") return undefined;
  if (m.message_type === "text" || m.message_type === "audio") return undefined;
  return { threadKey: `feishu:chat:${m.chat_id}`, messageId: m.message_id };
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

const CARD_TONE = { pass: "green", fail: "orange", warn: "grey", neutral: "wathet" } as const;
/** 卡片标题的上限：再长会被飞书截断，不如自己截得体面。 */
const TITLE_MAX = 40;

/** lark_md 不认代码围栏和标题：围栏行去掉（代码留着），标题加粗。列表项照原样留着（渲染成带「-」「1.」的普通行）。 */
export function toLarkMd(body: string): string {
  return body
    .replace(/^[ \t]*```[^\n]*$/gm, "")
    .replace(/^#{1,6}[ \t]+(.+)$/gm, "**$1**")
    .replace(/\n{3,}/g, "\n\n");
}

/** 把 learnloop 的卡片渲染成飞书卡片（JSON 1.0 结构）。按钮的 value 里带着分派要用的三样东西：
 *  act（哪个按钮）、thread（回到哪个话题）、atom（说的是哪个知识点）。纯函数。 */
export function cardJson(card: OutboundCard, threadKey: string): Record<string, unknown> {
  const title = card.title.length > TITLE_MAX ? `${card.title.slice(0, TITLE_MAX)}…` : card.title;
  const buttons = (card.actions ?? []).map((a) => ({
    tag: "button",
    text: { tag: "plain_text", content: a.label },
    type: a.primary === true ? "primary" : "default",
    value: { act: a.id, thread: threadKey, ...(card.atomId === undefined ? {} : { atom: card.atomId }) },
  }));
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template: CARD_TONE[card.tone] },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: toLarkMd(card.body) } },
      ...(buttons.length === 0 ? [] : [{ tag: "action", actions: buttons }]),
      ...(card.note === undefined ? [] : [{ tag: "note", elements: [{ tag: "plain_text", content: card.note }] }]),
    ],
  };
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

/** 飞书接口的响应外壳：code 为 0 才算成功。 */
type FeishuResponse = { code?: number; msg?: string; tenant_access_token?: string; expire?: number; data?: { message_id?: string } };

export function createFeishuChannel(
  config: FeishuConfig,
  options: {
    readonly transport?: FeishuTransport;
    readonly domain?: string;
    readonly onLog?: (line: string) => void;
    /** 语音下载链的截止时间（毫秒），默认 VOICE_DOWNLOAD_TIMEOUT_MS */
    readonly voiceDownloadTimeoutMs?: number;
    /** 取 token 请求的截止时间（毫秒），默认 TOKEN_REQUEST_TIMEOUT_MS */
    readonly tokenTimeoutMs?: number;
  } = {},
): FeishuChannel {
  const transport = options.transport ?? sdkTransport;
  const base = (options.domain ?? "https://open.feishu.cn").replace(/\/$/, "");
  const log = options.onLog ?? (() => {});
  const doFetch = transport.fetch;
  const voiceDownloadTimeoutMs = options.voiceDownloadTimeoutMs ?? VOICE_DOWNLOAD_TIMEOUT_MS;
  const tokenTimeoutMs = options.tokenTimeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;

  let inbound: ((msg: import("./channel.ts").InboundMessage) => Promise<void>) | undefined;
  let cached: { value: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  let connection: { close(): void } | undefined;

  /** fetch；网络层失败时带上原因抛出（发件箱会按退避重试，日志里要看得出是哪一类问题）。 */
  async function fetchOrThrow(url: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(url, init);
    } catch (e) {
      // 是我们自己掐断的（下载超时）：原因就是超时，别再说成「连不上」
      if (init.signal?.aborted === true) throw e;
      throw new Error(`连不上飞书接口：${describeError(e)}`);
    }
  }

  function requestToken(): Promise<string> {
    return (async () => {
      // 和 fetchVoice 同一招：到点两手一起做——掐断在途的请求，同时让等它的一方按超时走。
      // 超时是 reject，tenantToken 的 finally 照样清 pending，下一次发送重新取。
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        const res = await Promise.race([
          fetchOrThrow(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
            signal: controller.signal,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const timeout = new Error(`取 tenant_access_token 超时（${tokenTimeoutMs} 毫秒内没返回）`);
              controller.abort(timeout);
              reject(timeout);
            }, tokenTimeoutMs);
            // 这个定时器不撑着进程
            timer.unref?.();
          }),
        ]);
        const data = (await res.json()) as FeishuResponse;
        if (data.code !== 0 || data.tenant_access_token === undefined) {
          // 不回显接口的 msg：取 token 失败的报错可能带着请求参数
          throw new Error(`取 tenant_access_token 失败（code ${data.code ?? res.status}）——核对 LEARNLOOP_FEISHU_APP_ID / _APP_SECRET`);
        }
        cached = { value: data.tenant_access_token, expiresAt: Date.now() + (data.expire ?? 7200) * 1000 - TOKEN_SKEW_MS };
        return cached.value;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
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

  async function call(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, freshToken = false): Promise<FeishuResponse> {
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
  async function download(
    messageId: string,
    fileKey: string,
    freshToken = false,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; filename: string }> {
    if (freshToken) cached = undefined;
    const res = await fetchOrThrow(
      `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=file`,
      { headers: { Authorization: `Bearer ${await tenantToken()}` }, ...(signal === undefined ? {} : { signal }) },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => undefined)) as FeishuResponse | undefined;
      // 401 / 403，或 token 相关的错误码：多半是 token 的事，换一个新的再试一次；别的原因原样报错
      if (!freshToken && (res.status === 401 || res.status === 403 || TOKEN_ERRORS.has(data?.code ?? -1))) {
        return download(messageId, fileKey, true, signal);
      }
      throw new Error(`下载语音失败 ${res.status}${data?.code === undefined ? "" : `（飞书 ${data.code}：${data.msg ?? ""}）`}`);
    }
    return { bytes: new Uint8Array(await res.arrayBuffer()), filename: `${messageId}.ogg` };
  }

  /** 取一条语音，整条链带截止时间（等 token、下载、读响应体都算在内）。到点了两手一起做：掐断在途的
   *  下载，同时让等它的那一方按超时走——所以哪怕卡在取 token 上，也不会一直等下去。 */
  async function fetchVoice(messageId: string, fileKey: string): Promise<{ bytes: Uint8Array; filename: string }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        download(messageId, fileKey, false, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeout = new Error(`下载语音超时（${voiceDownloadTimeoutMs} 毫秒内没取到）`);
            controller.abort(timeout);
            reject(timeout);
          }, voiceDownloadTimeoutMs);
          // 这个定时器不撑着进程
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 入站按话题排队：同一个话题里的文字、语音、按钮点击按到达顺序交给 daemon（语音要等下载完才轮到它）；
   *  不同话题各排各的队，互不等待——一个话题的语音卡在下载上，不挡别的话题。
   *  只保证「调用 inbound() 的顺序」与到达一致（daemon 那头对处理本身仍是串行的）。 */
  const inboundOrder = new Map<string, Promise<void>>();

  /** 把一件事排到某个话题的队尾。这一队排空之后把队从表里拿掉，话题再多也不会越攒越多。 */
  function enqueue(threadKey: string, task: () => void | Promise<void>): void {
    const run = (inboundOrder.get(threadKey) ?? Promise.resolve())
      .then(task)
      .catch((e: unknown) => {
        log(`处理飞书消息出错：${describeError(e)}`);
      });
    inboundOrder.set(threadKey, run);
    void run.then(() => {
      if (inboundOrder.get(threadKey) === run) inboundOrder.delete(threadKey);
    });
  }

  function handleEvent(event: unknown): void {
    const parsed = parseEvent(event);
    const sender = senderOpenId(event);
    const who = sender === undefined ? "" : `（${sender}）`;
    if (parsed === undefined) {
      // 处理不了的消息类型：单聊里回一句，免得学生对着沉默的机器人等。uuid 从事件的 message_id 派生：
      // 飞书重推同一条事件时，重发的提示带同一个 uuid，不重复落地
      const unsupported = unsupportedChat(event);
      if (unsupported !== undefined && allowedOpenId(sender)) {
        void channel
          .send(unsupported.threadKey, { text: "这种消息我还看不懂，发文字或语音就好。", id: `unsupported:${unsupported.messageId}` })
          .catch((e: unknown) => log(`回复失败：${describeError(e)}`));
      }
      return;
    }
    if (!allowedOpenId(sender)) {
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
      // 语音占住自己的位子：下载完在原位投递；下载失败（或超时）也在原位回复学生，别把空消息交给 daemon
      enqueue(parsed.threadKey, async () => {
        try {
          deliver(await fetchVoice(parsed.messageId, parsed.fileKey));
        } catch (e: unknown) {
          log(`语音下载失败：${describeError(e)}`);
          // 提示带稳定 uuid：飞书重推同一条语音事件（下载还是失败）时，重发的提示不重复落地
          void channel
            .send(parsed.threadKey, { text: "这段语音没取下来，请再发一次，或者直接打字。", id: `voice-failed:${parsed.messageId}` })
            .catch(() => {});
        }
      });
      return;
    }
    // 文字排在这个话题里前面那些位子之后：还有语音没投出去（下载没完成），文字不会被先投递
    enqueue(parsed.threadKey, () => {
      deliver();
    });
  }

  /** 配了 LEARNLOOP_FEISHU_OPEN_ID 就只理这个人的消息和点击。 */
  function allowedOpenId(openId: string | undefined): boolean {
    return config.allowOpenId === undefined || openId === config.allowOpenId;
  }

  // 发出去的卡片：按钮点回来时把这张卡片的按钮收掉。进程重启后就找不到了——那时只是不收按钮，功能照常。
  const sentCards = new Map<string, OutboundCard>();
  const seenClicks = new Set<string>();

  function handleAction(event: unknown): void {
    const click = parseCardAction(event);
    if (click === undefined) return;
    const act = click.value.act;
    if (typeof act !== "string" || act === "") return;
    // 飞书会重推同一次点击
    const key = `${click.messageId}:${click.openId ?? ""}:${act}`;
    if (seenClicks.has(key)) return;
    seenClicks.add(key);
    if (seenClicks.size > SEEN_CLICKS_LIMIT) seenClicks.clear();
    // 回到发这张卡片的话题上（value 里带着）；老卡片没带的话，就当它在这个单聊里
    const threadKey = typeof click.value.thread === "string" && click.value.thread !== "" ? click.value.thread : `feishu:chat:${click.chatId}`;
    if (!allowedOpenId(click.openId)) {
      log(`不理 ${threadKey}${click.openId === undefined ? "" : `（${click.openId}）`} 的点击：不是允许的那个人`);
      return;
    }
    if (inbound === undefined) return;
    log(`← [${threadKey}] 点了「${act}」`);
    const card = sentCards.get(click.messageId);
    if (card !== undefined) {
      sentCards.delete(click.messageId);
      const label = card.actions?.find((a) => a.id === act)?.label.replace(/^[^\p{Script=Han}A-Za-z0-9]+/u, "");
      void updateCard(click.messageId, {
        ...card,
        actions: [],
        note: `已选：${label ?? act}${card.note === undefined ? "" : `\n${card.note}`}`,
      }).catch((e: unknown) => log(`更新卡片失败：${describeError(e)}`));
    }
    // 和文字、语音排同一条队：这个话题里前面还有语音没下载完的话，点击排在它后面
    enqueue(threadKey, () => {
      // 只排到调用时点（与文字的 deliver 一致）：handler 卡住不挡同话题后面排进来的消息
      void inbound!({
        id: `card:${key}`,
        threadKey,
        text: "",
        button: { id: act, value: click.value },
        // feishu:chat: 开头的就是与机器人的单聊（群里的顶层消息从来不处理，不会出现别的 chat 话题）
        ...(threadKey.startsWith("feishu:chat:") ? { home: true } : {}),
      }).catch((e: unknown) => log(`处理飞书消息出错：${describeError(e)}`));
    });
  }

  /** 更新一张已发出的卡片（点过之后收掉按钮）。 */
  function updateCard(messageId: string, card: OutboundCard): Promise<FeishuResponse> {
    return call("PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(cardJson(card, "")) });
  }

  const channel: import("./channel.ts").Channel = {
    name: "feishu",
    send: async (threadKey, msg) => {
      // 带卡片就发交互卡片（按钮点回来时按 value 分派）；否则发文字
      const card = msg.card;
      const content = JSON.stringify(card === undefined ? { text: msg.text } : cardJson(card, threadKey));
      const msg_type = card === undefined ? "text" : "interactive";
      const topic = /^feishu:topic:(.+)$/.exec(threadKey);
      // uuid = 发送幂等键：投递超时后 daemon 会按失败重试，同一个 uuid 重发不会重复落地
      const sent =
        topic !== null
          ? // 回到同一个话题里：问题与回答挨在一起
            await call("POST", `/open-apis/im/v2/messages/${encodeURIComponent(topic[1]!)}/reply`, {
              msg_type,
              content,
              reply_in_thread: true,
              ...(msg.id === undefined ? {} : { uuid: msg.id }),
            })
          : await call("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", {
              receive_id: chatIdOf(threadKey),
              msg_type,
              content,
              ...(msg.id === undefined ? {} : { uuid: msg.id }),
            });
      const messageId = sent.data?.message_id;
      if (card !== undefined && typeof messageId === "string") sentCards.set(messageId, card);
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
