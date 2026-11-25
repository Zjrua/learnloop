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
const imageMsg = (message_id: string, extra: Record<string, unknown> = {}) => ({ message_id, message_type: "image", content: JSON.stringify({ image_key: "img" }), ...extra });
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
/** 让出几轮事件循环 */
const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await turn();
};
/** 另一个单聊（话题 B）里发来的一条文字 */
const otherChatText = (message_id: string, text = "来一题") =>
  event({ message_id, chat_id: "oc_2", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) });

describe("cardJson（learnloop 的卡片 → 飞书卡片）", () => {
  it("标题按结果配色；正文是 lark_md；按钮的 value 里带着分派要用的三样东西：哪个按钮、回到哪个话题、说的是哪个知识点", () => {
    const json = cardJson(CARD, "feishu:chat:oc_1") as { header: unknown; elements: Record<string, unknown>[] };
    expect(json.header).toEqual({ title: { tag: "plain_text", content: CARD.title }, template: "orange" });
    expect(json.elements[0]).toEqual({ tag: "div", text: { tag: "lark_md", content: CARD.body } });
    expect(json.elements[1]).toEqual({
      tag: "action",
      actions: [
        { tag: "button", text: { tag: "plain_text", content: "📖 看讲解" }, type: "primary", value: { act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" } },
        { tag: "button", text: { tag: "plain_text", content: "🔁 再试一次" }, type: "default", value: { act: "again", thread: "feishu:chat:oc_1", atom: "ka/due-a" } },
      ],
    });
    expect(json.elements[2]).toEqual({ tag: "note", elements: [{ tag: "plain_text", content: CARD.note }] });
  });

  it("通过是绿的；没按钮、没脚注就只有正文；标题太长自己先截", () => {
    const pass = cardJson({ title: "✅ 答对了", tone: "pass", body: "很好" }, "feishu:topic:root_9") as { header: { template: string }; elements: unknown[] };
    expect(pass.header.template).toBe("green");
    expect(pass.elements).toHaveLength(1);
    const long = cardJson({ title: "长".repeat(60), tone: "neutral", body: "b" }, "feishu:chat:oc_1") as { header: { title: { content: string } } };
    expect(long.header.title.content).toBe(`${"长".repeat(40)}…`);
  });

  it("讲解里的代码围栏和标题：lark_md 不认，围栏去掉、标题加粗，代码和列表项原样留着", () => {
    const body = "## 核心思想\n\n一次往返。\n\n```text\n[assistant] tool_calls: [...]\n```\n\n1. **第一步**\n2. 第二步";
    const json = cardJson({ title: "📖 函数调用", tone: "neutral", body }, "feishu:chat:oc_1") as { elements: { text: { content: string } }[] };
    expect(json.elements[0]?.text.content).toBe(
      "**核心思想**\n\n一次往返。\n\n[assistant] tool_calls: [...]\n\n1. **第一步**\n2. 第二步",
    );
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

  it("语音 → 取 file_key；不认识的消息类型与坏 JSON 不处理", () => {
    expect(parseEvent(event({ message_id: "m5", chat_id: "oc_1", chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "file_vo" }) }))).toEqual({
      kind: "audio",
      threadKey: "feishu:chat:oc_1",
      messageId: "m5",
      fileKey: "file_vo",
      home: true,
    });
    expect(parseEvent(event({ message_id: "m6", chat_id: "oc_1", chat_type: "p2p", message_type: "image", content: JSON.stringify({ image_key: "img" }) }))).toBeUndefined();
    expect(parseEvent(event({ message_id: "m7", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: "not json" }))).toBeUndefined();
    expect(parseEvent(null)).toBeUndefined();
  });
});

describe("createFeishuChannel（假的传输层）", () => {
  const calls: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
  let handler: ((event: unknown) => void) | undefined;
  let actionHandler: ((event: unknown) => void) | undefined;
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
        : { code: 0, msg: "success", data: { message_id: "om_new" } };

  function open(): FeishuChannel {
    calls.length = 0;
    handler = undefined;
    actionHandler = undefined;
    closed = 0;
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test/",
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

  it("语音与文字按到达顺序投递：语音没下载完，后到的文字不会被先投出去", async () => {
    // 语音资源的响应被一道手动放行的闸门挡住，模拟下载很慢
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const got: InboundMessage[] = [];
    feishu = createFeishuChannel(CONFIG, {
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          calls.push({ method: init?.method ?? "GET", url, auth: undefined, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
          if (url.includes("tenant_access_token")) {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-ok", expire: 7200 }), { status: 200 });
          }
          if (url.includes("/resources/")) {
            await gate;
            return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
          }
          return new Response(JSON.stringify({ code: 0, msg: "success" }), { status: 200 });
        }) as typeof fetch,
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    // 先到语音、再到文字
    handler?.(p2p(audioMsg("m5")));
    handler?.(p2p(textMsg("t1", "来一题")));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    // 语音还在下载：谁都没被投递，文字没有抢跑
    expect(got).toEqual([]);
    release();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    // 投递顺序与到达顺序一致：先是语音（带着音频），再是文字
    expect(got.map((m) => m.id)).toEqual(["m5", "t1"]);
    expect(got[0]?.audio).toMatchObject({ filename: "m5.ogg" });
    expect(got[1]).toMatchObject({ id: "t1", text: "来一题" });
  });

  it("发到话题里用 reply（留在话题内），发到单聊用 create；token 只取一次", async () => {
    const ch = open();
    await ch.channel.send("feishu:topic:root_9", { text: "✅ 通过" });
    await ch.channel.send("feishu:chat:oc_chat", { text: "📖 来一题" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      TOKEN_URL,
      "POST https://feishu.test/open-apis/im/v2/messages/root_9/reply",
      "POST https://feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(calls[1]?.body).toEqual({ msg_type: "text", content: JSON.stringify({ text: "✅ 通过" }), reply_in_thread: true });
    expect(calls[2]?.body).toEqual({ receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "📖 来一题" }) });
    expect(calls[1]?.auth).toBe("Bearer t-ok");
  });

  it("带幂等键的消息发送时带 uuid（重试重发同一个键不重复落地）；不传就不带这个字段", async () => {
    const ch = open();
    await ch.channel.send("feishu:topic:root_9", { text: "✅ 通过", id: "say:1" });
    await ch.channel.send("feishu:chat:oc_chat", { text: "📖 来一题", id: "ask:7" });
    await ch.channel.send("feishu:chat:oc_chat", { text: "没键的" });
    expect(calls[1]?.body).toEqual({
      msg_type: "text",
      content: JSON.stringify({ text: "✅ 通过" }),
      reply_in_thread: true,
      uuid: "say:1",
    });
    expect(calls[2]?.body).toEqual({
      receive_id: "oc_chat",
      msg_type: "text",
      content: JSON.stringify({ text: "📖 来一题" }),
      uuid: "ask:7",
    });
    expect(calls[3]?.body).toEqual({ receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "没键的" }) });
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

  it("点卡片上的按钮：转成一条入站消息交给 daemon（带着按钮的参数、回到发卡片的话题），并把这张卡片的按钮收掉", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    await ch.channel.send("feishu:chat:oc_1", { text: "…", card: CARD }); // 假接口回的消息 id 是 om_new

    actionHandler?.(cardClick({ act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" }, "ou_me", "om_new"));
    // 飞书会重推同一次点击：只算一次
    actionHandler?.(cardClick({ act: "study", thread: "feishu:chat:oc_1", atom: "ka/due-a" }, "ou_me", "om_new"));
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

    // 这张卡片的按钮收掉了：PATCH 一次，脚注写上选了什么
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toBe("https://feishu.test/open-apis/im/v1/messages/om_new");
    const updated = JSON.parse((patch?.body as { content: string }).content) as { header: { title: { content: string } }; elements: { tag: string; elements?: { content: string }[] }[] };
    expect(updated.header.title.content).toBe(CARD.title);
    expect(updated.elements.map((e) => e.tag)).toEqual(["div", "note"]);
    expect(updated.elements[1]?.elements?.[0]?.content).toBe(`已选：看讲解\n${CARD.note}`);
  });

  it("按钮点过之后卡片上的按钮已经收掉：再点别的按钮照样转交，只是没有卡片可更新", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    // 这个进程没发过这张卡片（比如重启之后）：没有它的内容，更新不了
    actionHandler?.(cardClick({ act: "again" }));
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
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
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

  it("取 token 的请求悬挂不动：到截止时间抛超时，之后重新取——一次悬挂不再卡死所有发送", async () => {
    let tokenCalls = 0;
    let sendCalls = 0;
    feishu = createFeishuChannel(CONFIG, {
      tokenTimeoutMs: 50,
      transport: {
        listen: () => ({ close() {} }),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("tenant_access_token")) {
            tokenCalls += 1;
            // 第一个 token 请求永远不返回
            if (tokenCalls === 1) return new Promise<Response>(() => {});
            return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-ok", expire: 7200 }), { status: 200 });
          }
          sendCalls += 1;
          return new Response(JSON.stringify({ code: 0, msg: "success", data: { message_id: "om_new" } }), { status: 200 });
        }) as typeof fetch,
      },
    });
    await expect(feishu.channel.send("feishu:chat:oc_chat", { text: "x" })).rejects.toThrow(/超时/);
    await feishu.channel.send("feishu:chat:oc_chat", { text: "y" });
    expect(tokenCalls).toBe(2);
    expect(sendCalls).toBe(1);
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
    expect(replies[0]?.body).toEqual({ receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这段语音没取下来，请再发一次，或者直接打字。" }), uuid: "voice-failed:m5" });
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
    // 别人发来图片这类看不懂的消息，也不回
    handler?.(p2p(imageMsg("m2"), "ou_other"));
    handler?.(p2p(textMsg("m3"), "ou_me"));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(got).toEqual([{ id: "m3", threadKey: "feishu:chat:oc_1", text: "来一题", home: true }]);
    expect(logs).toContain("不理 feishu:chat:oc_1（ou_other） 的消息：不是允许的那个人");
    // 除了启动时验凭证，没有发过任何请求：没回复别人
    expect(calls).toHaveLength(1);
    // 日志里带上发消息的人：想配 allowOpenId，从这里抄 open_id
    expect(logs).toContain("← [feishu:chat:oc_1]（ou_me） 来一题");
  });

  /** 语音资源的响应被一道手动放行的闸门挡住（模拟下载很慢），其余请求照常。 */
  const gatedFetch = (gate: Promise<void>): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, auth: undefined, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (url.includes("tenant_access_token")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-ok", expire: 7200 }), { status: 200 });
      }
      if (url.includes("/resources/")) {
        await gate;
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, msg: "success" }), { status: 200 });
    }) as typeof fetch;

  /** 开一个带闸门的通道：语音下载要等 gate 放行。收到的入站消息记进 got。 */
  function gated(gate: Promise<void>, extra: { voiceDownloadTimeoutMs?: number; onLog?: (line: string) => void } = {}): InboundMessage[] {
    const got: InboundMessage[] = [];
    feishu = createFeishuChannel(CONFIG, {
      ...extra,
      transport: {
        listen: (_config, h, onAction) => {
          handler = h;
          actionHandler = onAction;
          return { close() {} };
        },
        fetch: gatedFetch(gate),
      },
    });
    feishu.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    feishu.start();
    return got;
  }

  it("话题 A 的语音一直没下载完：话题 B 的文字照常交给 inbound，不用等它", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const got = gated(gate);
    handler?.(p2p(audioMsg("a1"))); // 话题 A：feishu:chat:oc_1
    handler?.(otherChatText("b1")); // 话题 B：feishu:chat:oc_2
    await turns(20);
    // 以前全通道只有一条队：B 的文字要等 A 的语音下载完才轮得到
    expect(got).toEqual([{ id: "b1", threadKey: "feishu:chat:oc_2", text: "来一题", home: true }]);
    release();
    await turns(20);
    expect(got.map((m) => [m.id, m.threadKey])).toEqual([
      ["b1", "feishu:chat:oc_2"],
      ["a1", "feishu:chat:oc_1"],
    ]);
    expect(got[1]?.audio).toMatchObject({ filename: "a1.ogg" });
  });

  it("同一个话题里：先到的语音还没下载完，后到的按钮点击排在它后面，不插队", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const got = gated(gate);
    handler?.(p2p(audioMsg("a1")));
    actionHandler?.(cardClick({ act: "again" })); // 同一个单聊 feishu:chat:oc_1
    await turns(20);
    // 以前按钮点击绕过队列、直接交给 daemon：它会排到语音前面
    expect(got).toEqual([]);
    release();
    await turns(20);
    expect(got.map((m) => m.id)).toEqual(["a1", "card:om_card:ou_me:again"]);
    expect(got[1]?.button).toEqual({ id: "again", value: { act: "again" } });
  });

  it("按钮点击也只排到调用时点：阻塞的按钮 handler 不卡同话题后续文字", async () => {
    const ch = open();
    const got: InboundMessage[] = [];
    // 按钮的 handler 永不返回：模拟 daemon 那头卡住
    const blocked = new Promise<void>(() => {});
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
      if (m.button !== undefined) await blocked;
    });
    ch.start();
    actionHandler?.(cardClick({ act: "again", thread: "feishu:chat:oc_1" }));
    handler?.(p2p(textMsg("t1", "来一题")));
    await turns(20);
    // 文字也交给了 handler，没有被卡死的按钮挡在队里
    expect(got.map((m) => m.id)).toEqual(["card:om_card:ou_me:again", "t1"]);
    // 别的话题照常
    handler?.(otherChatText("b1"));
    await turns(10);
    expect(got.at(-1)).toMatchObject({ id: "b1", threadKey: "feishu:chat:oc_2" });
  });

  it("语音下载超过截止时间：告诉学生再说一次，同话题里排在后面的消息接着处理；迟到的下载不再交出去", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const logs: string[] = [];
    const got = gated(gate, { voiceDownloadTimeoutMs: 30, onLog: (line) => void logs.push(line) });
    handler?.(p2p(audioMsg("a1")));
    handler?.(p2p(textMsg("t1", "来一题")));
    await turns(20);
    expect(got).toEqual([]);
    // 截止时间到了（30 毫秒）：以前这条队会一直等下去
    await new Promise((r) => setTimeout(r, 120));
    expect(got.map((m) => m.id)).toEqual(["t1"]);
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({ receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这段语音没取下来，请再发一次，或者直接打字。" }), uuid: "voice-failed:a1" });
    expect(logs.some((l) => l.startsWith("语音下载失败：") && l.includes("超时"))).toBe(true);
    // 下载这时候才完成：已经按超时处理过了，不再交给 daemon
    release();
    await turns(20);
    expect(got.map((m) => m.id)).toEqual(["t1"]);
  });

  it("语音下载失败提示带稳定 uuid：同一语音事件重投两次，发出去的两条一模一样（幂等靠 uuid）", async () => {
    feishu = createFeishuChannel(CONFIG, {
      voiceDownloadTimeoutMs: 30,
      transport: {
        listen: (_config, h) => {
          handler = h;
          return { close() {} };
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          calls.push({ method: init?.method ?? "GET", url, auth: undefined, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
          if (url.includes("tenant_access_token")) {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-ok", expire: 7200 }), { status: 200 });
          }
          // 语音下载永远悬挂：只能等截止时间
          if (url.includes("/resources/")) return new Promise<Response>(() => {});
          return new Response(JSON.stringify({ code: 0, msg: "success", data: { message_id: "om_new" } }), { status: 200 });
        }) as typeof fetch,
      },
    });
    feishu.channel.onMessage?.(async () => {});
    feishu.start();
    handler?.(p2p(audioMsg("om_voice")));
    await new Promise((r) => setTimeout(r, 80));
    // 飞书重推同一条语音事件
    handler?.(p2p(audioMsg("om_voice")));
    await new Promise((r) => setTimeout(r, 80));
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(2);
    const expected = { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这段语音没取下来，请再发一次，或者直接打字。" }), uuid: "voice-failed:om_voice" };
    expect(replies[0]?.body).toEqual(expected);
    expect(replies[1]?.body).toEqual(replies[0]?.body);
  });

  it("单聊里发来图片这类看不懂的消息：回一句提示；话题里和群里的不回", async () => {
    const ch = open();
    ch.channel.onMessage?.(async () => {});
    ch.start();
    handler?.(p2p(imageMsg("i1", { root_id: "root_1" })));
    handler?.(p2p(imageMsg("i2", { chat_type: "group" })));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"))).toEqual([]);

    handler?.(p2p(imageMsg("i3")));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    const replies = calls.filter((c) => c.url.includes("/im/v1/messages?receive_id_type"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({ receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这种消息我还看不懂，发文字或语音就好。" }), uuid: "unsupported:i3" });
  });
});
