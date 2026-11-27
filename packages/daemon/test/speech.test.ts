import { describe, expect, it } from "vitest";
import { cleanForSpeech, splitForSpeech } from "../src/speech.ts";

describe("speech（语音播报文本清理与分段）", () => {
  it("清理代码块、链接、加粗与表情，保留自然语义", () => {
    const raw = "📖 **核心思想**\n\n参考 [文档](https://example.com)。\n```json\n{\"a\": 1}\n```\n用 `tool_calls` 协议。";
    const cleaned = cleanForSpeech(raw);
    expect(cleaned).toContain("核心思想");
    expect(cleaned).toContain("（具体代码见文字卡片）");
    expect(cleaned).toContain("用 tool_calls 协议");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain("```");
  });

  it("长文本按句/段切分成多条适中长度的语音，且不超过段数上限", () => {
    const long = Array.from({ length: 18 }, (_, i) => `第${i + 1}步是把上下文拼好发给模型，再解析返回结构。`).join("\n");
    const chunks = splitForSpeech(long, 80, 4);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThanOrEqual(4);
    expect(chunks.at(-1)).toContain("其余细节可以看文字卡片");
  });
});
