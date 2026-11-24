import { afterEach, describe, expect, it } from "vitest";
import type { FeishuChannel } from "../src/feishu.ts";
import { createFeishuChannel, loadFeishuConfig, parseEvent } from "../src/feishu.ts";

const CONFIG = { appId: "cli_x", appSecret: "sec", defaultChatId: "oc_chat" };

const event = (message: Record<string, unknown>, senderType = "user") => ({ sender: { sender_type: senderType }, message });

describe("loadFeishuConfig", () => {
  it("三个必填项缺一个都不开", () => {
    expect(loadFeishuConfig({})).toBeUndefined();
    expect(loadFeishuConfig({ LEARNLOOP_FEISHU_APP_ID: "a", LEARNLOOP_FEISHU_APP_SECRET: "s" })).toBeUndefined();
  });

  it("配齐了才开；可选项没有就不带", () => {
    expect(loadFeishuConfig({ LEARNLOOP_FEISHU_APP_ID: "a", LEARNLOOP_FEISHU_APP_SECRET: "s", LEARNLOOP_FEISHU_CHAT_ID: "c" })).toEqual({
      appId: "a",
      appSecret: "s",
      defaultChatId: "c",
    });
    expect(
      loadFeishuConfig({ LEARNLOOP_FEISHU_APP_ID: "a", LEARNLOOP_FEISHU_APP_SECRET: "s", LEARNLOOP_FEISHU_CHAT_ID: "c", LEARNLOOP_FEISHU_ENCRYPT_KEY: "k" }),
    ).toEqual({ appId: "a", appSecret: "s", defaultChatId: "c", encryptKey: "k" });
  });
});

describe("parseEvent（哪些消息处理、归到哪个话题）", () => {
  it("单聊文字 → feishu:chat:<chat_id>，@占位符去掉", () => {
    expect(
      parseEvent(event({ message_id: "m1", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "@_user_1 来一题" }) })),
    ).toEqual({ kind: "text", threadKey: "feishu:chat:oc_1", messageId: "m1", text: "来一题" });
  });

  it("话题里的消息 → feishu:topic:<root_id>（群里的话题也处理）", () => {
    expect(
      parseEvent(event({ message_id: "m2", root_id: "root_9", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "dp[i]" }) })),
    ).toMatchObject({ kind: "text", threadKey: "feishu:topic:root_9" });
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
    });
    expect(parseEvent(event({ message_id: "m6", chat_id: "oc_1", chat_type: "p2p", message_type: "image", content: JSON.stringify({ image_key: "img" }) }))).toBeUndefined();
    expect(parseEvent(event({ message_id: "m7", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: "not json" }))).toBeUndefined();
    expect(parseEvent(null)).toBeUndefined();
  });
});

describe("createFeishuChannel（假的传输层）", () => {
  const calls: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
  let handler: ((event: unknown) => void) | undefined;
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
    closed = 0;
    feishu = createFeishuChannel(CONFIG, {
      domain: "https://feishu.test/",
      transport: {
        listen: (_config, h) => {
          handler = h;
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

  it("start 之后，单聊文字事件变成入站消息；stop 关掉连接", async () => {
    const ch = open();
    const got: unknown[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    handler?.(event({ message_id: "m1", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "来一题" }) }));
    await new Promise((r) => setImmediate(r));
    expect(got).toEqual([{ id: "m1", threadKey: "feishu:chat:oc_1", text: "来一题" }]);
    expect(calls).toEqual([]);
    ch.stop();
    expect(closed).toBe(1);
  });

  it("语音：先取 token，再带 token 下载，然后作为语音入站", async () => {
    const ch = open();
    const got: unknown[] = [];
    ch.channel.onMessage?.(async (m) => {
      got.push(m);
    });
    ch.start();
    handler?.(event({ message_id: "m5", chat_id: "oc_1", chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "file_vo" }) }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(got).toMatchObject([{ id: "m5", threadKey: "feishu:chat:oc_1", text: "", audio: { filename: "m5.ogg" } }]);
    expect(calls.map((c) => `${c.method} ${c.url} ${c.auth ?? "-"}`)).toEqual([
      "POST https://feishu.test/open-apis/auth/v3/tenant_access_token/internal -",
      "GET https://feishu.test/open-apis/im/v1/messages/m5/resources/file_vo?type=file Bearer t-ok",
    ]);
    expect(JSON.stringify(calls[0]?.body)).toBe(JSON.stringify({ app_id: "cli_x", app_secret: "sec" }));
  });

  it("发到话题里用 reply（留在话题内），发到单聊用 create；token 只取一次", async () => {
    const ch = open();
    await ch.channel.send("feishu:topic:root_9", { text: "✅ 通过" });
    await ch.channel.send("feishu:chat:oc_chat", { text: "📖 来一题" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://feishu.test/open-apis/auth/v3/tenant_access_token/internal",
      "POST https://feishu.test/open-apis/im/v2/messages/root_9/reply",
      "POST https://feishu.test/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(calls[1]?.body).toEqual({ msg_type: "text", content: JSON.stringify({ text: "✅ 通过" }), reply_in_thread: true });
    expect(calls[2]?.body).toEqual({ receive_id: "oc_chat", msg_type: "text", content: JSON.stringify({ text: "📖 来一题" }) });
    expect(calls[1]?.auth).toBe("Bearer t-ok");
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
});
