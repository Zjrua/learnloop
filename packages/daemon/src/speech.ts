/** 把回复正文整理成适合口头播报的语音分段。
 *
 * 长讲解直接整段合成会太长、不方便在通勤时逐段听；拆成每段约 150–260 字（30–50 秒）的多条语音，
 * 代码块、链接和 Markdown 符号做口语化清理，文字/代码细节留在配套卡片里对照。 */

/** 清理 Markdown 与代码块，使其适合 TTS 朗读。 */
export function cleanForSpeech(raw: string): string {
  return raw
    // 围栏代码块不要逐字读符号，提示看卡片即可
    .replace(/```[\s\S]*?```/g, "（具体代码见文字卡片）")
    // 链接保留文字
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // 裸 URL 去掉
    .replace(/https?:\/\/\S+/g, "")
    // 行内代码 / 加粗 / 斜体 / 标题 / 引用符号去掉
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    // 常见表情符号去掉，避免 TTS 读出怪音
    .replace(/[📖🔁✅💡⚠️🎙️📊▶️⏰🔥🔒🔗]/gu, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 按语义段落与句末标点切分成多段，每段不超过 maxChars（默认 220 字），最多 maxSegments 段。 */
export function splitForSpeech(raw: string, maxChars = 220, maxSegments = 4): string[] {
  const cleaned = cleanForSpeech(raw);
  if (cleaned === "") return [];
  if (cleaned.length <= maxChars) return [cleaned];

  // 先按自然段分，再把超长段落按句末标点拆开
  const units: string[] = [];
  for (const para of cleaned.split(/\n+/).map((p) => p.trim()).filter(Boolean)) {
    if (para.length <= maxChars) {
      units.push(para);
      continue;
    }
    const sentences = para.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? [para];
    for (const s of sentences) {
      const trimmed = s.trim();
      if (trimmed === "") continue;
      if (trimmed.length <= maxChars) {
        units.push(trimmed);
      } else {
        for (let i = 0; i < trimmed.length; i += maxChars) {
          units.push(trimmed.slice(i, i + maxChars));
        }
      }
    }
  }

  const chunks: string[] = [];
  let buf = "";
  for (const unit of units) {
    const joined = buf === "" ? unit : `${buf}\n${unit}`;
    if (joined.length <= maxChars) {
      buf = joined;
    } else {
      if (buf !== "") chunks.push(buf);
      buf = unit;
    }
  }
  if (buf !== "") chunks.push(buf);

  if (chunks.length <= maxSegments) return chunks;
  // 超过段数上限时把余下合并到最后一段并提示看文字卡片
  const head = chunks.slice(0, maxSegments - 1);
  const tail = `${chunks[maxSegments - 1] ?? ""}。其余细节可以看文字卡片。`;
  return [...head, tail];
}
