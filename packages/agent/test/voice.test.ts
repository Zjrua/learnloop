import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deepseekAsr,
  deepseekTts,
  fetchPageText,
  loadVoiceConfig,
  ocrImage,
  parseDocumentFile,
  stripOcrMarkup,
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

describe("stripOcrMarkup（清理 OCR 坐标与定位标记）", () => {
  it("去掉全角与半角 ref/det/box 坐标标签，保留公式与中文推导", () => {
    const raw = [
      "<｜ref｜>equation<｜/ref｜><｜det｜>[[100, 120, 480, 180]]<｜/det｜>",
      "$$p_j = \\frac{e^{z_j}}{\\sum_k e^{z_k}}$$",
      "<｜ref｜>由链式法则得 dL/dz_j = p_j - y_j<｜box｜>[[50, 200, 620, 260]]",
      "<|ref|>text<|/ref|><|box|>[[10, 300, 400, 340]]<|/box|>",
      "因此交叉熵配 softmax 梯度简洁。",
    ].join("\n");
    expect(stripOcrMarkup(raw)).toBe(
      "$$p_j = \\frac{e^{z_j}}{\\sum_k e^{z_k}}$$\n由链式法则得 dL/dz_j = p_j - y_j\n因此交叉熵配 softmax 梯度简洁。",
    );
  });

  it("ref 里包的是实际公式而非版面类型时保留正文", () => {
    expect(stripOcrMarkup("<｜ref｜>∇_w L = X^T(Xw - y) = 0<｜/ref｜><｜det｜>[[0,0,100,50]]<｜/det｜>")).toBe(
      "∇_w L = X^T(Xw - y) = 0",
    );
  });
});

describe("parseDocumentFile（POST /v1/files 与本地文本直读）", () => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-doc-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("本地 .md / .txt 直接读取，不发网络请求、不要求 API key", async () => {
    const mdPath = join(dir, "notes.md");
    writeFileSync(mdPath, "# Attention\n\nScaled dot-product attention.", "utf8");
    stubFetch(() => {
      throw new Error("should not call fetch");
    });
    const doc = await parseDocumentFile(mdPath, undefined);
    expect(doc).toEqual({ filename: "notes.md", text: "# Attention\n\nScaled dot-product attention." });
    expect(calls).toHaveLength(0);

    const bytesDoc = await parseDocumentFile(
      { bytes: new TextEncoder().encode("纯文本讲义"), filename: "lec.txt", mimeType: "text/plain" },
      undefined,
    );
    expect(bytesDoc).toEqual({ filename: "lec.txt", text: "纯文本讲义" });
  });

  it("PDF 上传至 POST /v1/files（带 purpose 与 Bearer），合并分页并清理坐标标签", async () => {
    stubFetch(() =>
      json({
        id: "file_123",
        pages: [
          { text: "<｜ref｜>title<｜/ref｜><｜det｜>[[0,0,10,10]]<｜/det｜>\n# Transformer" },
          { markdown: "Self-attention complexity is O(n^2 d)." },
        ],
      }),
    );
    const doc = await parseDocumentFile(
      { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), filename: "paper.pdf", mimeType: "application/pdf" },
      CONFIG,
    );
    expect(doc).toEqual({
      filename: "paper.pdf",
      text: "# Transformer\n\nSelf-attention complexity is O(n^2 d).",
      fileId: "file_123",
      purpose: "rich_layout_recognition",
      pageCount: 2,
    });
    expect(calls[0]?.url).toBe("https://api.deepseek.com/v1/files");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k");
    const form = calls[0]?.body as FormData;
    expect(form.get("purpose")).toBe("rich_layout_recognition");
    expect(form.get("file")).toMatchObject({ name: "paper.pdf", size: 4 });
  });

  it("支持显式指定 purpose，并兼容两步 /v1/files → /v1/files/:id/content", async () => {
    stubFetch((c) => {
      if (c.method === "POST") return json({ id: "file_2step" });
      return new Response("col1,col2\n1,2", { status: 200, headers: { "content-type": "text/markdown" } });
    });
    const doc = await parseDocumentFile(
      { bytes: new TextEncoder().encode("a,b"), filename: "data.csv" },
      CONFIG,
      { purpose: "user_data" },
    );
    expect(doc.text).toBe("col1,col2\n1,2");
    expect(doc.purpose).toBe("user_data");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.deepseek.com/v1/files",
      "GET https://api.deepseek.com/v1/files/file_2step/content",
    ]);
  });

  it("缺 key 或服务端非 2xx 均清晰报错", async () => {
    await expect(
      parseDocumentFile({ bytes: new Uint8Array([1]), filename: "slides.pptx" }, undefined),
    ).rejects.toThrow(/DEEPSEEK_API_KEY/);
    stubFetch(() => new Response("too large", { status: 413 }));
    await expect(
      parseDocumentFile({ bytes: new Uint8Array([1]), filename: "slides.pptx" }, CONFIG),
    ).rejects.toThrow(/文档解析 413/);
  });
});

describe("ocrImage（POST /v1/tools/ocr 与视觉模型回退）", () => {
  it("上传图片至 /v1/tools/ocr 并剥离坐标标记", async () => {
    stubFetch(() =>
      json({
        pages: [{ text: "<｜ref｜>equation<｜/ref｜><｜box｜>[[1,2,3,4]]\nL = -log p_t\ndL/dz_j = p_j - y_j" }],
      }),
    );
    const res = await ocrImage({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), filename: "deriv.png" }, CONFIG);
    expect(res.engine).toBe("ocr");
    expect(res.text).toBe("L = -log p_t\ndL/dz_j = p_j - y_j");
    expect(calls[0]?.url).toBe("https://api.deepseek.com/v1/tools/ocr");
    expect(calls[0]?.headers.Authorization).toBe("Bearer k");
    const file = (calls[0]?.body as FormData).get("file");
    expect(file).toMatchObject({ name: "deriv.png", size: 4 });
  });

  it("OCR 失败时若配置了 visionFallback，自动回退到 chat/completions image_url data URI 并剥离 think", async () => {
    stubFetch((c) => {
      if (c.url.endsWith("/v1/tools/ocr")) return new Response("service down", { status: 503 });
      return json({
        choices: [{ message: { content: "<think>reading handwriting</think>\n第一步：p_j = e^{z_j}/Z\n第二步：dL/dz_j = p_j - y_j" } }],
      });
    });
    const res = await ocrImage(
      { bytes: new Uint8Array([1, 2, 3]), filename: "hand.jpg", mimeType: "image/jpeg" },
      CONFIG,
      {
        visionFallback: {
          baseUrl: "https://vision.test/v1",
          apiKey: "vk",
          model: "qwen-vl",
        },
      },
    );
    expect(res.engine).toBe("vision");
    expect(res.text).toBe("第一步：p_j = e^{z_j}/Z\n第二步：dL/dz_j = p_j - y_j");
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.deepseek.com/v1/tools/ocr",
      "https://vision.test/v1/chat/completions",
    ]);
    const body = JSON.parse(String(calls[1]?.body)) as {
      model: string;
      messages: { content: { type: string; image_url?: { url: string } }[] }[];
    };
    expect(body.model).toBe("qwen-vl");
    expect(body.messages[0]?.content[1]?.image_url?.url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("无视觉回退时 OCR 失败直接抛错；无任何配置时抛错", async () => {
    stubFetch(() => new Response("bad image", { status: 400 }));
    await expect(ocrImage({ bytes: new Uint8Array([1]) }, CONFIG)).rejects.toThrow(/图片 OCR 400/);
    await expect(ocrImage({ bytes: new Uint8Array([1]) }, undefined)).rejects.toThrow(/DEEPSEEK_API_KEY/);
  });
});
