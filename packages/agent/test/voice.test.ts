import { afterEach, describe, expect, it } from "vitest";
import {
  deepseekAsr,
  deepseekTts,
  fetchPageText,
  loadVoiceConfig,
  webChat,
} from "../src/voice.ts";

const CONFIG = { baseUrl: "https://api.deepseek.com", apiKey: "k" };
const realFetch = globalThis.fetch;

type Call = { url: string; method: string | undefined; headers: Record<string, string>; body: unknown };
const calls: Call[] = [];

/** 换掉全局 fetch：记录请求，按 path 返回预设响应。 */
function stubFetch(responder: (call: Call) => Response): void {
  calls.length = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body,
    };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("loadVoiceConfig", () => {
  it("没有 DEEPSEEK_API_KEY 就不开语音", () => {
    expect(loadVoiceConfig({})).toBeUndefined();
    expect(loadVoiceConfig({ DEEPSEEK_API_KEY: "" })).toBeUndefined();
  });

  it("默认官方地址；自定义地址去掉末尾斜杠", () => {
    expect(loadVoiceConfig({ DEEPSEEK_API_KEY: "k" })).toEqual(CONFIG);
    expect(loadVoiceConfig({ DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://x.y/" })?.baseUrl).toBe("https://x.y");
  });
});

describe("deepseekAsr（POST /v1/tools/asr）", () => {
  it("multipart 的 file 字段 + Bearer；文本在 text 里", async () => {
    stubFetch(() => json({ request_id: "r", text: "爬楼梯的状态定义", duration_ms: 3200 }));
    const text = await deepseekAsr(CONFIG)({ bytes: new Uint8Array([1, 2, 3]), filename: "a.wav" });
    expect(text).toBe("爬楼梯的状态定义");
    expect(calls[0]?.url).toBe("https://api.deepseek.com/v1/tools/asr");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k");
    const file = (calls[0]?.body as FormData).get("file");
    expect(file).toBeInstanceOf(Blob);
    expect(file).toMatchObject({ name: "a.wav", size: 3 });
  });

  it("非 2xx 或没有 text 都抛错", async () => {
    stubFetch(() => new Response("nope", { status: 413 }));
    await expect(deepseekAsr(CONFIG)({ bytes: new Uint8Array(), filename: "a.wav" })).rejects.toThrow(/语音识别 413/);
    stubFetch(() => json({ request_id: "r" }));
    await expect(deepseekAsr(CONFIG)({ bytes: new Uint8Array(), filename: "a.wav" })).rejects.toThrow(/没有 text/);
  });
});

describe("deepseekTts（POST /v1/tools/tts）", () => {
  it("JSON 请求体，响应体就是音频", async () => {
    stubFetch(() => new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-type": "audio/wav" } }));
    const audio = await deepseekTts(CONFIG)("你好");
    expect([...audio.bytes]).toEqual([9, 9]);
    expect(audio.mime).toBe("audio/wav");
    expect(calls[0]?.url).toBe("https://api.deepseek.com/v1/tools/tts");
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({ text: "你好", voice_id: "stella" });
  });
});

describe("webChat（对话里声明服务端联网工具）", () => {
  it("tools 里声明两个工具；引用去重后放进 sources", async () => {
    stubFetch(() =>
      json({
        choices: [
          {
            message: {
              content: "答案",
              annotations: [
                { type: "url_citation", url_citation: { url: "https://a.com/1", title: "A" } },
                { type: "url_citation", url_citation: { url: "https://a.com/1", title: "A" } },
                { type: "url_citation", url_citation: { url: "https://b.com/2", title: "B" } },
              ],
            },
          },
        ],
      }),
    );
    const answer = await webChat(CONFIG, [{ role: "user", content: "问点事" }]);
    expect(answer.text).toBe("答案");
    expect(answer.sources).toEqual(["https://a.com/1", "https://b.com/2"]);
    expect(JSON.parse(String(calls[0]?.body)).tools).toEqual([{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]);
  });

  it("空内容抛错", async () => {
    stubFetch(() => json({ choices: [{ message: { content: "" } }] }));
    await expect(webChat(CONFIG, [{ role: "user", content: "q" }])).rejects.toThrow(/空内容/);
  });
});

describe("fetchPageText（降级的读链接）", () => {
  it("去掉脚本、样式与标签，还原常见实体，压成一行", async () => {
    stubFetch(
      () =>
        new Response(
          "<html><head><style>body{}</style><title>T</title></head><body><script>var x=1;</script><h1>哈希表</h1><p>a &amp; b &lt;c&gt;&#20013;</p></body></html>",
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        ),
    );
    expect(await fetchPageText("https://x.com/a")).toBe("T 哈希表 a & b <c>中");
  });

  it("抓不到就抛错", async () => {
    stubFetch(() => new Response("", { status: 404 }));
    await expect(fetchPageText("https://x.com/none")).rejects.toThrow(/抓取 404/);
  });
});
