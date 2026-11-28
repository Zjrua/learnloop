import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboundCard } from "@learnloop/durable";
import type { FeishuChannel } from "../src/feishu.ts";
import type { InboundMessage } from "../src/channel.ts";
import { describeError } from "../src/errors.ts";
import { cardJson, createFeishuChannel, loadFeishuConfig, parseCardAction, parseEvent } from "../src/feishu.ts";

const CONFIG = { appId: "cli_x", appSecret: "sec", defaultChatId: "oc_chat" };

const event = (message: Record<string, unknown>, senderType = "user", openId?: string) => ({
  sender: { sender_type: senderType, ...(openId === undefined ? {} : { sender_id: { open_id: openId } }) },
  message,
});
/** 单聊里、某个用户（openId）发来的一条消息 */
const p2p = (message: Record<string, unknown>, openId?: string) => event({ chat_id: "oc_1", chat_type: "p2p", ...message }, "user", openId);
const textMsg = (message_id: string, text = "来一题") => ({ message_id, message_type: "text", content: JSON.stringify({ text }) });
const imageMsg = (message_id: string, extra: Record<string, unknown> = {}) => ({ message_id, message_type: "image", content: JSON.stringify({ image_key: "img_v3_1" }), ...extra });
const fileMsg = (message_id: string, file_name = "paper.pdf", extra: Record<string, unknown> = {}) => ({
  message_id,
  message_type: "file",
  content: JSON.stringify({ file_key: "file_v3_1", file_name }),
  ...extra,
});
const stickerMsg = (message_id: string, extra: Record<string, unknown> = {}) => ({ message_id, message_type: "sticker", content: JSON.stringify({ file_key: "stk" }), ...extra });
const audioMsg = (message_id: string) => ({ message_id, message_type: "audio", content: JSON.stringify({ file_key: "file_vo" }) });
const SEND = "POST https://feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id";
/** 一张判分结果卡片（没答上来那种） */
const CARD: OutboundCard = {
  title: "💡 这次没答对——没关系，看看差在哪",
  tone: "fail",
  body: "你说的流程方向是对的；差在……",
  atomId: "ka/due-a",
  actions: [
    { id: "study", label: "📖 看讲解", primary: true },
    { id: "again", label: "🔁 再试一次" },
  ],
  note: "回「讲解」我把这块给你讲讲",
};
/** card.action.trigger 回调的事件体：SDK 把它原样交给处理器 */
const cardClick = (value: Record<string, unknown>, openId = "ou_me", messageId = "om_card") => ({
  operator: { open_id: openId, tenant_key: "t" },
  action: { value, tag: "button" },
  context: { open_message_id: messageId, open_chat_id: "oc_1" },
  token: "tok",
});
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("cardJson（learnloop 的卡片 → 飞书卡片 JSON 2.0）", () => {
  it("schema 2.0：标题按结果配色；正文用 markdown；按钮用 behaviors[callback] 横排；脚注灰色展示", () => {
    const json = cardJson(CARD, "feishu:chat:oc_1") as {
      schema: string;
      header: unknown;
      body: { elements: Record<string, unknown>[] };
    };
    expect(json.schema).toBe("2.0");
    expect(json.header).toEqual({ title: { tag: "plain_text", content: CARD.title }, template: "orange" });
    expect(json.body.elements[0]).toEqual({ tag: "markdown", element_id: "body_md", content: CARD.body });
    expect(json.body.elements[1]).toEqual({ tag: "hr" });
    expect(json.body.elements[2]).toEqual({
      tag: "button",
      text: { tag: "plain_text", content: "📖 看讲解" },
      type: "primary",
      width: "fill",
      behaviors: [{ type: "callback", value: { act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" } }],
    });
    expect(json.body.elements[3]).toEqual({
      tag: "button",
      text: { tag: "plain_text", content: "🔁 再试一次" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "callback", value: { act: "again", thread: "feishu:chat:oc_1", atom: "ka/due-a" } }],
    });
    expect(json.body.elements[4]).toEqual({ tag: "markdown", content: `<font color='grey'>${CARD.note}</font>` });
  });

  it("通过是绿的；没按钮、没脚注就只有正文；标题太长自己先截", () => {
    const pass = cardJson({ title: "✅ 答对了", tone: "pass", body: "很好" }, "feishu:topic:root_9") as {
      header: { template: string };
      body: { elements: unknown[] };
    };
    expect(pass.header.template).toBe("green");
    expect(pass.body.elements).toHaveLength(1);
    const long = cardJson({ title: "长".repeat(60), tone: "neutral", body: "b" }, "feishu:chat:oc_1") as {
      header: { title: { content: string } };
    };
    expect(long.header.title.content).toBe(`${"长".repeat(40)}…`);
  });

  it("讲解里的代码围栏、行内代码与标题在卡片 2.0 markdown 里原样保留", () => {
    const body = "## 核心思想\n\n一次 `tool_calls` 往返。\n\n```json\n{\"name\": \"search\"}\n```\n\n1. **第一步**\n2. 第二步";
    const json = cardJson({ title: "📖 函数调用", tone: "neutral", body }, "feishu:chat:oc_1") as {
      body: { elements: { content: string }[] };
    };
    expect(json.body.elements[0]?.content).toBe(body);
  });
});

describe("parseCardAction（卡片回调）", () => {
  it("取出被点的卡片、会话、点的人、按钮随身带的参数；也认整个事件包着传进来的形态", () => {
    expect(parseCardAction(cardClick({ act: "study", atom: "ka/a" }))).toEqual({
      messageId: "om_card",
      chatId: "oc_1",
      openId: "ou_me",
      value: { act: "study", atom: "ka/a" },
    });
    expect(
      parseCardAction({
        schema: "2.0",
        header: { event_type: "card.action.trigger" },
        event: { operator: { open_id: "ou_x" }, action: { value: { act: "again" } }, context: { open_message_id: "om_1", open_chat_id: "oc_9" } },
      }),
    ).toEqual({ messageId: "om_1", chatId: "oc_9", openId: "ou_x", value: { act: "again" } });
  });

  it("不是按钮点击、认不出是哪张卡片、按钮没带参数：分别对待", () => {
    expect(parseCardAction(null)).toBeUndefined();
    expect(parseCardAction({ operator: { open_id: "ou_me" }, action: { value: {} } })).toBeUndefined();
    // 按钮（或旧卡片）没带参数：算一次点击，参数是空的
    expect(parseCardAction(cardClick(undefined as never))).toMatchObject({ value: {} });
  });
});

describe("loadFeishuConfig", () => {
  it("缺 app_id 或 secret 都不开", () => {
    expect(loadFeishuConfig({})).toBeUndefined();
    expect(loadFeishuConfig({ LEARNLOOP_FEISHU_APP_ID: "a" })).toBeUndefined();
    expect(loadFeishuConfig({ LEARNLOOP_FEISHU_APP_SECRET: "s" })).toBeUndefined();
  });

  it("chat_id 与 open_id 是可选的；可选项没配就不带这个字段", () => {
    const required = { LEARNLOOP_FEISHU_APP_ID: "a", LEARNLOOP_FEISHU_APP_SECRET: "s" };
    expect(loadFeishuConfig(required)).toEqual({ appId: "a", appSecret: "s" });
    expect(loadFeishuConfig({ ...required, LEARNLOOP_FEISHU_CHAT_ID: "c" })).toEqual({ appId: "a", appSecret: "s", defaultChatId: "c" });
    expect(loadFeishuConfig({ ...required, LEARNLOOP_FEISHU_OPEN_ID: "ou_me" })).toEqual({ appId: "a", appSecret: "s", allowOpenId: "ou_me" });
    expect(loadFeishuConfig({ ...required, LEARNLOOP_FEISHU_ENCRYPT_KEY: "k" })).toEqual({ appId: "a", appSecret: "s", encryptKey: "k" });
  });
});

describe("describeError", () => {
  it("网络层失败的 fetch 只有「fetch failed」，原因在 cause 里：要带出来", () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(describeError(new TypeError("fetch failed", { cause: reset }))).toBe("fetch failed（ECONNRESET）");
    expect(describeError(new Error("飞书接口 230001"))).toBe("飞书接口 230001");
    expect(describeError("plain")).toBe("plain");
  });
});

describe("parseEvent（哪些消息处理、归到哪个话题）", () => {
  it("单聊文字 → feishu:chat:<chat_id>，标为主场会话，@占位符去掉", () => {
    expect(
      parseEvent(event({ message_id: "m1", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "@_user_1 来一题" }) })),
    ).toEqual({ kind: "text", threadKey: "feishu:chat:oc_1", messageId: "m1", text: "来一题", home: true });
  });

  it("话题里的消息 → feishu:topic:<root_id>（群里的话题也处理），但不是主场会话", () => {
    expect(
      parseEvent(event({ message_id: "m2", root_id: "root_9", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "dp[i]" }) })),
    ).toMatchObject({ kind: "text", threadKey: "feishu:topic:root_9", home: false });
  });

  it("群里的顶层消息不处理；机器人自己发的不处理", () => {
    expect(parseEvent(event({ message_id: "m3", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "hi" }) }))).toBeUndefined();
    expect(
      parseEvent(event({ message_id: "m4", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "hi" }) }, "app")),
    ).toBeUndefined();
  });

  it("语音/图片/文件分别解析出 key；不认识的消息类型与坏 JSON 不处理", () => {
    expect(parseEvent(event({ message_id: "m5", chat_id: "oc_1", chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "file_vo" }) }))).toEqual({
      kind: "audio",
      threadKey: "feishu:chat:oc_1",
      messageId: "m5",
      fileKey: "file_vo",
      home: true,
    });
    expect(parseEvent(event({ message_id: "m6", chat_id: "oc_1", chat_type: "p2p", message_type: "image", content: JSON.stringify({ image_key: "img_v3_1" }) }))).toEqual({
      kind: "image",
      threadKey: "feishu:chat:oc_1",
      messageId: "m6",
      imageKey: "img_v3_1",
      home: true,
    });
    expect(
      parseEvent(event({ message_id: "m6b", chat_id: "oc_1", chat_type: "p2p", message_type: "file", content: JSON.stringify({ file_key: "file_v3_1", file_name: "attention.pdf" }) })),
    ).toEqual({
      kind: "file",
      threadKey: "feishu:chat:oc_1",
      messageId: "m6b",
      fileKey: "file_v3_1",
      filename: "attention.pdf",
      home: true,
    });
    expect(parseEvent(event({ message_id: "m6c", chat_id: "oc_1", chat_type: "p2p", message_type: "sticker", content: JSON.stringify({ file_key: "stk" }) }))).toBeUndefined();
    expect(parseEvent(event({ message_id: "m7", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: "not json" }))).toBeUndefined();
    expect(parseEvent(null)).toBeUndefined();
  });
});

describe("createFeishuChannel（假的传输层）", () => {
  const calls: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
  let handler: ((event: unknown) => void) | undefined;
  let actionHandler: ((event: unknown) => unknown) | undefined;
  let closed = 0;
  let feishu: FeishuChannel | undefined;
  afterEach(() => {
    feishu?.stop();
  });

  function fakeFetch(responder: (call: (typeof calls)[number]) => unknown): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const call = { method: init?.method ?? "GET", url: String(input), auth: headers.Authorization, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const payload = responder(call);
      if (payload instanceof Response) return payload;
      return payload instanceof Uint8Array
        ? new Response(payload, { status: 200 })
        : new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  }

  const ok = (call: (typeof calls)[number]) =>
    call.url.includes("tenant_access_token")
      ? { code: 0, tenant_access_token: "t-ok", expire: 7200 }
      : call.url.includes("/resources/")
        ? new Uint8Array([1, 2, 3, 4])
        : call.url.includes("/im/v1/files")
          ? { code: 0, msg: "success", data: { file_key: "file_opus_1" } }
          : call.url.includes("/reactions")
            ? { code: 0, msg: "success", data: { reaction_id: "react_1" } }
            : call.url.includes("/cardkit/v1/cards")
              ? { code: 0, msg: "success", data: { card_id: "card_stream_1" } }
              : { code: 0, msg: "success", data: { message_id: "om_new" } };

  function open(): FeishuChannel {
    calls.length = 0;
    handler = undefined;
    actionHandler = undefined;
    closed = 0;
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test/",
      transcode: async () => ({ bytes: new Uint8Array([9, 8, 7]), durationMs: 3200 }),
      transport: {
        listen: (_config, h, onAction) => {
          handler = h;
          actionHandler = onAction;
          return {
            close: () => {
              closed += 1;
            },
          };
        },
        fetch: fakeFetch(ok),
      },
    });
    return feishu;
  }

  const TOKEN_URL = "POST https://feishu.test/open-apis/auth/v3/tenant_access_token/internal";
  beforeEach(() => {
    calls.length = 0;
  });

  it("start 之后，单聊文字事件变成入站消息（标为主场会话）；stop 关掉连接", async () => {
    const ch = open();
    const got: unknown[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    handler?.(event({ message_id: "m1", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "来一题" }) }));
    await new Promise((r) => setImmediate(r));
    expect(got).toEqual([{ id: "m1", threadKey: "feishu:chat:oc_1", text: "来一题", home: true }]);
    // start 时验过一次凭证
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([TOKEN_URL]);
    ch.stop();
    expect(closed).toBe(1);
  });

  it("语音：带 token 下载，然后作为语音入站", async () => {
    const ch = open();
    const got: unknown[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    handler?.(event({ message_id: "m5", chat_id: "oc_1", chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "file_vo" }) }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(got).toMatchObject([{ id: "m5", threadKey: "feishu:chat:oc_1", text: "", audio: { filename: "m5.ogg" }, home: true }]);
    expect(calls.map((c) => `${c.method} ${c.url} ${c.auth ?? "-"}`)).toEqual([
      `${TOKEN_URL} -`,
      "GET https://feishu.test/open-apis/im/v1/messages/m5/resources/file_vo?type=file Bearer t-ok",
    ]);
    expect(JSON.stringify(calls[0]?.body)).toBe(JSON.stringify({ app_id: "cli_x", app_secret: "sec" }));
  });

  it("发到话题里用 reply（留在话题内），发到单聊用 create；token 只取一次", async () => {
    const ch = open();
    await ch.channel.send("feishu:topic:root_9", { text: "✅ 通过" });
    await ch.channel.send("feishu:chat:oc_chat", { text: "📖 来一题" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      TOKEN_URL,
      "POST https://feishu.test/open-apis/im/v1/messages/root_9/reply",
      "POST https://feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(calls[1]?.body).toEqual({ msg_type: "text", content: JSON.stringify({ text: "✅ 通过" }), reply_in_thread: true });
    expect(calls[2]?.body).toEqual({ receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "📖 来一题" }) });
    expect(calls[1]?.auth).toBe("Bearer t-ok");
  });

  it("启动时凭证不对，日志里直接说出来，且不回显接口返回的内容", async () => {
    const logs: string[] = [];
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      onLog: (line) => logs.push(line),
      transport: {
        listen: () => ({ close() {} }),
        fetch: fakeFetch(() => ({ code: 10014, msg: "app secret invalid: something-secret-like" })),
      },
    });
    feishu.start();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(logs.join("\n")).toContain("飞书凭证校验失败");
    expect(logs.join("\n")).not.toContain("something-secret-like");
  });

  it("连上长连接时会报一声", async () => {
    const logs: string[] = [];
    feishu = createFeishuChannel(CONFIG, {
      onLog: (line) => logs.push(line),
      transport: {
        listen: (_config, _handler, _onAction, _onError, onConnected) => {
          onConnected();
          return { close() {} };
        },
        fetch: fakeFetch(ok),
      },
    });
    feishu.start();
    expect(logs).toContain("已连上飞书长连接，等待消息");
  });

  it("带卡片的消息发成交互卡片（纯文字不发）", async () => {
    const ch = open();
    await ch.channel.send("feishu:chat:oc_chat", { text: "文字形态，不发", card: CARD });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([TOKEN_URL, SEND]);
    const body = calls[1]?.body as { msg_type: string; receive_id: string; content: string };
    expect(body.msg_type).toBe("interactive");
    expect(body.receive_id).toBe("oc_chat");
    expect(JSON.parse(body.content)).toEqual(cardJson(CARD, "feishu:chat:oc_chat"));
  });

  it("点卡片上的按钮：转成一条入站消息交给 daemon，并同步返回 toast 与收起按钮后的卡片", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    await ch.channel.send("feishu:chat:oc_1", { text: "…", card: CARD }); // 假接口回的消息 id 是 om_new

    const resp = actionHandler?.(cardClick({ act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" }, "ou_me", "om_new")) as {
      toast: { type: string; content: string };
      card: { type: string; data: { header: { title: { content: string } }; body: { elements: { tag: string; content: string }[] } } };
    };
    // 飞书会重推同一次点击：只算一次，仍返回轻量提示
    const dup = actionHandler?.(cardClick({ act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" }, "ou_me", "om_new")) as {
      toast: { content: string };
    };
    await turn();
    expect(got).toEqual([
      {
        id: "card:om_new:ou_me:study",
        threadKey: "feishu:chat:oc_1",
        text: "",
        button: { id: "study", value: { act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" } },
        home: true,
      },
    ]);

    expect(resp.toast).toEqual({ type: "info", content: "正在为你准备讲解…" });
    expect(dup.toast.content).toContain("处理");
    expect(resp.card.type).toBe("raw");
    expect(resp.card.data.header.title.content).toBe(CARD.title);
    expect(resp.card.data.body.elements.map((e) => e.tag)).toEqual(["markdown", "hr", "markdown"]);
    expect(resp.card.data.body.elements[2]?.content).toBe(`<font color='grey'>已选：看讲解\n${CARD.note}</font>`);
  });

  it("按钮点过之后进程没发过这张卡片：照样转交并返回 toast，不带 card 覆盖", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    const resp = actionHandler?.(cardClick({ act: "again" })) as { toast: { content: string }; card?: unknown };
    await turn();
    expect(got).toEqual([
      {
        id: "card:om_card:ou_me:again",
        threadKey: "feishu:chat:oc_1",
        text: "",
        button: { id: "again", value: { act: "again" } },
        home: true,
      },
    ]);
    expect(resp.toast.content).toBe("正在出题…");
    expect(resp.card).toBeUndefined();
  });

  it("群聊顶层 @机器人 自动按消息 id 开新话题；单聊支持引用回复；CardKit 流式卡片正常创建、增量更新并收尾", async () => {
    expect(
      parseEvent(event({ message_id: "om_grp_1", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "@_user_1 来一题" }) })),
    ).toEqual({ kind: "text", threadKey: "feishu:topic:om_grp_1", messageId: "om_grp_1", text: "来一题", home: false });

    const ch = open();
    await ch.channel.send("feishu:chat:oc_1", { text: "引用回复", replyTo: "om_u1" });
    const stream = await ch.channel.startStream?.("feishu:chat:oc_1", { title: "📖 标题", tone: "neutral", body: "思考中…" }, "om_u2");
    expect(stream).toBeDefined();
    await stream?.update("第一段正文");
    await stream?.finish({ title: "📖 标题", tone: "neutral", body: "最终正文", actions: [{ id: "again", label: "🔁 我来试试", primary: true }] });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      TOKEN_URL,
      "POST https://feishu.test/open-apis/im/v1/messages/om_u1/reply",
      "POST https://feishu.test/open-apis/cardkit/v1/cards",
      "POST https://feishu.test/open-apis/im/v1/messages/om_u2/reply",
      "PUT https://feishu.test/open-apis/cardkit/v1/cards/card_stream_1/elements/body_md/content",
      "PUT https://feishu.test/open-apis/cardkit/v1/cards/card_stream_1",
    ]);
  });

  it("typing 贴 Typing 表情、清理时删除；sendAudio 转 Opus 上传后发 audio 消息", async () => {
    const ch = open();
    const cleanup = await ch.channel.typing?.("om_msg_1");
    await cleanup?.();
    await ch.channel.sendAudio?.("feishu:chat:oc_1", { bytes: new Uint8Array([1, 2]), mime: "audio/wav" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      TOKEN_URL,
      "POST https://feishu.test/open-apis/im/v1/messages/om_msg_1/reactions",
      "DELETE https://feishu.test/open-apis/im/v1/messages/om_msg_1/reactions/react_1",
      "POST https://feishu.test/open-apis/im/v1/files",
      "POST https://feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(calls[4]?.body).toEqual({
      receive_id: "oc_1",
      msg_type: "audio",
      content: JSON.stringify({ file_key: "file_opus_1" }),
    });
  });

  it("发在群里话题里的卡片：点按钮回到那个话题，不当成主场会话", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    actionHandler?.(cardClick({ act: "again", thread: "feishu:topic:root_9" }));
    await turn();
    expect(got[0]).toMatchObject({ threadKey: "feishu:topic:root_9", button: { id: "again" } });
    expect(got[0]?.home).toBeUndefined();
  });

  it("白名单外的人点的按钮不理；没说是什么按钮的点击也不理", async () => {
    const logs: string[] = [];
    const got: InboundMessage[] = [];
    feishu = createFeishuChannel({ ...CONFIG, allowOpenId: "ou_me" }, {
      onLog: (line) => logs.push(line),
      transport: {
        listen: (_config, h, onAction) => {
          handler = h;
          actionHandler = onAction;
          return { close() {} };
        },
        fetch: fakeFetch(ok),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    actionHandler?.(cardClick({ act: "study" }, "ou_other"));
    actionHandler?.(cardClick({}));
    await turn();
    expect(got).toEqual([]);
    expect(logs).toContain("不理 feishu:chat:oc_1（ou_other） 的点击：不是允许的那个人");
  });

  it("接口返回错误码、或不认识的话题 key，都抛错", async () => {
    const ch = open();
    await expect(ch.channel.send("slack:whatever", { text: "x" })).rejects.toThrow(/不认识的话题/);
    const failing = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      transport: { listen: () => ({ close() {} }), fetch: fakeFetch((c) => (c.url.includes("tenant_access_token") ? ok(c) : { code: 230001, msg: "invalid receive_id" })) },
    });
    await expect(failing.channel.send("feishu:chat:oc_x", { text: "x" })).rejects.toThrow("飞书接口 230001：invalid receive_id");
  });

  it("token 被提前作废（接口回 99991663）：换一个新的 token 再试一次，之后都用新的", async () => {
    let tokens = 0;
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      transport: {
        listen: () => ({ close() {} }),
        fetch: fakeFetch((c) => {
          if (c.url.includes("tenant_access_token")) return { code: 0, tenant_access_token: `t-${++tokens}`, expire: 7200 };
          return c.auth === "Bearer t-1" ? { code: 99991663, msg: "Invalid access token for authorization" } : { code: 0, msg: "success" };
        }),
      },
    });
    await feishu.channel.send("feishu:chat:oc_chat", { text: "x" });
    expect(calls.map((c) => `${c.method} ${c.url} ${c.auth ?? "-"}`)).toEqual([
      `${TOKEN_URL} -`,
      `${SEND} Bearer t-1`,
      `${TOKEN_URL} -`,
      `${SEND} Bearer t-2`,
    ]);
    await feishu.channel.send("feishu:chat:oc_chat", { text: "y" });
    expect(calls.at(-1)?.auth).toBe("Bearer t-2");
  });

  it("换了 token 还是不行：原样抛错，不无限重试", async () => {
    let tokens = 0;
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      transport: {
        listen: () => ({ close() {} }),
        fetch: fakeFetch((c) => (c.url.includes("tenant_access_token") ? { code: 0, tenant_access_token: `t-${++tokens}`, expire: 7200 } : { code: 99991663, msg: "Invalid access token" })),
      },
    });
    await expect(feishu.channel.send("feishu:chat:oc_chat", { text: "x" })).rejects.toThrow("飞书接口 99991663：Invalid access token");
    expect(tokens).toBe(2);
  });

  it("网络层失败：报错里带上原因（发件箱靠它写日志）", async () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      transport: {
        listen: () => ({ close() {} }),
        fetch: (async () => {
          throw new TypeError("fetch failed", { cause: reset });
        }) as typeof fetch,
      },
    });
    await expect(feishu.channel.send("feishu:chat:oc_chat", { text: "x" })).rejects.toThrow("连不上飞书接口：fetch failed（ECONNRESET）");
  });

  it("语音下载失败（比如没权限）：不把一条空消息交给 daemon，直接告诉学生重发；403 会换个 token 再试一次", async () => {
    const logs: string[] = [];
    const got: unknown[] = [];
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      onLog: (line) => logs.push(line),
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: fakeFetch((c) => {
          if (c.url.includes("tenant_access_token")) return ok(c);
          return new Response(JSON.stringify({ code: 99991672, msg: "no permission to read the message" }), { status: 403 });
        }),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    handler?.(p2p(audioMsg("m5")));
    for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
    expect(got).toEqual([]);
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({ receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这段语音没取下来，请再发一次，或者直接打字。" }) });
    expect(logs.join("\n")).toContain("语音下载失败：下载语音失败 403（飞书 99991672：no permission to read the message）");
    expect(calls.filter((c) => c.url.includes("/resources/"))).toHaveLength(2);
  });

  it("默认谁能给机器人发消息谁就是学生；配了 allowOpenId 就只理这个人，别人的不转交也不回", async () => {
    const logs: string[] = [];
    const got: unknown[] = [];
    feishu = createFeishuChannel({ ...CONFIG, allowOpenId: "ou_me" }, {
      onLog: (line) => logs.push(line),
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: fakeFetch(ok),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    handler?.(p2p(textMsg("m1", "状态"), "ou_other"));
    // 别人发来表情或图片消息，也不理也不回
    handler?.(p2p(stickerMsg("m2"), "ou_other"));
    handler?.(p2p(imageMsg("m2b"), "ou_other"));
    handler?.(p2p(textMsg("m3"), "ou_me"));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(got).toEqual([{ id: "m3", threadKey: "feishu:chat:oc_1", text: "来一题", home: true }]);
    expect(logs).toContain("不理 feishu:chat:oc_1（ou_other） 的消息：不是允许的那个人");
    // 除了启动时验凭证，没有发过任何请求：没回复别人
    expect(calls).toHaveLength(1);
    // 日志里带上发消息的人：想配 allowOpenId，从这里抄 open_id
    expect(logs).toContain("← [feishu:chat:oc_1]（ou_me） 来一题");
  });

  it("单聊里发来表情这类看不懂的消息：回一句提示；话题里和群里的不回", async () => {
    const ch = open();
    ch.channel.onMessage?.(async () => {});
    ch.start();
    handler?.(p2p(stickerMsg("s1", { root_id: "root_1" })));
    handler?.(p2p(stickerMsg("s2", { chat_type: "group" })));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"))).toEqual([]);

    handler?.(p2p(stickerMsg("s3")));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({
      receive_id: "oc_1",
      msg_type: "text",
      content: JSON.stringify({ text: "这种消息我还看不懂，发文字、语音、图片或文件就好。" }),
    });
  });

  it("图片消息：带 token 下载（?type=image），嗅探 PNG/JPEG 后作为 image 入站", async () => {
    const got: InboundMessage[] = [];
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: fakeFetch((c) => {
          if (c.url.includes("tenant_access_token")) return ok(c);
          if (c.url.includes("/resources/")) {
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
          }
          return ok(c);
        }),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    handler?.(p2p(imageMsg("om_img_1")));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      id: "om_img_1",
      threadKey: "feishu:chat:oc_1",
      text: "",
      image: { mimeType: "image/jpeg", filename: "om_img_1.jpg" },
      home: true,
    });
    expect([...(got[0]?.image?.bytes ?? [])]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
    expect(calls.map((c) => `${c.method} ${c.url} ${c.auth ?? "-"}`)).toEqual([
      `${TOKEN_URL} -`,
      "GET https://feishu.test/open-apis/im/v1/messages/om_img_1/resources/img_v3_1?type=image Bearer t-ok",
    ]);
  });

  it("文件消息：带 token 下载（?type=file），保留原文件名与推断 MIME 后作为 file 入站", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    handler?.(p2p(fileMsg("om_file_1", "transformer.pdf")));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      id: "om_file_1",
      threadKey: "feishu:chat:oc_1",
      text: "",
      file: { filename: "transformer.pdf", mimeType: "application/pdf" },
      home: true,
    });
    expect(calls.map((c) => `${c.method} ${c.url} ${c.auth ?? "-"}`)).toEqual([
      `${TOKEN_URL} -`,
      "GET https://feishu.test/open-apis/im/v1/messages/om_file_1/resources/file_v3_1?type=file Bearer t-ok",
    ]);
  });

  it("图片与文件下载失败：403 会刷新 token 重试一次，最终失败则直接提示学生且不向 daemon 投递空消息", async () => {
    const logs: string[] = [];
    const got: InboundMessage[] = [];
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test",
      onLog: (line) => logs.push(line),
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: fakeFetch((c) => {
          if (c.url.includes("tenant_access_token")) return ok(c);
          if (c.url.includes("/resources/")) {
            return new Response(JSON.stringify({ code: 99991672, msg: "no permission" }), { status: 403 });
          }
          return ok(c);
        }),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    handler?.(p2p(imageMsg("om_img_fail")));
    handler?.(p2p(fileMsg("om_file_fail", "doc.pdf")));
    for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
    expect(got).toEqual([]);
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(2);
    const texts = replies.map((r) => JSON.parse((r.body as { content: string }).content).text as string);
    expect(texts).toContain("这张图片没取下来，请再发一次。");
    expect(texts).toContain("这个文件没取下来，请再发一次。");
    expect(logs.join("\n")).toContain("图片下载失败：下载图片失败 403");
    expect(logs.join("\n")).toContain("文件下载失败：下载文件失败 403");
    // 两个资源各重试 1 次（共 4 次 /resources/ 请求）
    expect(calls.filter((c) => c.url.includes("/resources/"))).toHaveLength(4);
  });
});
