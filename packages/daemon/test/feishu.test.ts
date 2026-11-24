import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FeishuChannel } from "../src/feishu.ts";
import { describeError } from "../src/errors.ts";
import { createFeishuChannel, loadFeishuConfig, parseEvent } from "../src/feishu.ts";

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
      "POST https://feishu.test/open-apis/im/v2/messages/root_9/reply",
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
        listen: (_config, _handler, _onError, onConnected) => {
          onConnected();
          return { close() {} };
        },
        fetch: fakeFetch(ok),
      },
    });
    feishu.start();
    expect(logs).toContain("已连上飞书长连接，等待消息");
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
    expect(replies[0]?.body).toEqual({ receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "这种消息我还看不懂，发文字或语音就好。" }) });
  });
});
