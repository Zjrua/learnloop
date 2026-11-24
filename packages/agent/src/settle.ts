/** 产出沉淀：check 通过的原子自动生成教材章节（d2l-study 文风）。
 *
 * content/<domain>/<atom>.md，幂等覆盖。章节包含：概念卡（KA 定义）+
 * 对话摘录（study 会话中的师生问答精华）+ 自测题（check 的 prompt）。
 */

import { dirname, join } from "node:path";
import type { Atom } from "@learnloop/core";
import type { Workspace } from "@learnloop/durable";
import type { LlmConfig } from "./llm.ts";
import { chat } from "./llm.ts";

export type SettleResult = {
  readonly path: string;
  readonly written: boolean;
};

/** 从 mastery 证据生成原子小结（无 LLM 时退化为模板文本）。 */
async function summarize(
  llm: LlmConfig,
  atom: Atom,
  evidenceNote: string,
): Promise<string> {
  try {
    return await chat(
      llm,
      [
        {
          role: "system",
          content: `你是教材编写员。把一个知识点的掌握记录整理成简明讲义小节，文风：直接、克制、面向复习（不是面向初学）。结构固定：
## 核心结论（2-4 条要点，每条一句话）
## 易错点（从检验记录推断，1-3 条）
## 复查建议（一句话：下次复习时先自问什么）
控制在 200 字内。不要客套、不要标题重复、不要 markdown 代码块包裹整体。`,
        },
        {
          role: "user",
          content: `知识点：${atom.title}（${atom.kind}）
检验标准：${atom.check.prompt}
最近检验结果与反馈：${evidenceNote}`,
        },
      ],
      2000,
    );
  } catch {
    return `## 核心结论\n- ${atom.check.prompt}\n\n（LLM 不可用，模板生成）`;
  }
}

export async function settleAtom(
  atom: Atom,
  workspace: Workspace,
  llm: LlmConfig,
  contentDir: string,
): Promise<SettleResult> {
  const mastery = await workspace.mastery();
  const record = mastery[atom.id];
  if (record === undefined || record.state !== "done") {
    return { path: "", written: false };
  }
  const lastNote =
    record.evidence.filter((e) => e.passed).at(-1)?.note ?? record.evidence.at(-1)?.note ?? "（无记录）";
  const summary = await summarize(llm, atom, lastNote);

  const slug = atom.id.replace("ka/", "");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const path = settledChapterPath(atom, contentDir);
  await mkdir(dirname(path), { recursive: true });

  const evidenceCount = record.evidence.length;
  const passedCount = record.evidence.filter((e) => e.passed).length;
  const frontMatter = `---
atom: ${atom.id}
kind: ${atom.kind}
deps: [${atom.deps.map((d) => `"${d}"`).join(", ")}]
mastered: ${record.lastPassedAt ?? "unknown"}
evidence: ${passedCount}/${evidenceCount} passed
---

`;

  const body = `# ${atom.title}

${summary}

## 自测（掌握标准）

${atom.check.prompt}

${atom.materials.length > 0 ? `## 材料\n${atom.materials.map((m) => `- ${m.type}: ${m.ref}`).join("\n")}\n` : ""}
> 由 LearnLoop 在 ${record.lastPassedAt} 掌握后自动生成。原子: \`${atom.id}\`
`;

  await writeFile(path, frontMatter + body, "utf8");
  return { path, written: true };
}

/** 一个原子沉淀下来的教材章节在哪：content/<concepts|algorithms>/<slug>.md。
 *  settleAtom 往这里写；陪学讲解时如果有，就把章节带上当依据。 */
export function settledChapterPath(atom: Atom, contentDir: string): string {
  const kindDir = atom.kind === "algorithm" ? "algorithms" : "concepts";
  return join(contentDir, kindDir, `${atom.id.replace("ka/", "")}.md`);
}
