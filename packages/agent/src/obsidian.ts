/** Obsidian 单向只读投影引擎：把 atoms/*.yaml + durable 掌握证据投影为可读、可连、可复习的 vault。
 *
 * 产物（全部落在 <vault>/<folder>/ 下，默认 folder = "LearnLoop"，可重复执行、幂等覆盖）：
 *   Atoms/<slug>.md       一个原子 = 一篇笔记（扁平 frontmatter + 前置/后继 wikilink + 讲义 + 证据）
 *   Journal/<today>.md    今日计划（已存在则跳过，保住用户勾选与笔记）
 *   学习面板.base          Obsidian Bases 仪表盘（到期复习 / 四线总览 / 已掌握 / 待检验）
 *   学习地图.canvas        JSON Canvas 1.0 依赖图（列 = 拓扑深度，箭头 = 前置 → 后继，颜色 = 状态）
 *   <folder>.md           根 MOC 索引页（链接面板、地图、今日日记与各路线）
 *
 * 铁律：
 * - 单向只读投影：只接受 MasteryReader（来自 openSnapshot 或 EMPTY_READER），绝不以可写方式打开 SQLite。
 * - 防剧透：绝不写入 check.verify 或 check.answer；`## 讲义` 严格在 state === "done" 时才展开。
 * - 用户区保护：笔记中 `%% ll:user:start %%` 与 `%% ll:user:end %%` 之间的内容重导出时原样保留。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { deriveStates, localDate, type Atom, type Graph, type MasteryState } from "@learnloop/core";
import type { AtomMastery, InterestValue, MasteryReader, MasteryValue } from "@learnloop/durable";
import { planDay, type DailyPlan } from "./plan.ts";
import { scheduleOf } from "./review.ts";

const DAY_MS = 86_400_000;
export const DEFAULT_OBSIDIAN_FOLDER = "LearnLoop";
export const USER_BLOCK_START = "%% ll:user:start %%";
export const USER_BLOCK_END = "%% ll:user:end %%";
export const DEFAULT_USER_PLACEHOLDER = "（在 Obsidian 里写你的理解、类比、疑问；重新导出会保留这一段。）";

const STATE_ICON: Record<MasteryState, string> = {
  done: "✅",
  learning: "🔥",
  ready: "▶️",
  locked: "🔒",
};

const STATE_LABEL: Record<MasteryState, string> = {
  done: "已掌握",
  learning: "学习中",
  ready: "可学",
  locked: "未解锁",
};

const KIND_LABEL: Record<Atom["kind"], string> = {
  concept: "概念",
  algorithm: "算法",
  derivation: "推导",
  "project-skill": "项目技能",
};

const CHECK_LABEL: Record<Atom["check"]["type"], string> = {
  quiz: "问答",
  feynman: "费曼讲解",
  "code-problem": "代码题",
  derivation: "推导",
};

export type CanvasStateKey = MasteryState | "due";

export const CANVAS_COLOR: Record<CanvasStateKey, string> = {
  done: "#2E7D32",
  learning: "#EF6C00",
  ready: "#1565C0",
  locked: "#6D6D6D",
  due: "#C62828",
};

export type CanvasNode = {
  readonly id: string;
  readonly type: "text";
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
};

export type CanvasEdge = {
  readonly id: string;
  readonly fromNode: string;
  readonly toNode: string;
  readonly fromSide: "right";
  readonly toSide: "left";
  readonly fromEnd: "none";
  readonly toEnd: "arrow";
  readonly color: string;
};

export type ExportObsidianOptions = {
  readonly graph: Graph;
  readonly reader: MasteryReader;
  readonly vaultDir: string;
  readonly folder?: string;
  readonly today?: string;
  readonly dryRun?: boolean;
  readonly prune?: boolean;
  readonly contentDir?: string;
};

export type ExportObsidianStats = {
  readonly atoms: number;
  readonly done: number;
  readonly learning: number;
  readonly ready: number;
  readonly locked: number;
  readonly due: number;
  readonly canvasNodes: number;
  readonly canvasEdges: number;
};

export type ExportObsidianResult = {
  readonly rootDir: string;
  readonly today: string;
  readonly dryRun: boolean;
  readonly written: readonly string[];
  readonly skipped: readonly string[];
  readonly pruned: readonly string[];
  readonly unchanged: readonly string[];
  readonly stats: ExportObsidianStats;
};

const slugOf = (atomId: string): string => atomId.replace(/^ka\//, "");

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addDays(isoDate: string, days: number): string {
  const parts = isoDate.slice(0, 10).split("-").map(Number);
  const y = parts[0] ?? 1970;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function daysBetween(later: string, earlier: string): number {
  return Math.round(
    (Date.parse(`${later.slice(0, 10)}T00:00:00Z`) - Date.parse(`${earlier.slice(0, 10)}T00:00:00Z`)) / DAY_MS,
  );
}

function stateOf(
  atomId: string,
  states: ReadonlyMap<string, MasteryState>,
  mastery: MasteryValue,
): MasteryState {
  return states.get(atomId) ?? mastery[atomId]?.state ?? "locked";
}

function reviewInfoOf(
  record: AtomMastery | undefined,
  today: string,
): { readonly due: string | undefined; readonly reviewDue: boolean; readonly overdueDays: number } {
  if (record?.lastPassedAt === undefined) {
    return { due: undefined, reviewDue: false, overdueDays: 0 };
  }
  const schedule = scheduleOf(record, new Date(`${today}T12:00:00Z`));
  if (schedule === undefined) {
    return { due: undefined, reviewDue: false, overdueDays: 0 };
  }
  const due = addDays(record.lastPassedAt, schedule.intervalDays);
  const reviewDue = due <= today;
  const overdueDays = reviewDue ? Math.max(0, daysBetween(today, due)) : 0;
  return { due, reviewDue, overdueDays };
}

/** 取 settle 生成的讲义正文（去掉 frontmatter、H1、自测/材料/页脚），保留核心结论/易错点/复查建议。 */
async function readSettled(atom: Atom, contentDir: string | undefined): Promise<string | undefined> {
  if (contentDir === undefined) return undefined;
  const dir = atom.kind === "algorithm" ? "algorithms" : "concepts";
  const path = join(contentDir, dir, `${slugOf(atom.id)}.md`);
  let md: string;
  try {
    md = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  const body = md
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .trim()
    .replace(/^# .*\r?\n/, "");
  const cut = body.search(/\r?\n## 自测/);
  const lesson = (cut >= 0 ? body.slice(0, cut) : body).trim();
  return lesson.length > 0 ? lesson : undefined;
}

function demoteHeadings(text: string): string {
  return text.replace(/^## /gm, "### ");
}

function callout(kind: string, title: string, lines: readonly string[], fold = false): string {
  const head = `> [!${kind}]${fold ? "-" : ""} ${title}`;
  const body = lines.map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n");
  return body.length > 0 ? `${head}\n${body}` : head;
}

function bulletLinks(ids: readonly string[], graph: Graph, emptyText: string): string[] {
  if (ids.length === 0) return [`- ${emptyText}`];
  return ids.map((id) => {
    const atom = graph.atoms.get(id);
    return `- [[${slugOf(id)}]]${atom !== undefined ? ` — ${atom.title}` : ""}`;
  });
}

export function extractUserBlock(existing: string | undefined): string {
  if (existing === undefined) return "";
  const start = existing.indexOf(USER_BLOCK_START);
  const end = existing.lastIndexOf(USER_BLOCK_END);
  const contentStart = start + USER_BLOCK_START.length;
  if (start < 0 || end < 0 || end < contentStart) {
    throw new Error(`已有文件缺少成对的 ${USER_BLOCK_START} / ${USER_BLOCK_END} 标记，拒绝覆盖`);
  }
  const userBlock = existing.slice(contentStart, end);
  return userBlock.trim() === DEFAULT_USER_PLACEHOLDER ? "" : userBlock;
}

export function renderAtomNote(input: {
  readonly atom: Atom;
  readonly graph: Graph;
  readonly states: ReadonlyMap<string, MasteryState>;
  readonly mastery: MasteryValue;
  readonly today: string;
  readonly settled: string | undefined;
  readonly userBlock: string;
}): string {
  const { atom, graph, states, mastery, today, settled, userBlock } = input;
  const slug = slugOf(atom.id);
  const record: AtomMastery | undefined = mastery[atom.id];
  const state = stateOf(atom.id, states, mastery);
  const line = atom.tags[0] ?? "misc";
  const evidence = record?.evidence ?? [];
  const passed = evidence.filter((e) => e.passed).length;
  const total = evidence.length;
  const { due, reviewDue, overdueDays } = reviewInfoOf(record, today);

  const tags = [...new Set(["learnloop/atom", line, ...atom.tags])];
  const deps = atom.deps;
  const dependents = [...(graph.dependents.get(atom.id) ?? [])].sort((a, b) => {
    const ia = graph.topoOrder.indexOf(a);
    const ib = graph.topoOrder.indexOf(b);
    return ia - ib;
  });

  // 扁平 frontmatter：绝不写入 check.verify 或 check.answer
  const frontmatter: Record<string, unknown> = {
    atom_id: atom.id,
    title: atom.title,
    kind: atom.kind,
    line,
    state,
    evidence_passed: passed,
    evidence_total: total,
    estimate_min: atom.estimateMin,
    check_type: atom.check.type,
    review_due: reviewDue,
    overdue_days: overdueDays,
    deps: deps.map(slugOf),
    unlocks: dependents.map(slugOf),
    tags,
    aliases: [atom.id],
    ...(record?.lastPassedAt !== undefined ? { last_passed: record.lastPassedAt } : {}),
    ...(state === "done" && record?.lastPassedAt !== undefined ? { mastered: record.lastPassedAt } : {}),
    ...(due !== undefined ? { due } : {}),
  };
  const fmText = stringify(frontmatter, { lineWidth: 0 }).trimEnd();

  const statusLines: string[] = [
    `${STATE_ICON[state]} **${STATE_LABEL[state]}** · 证据 ${passed}/${total} · 约 ${atom.estimateMin} 分钟`,
    `线 \`${line}\` · 类型 ${KIND_LABEL[atom.kind]} · 检验 \`${atom.check.type}\``,
  ];
  if (record === undefined) {
    statusLines.push("尚未开始。前置齐备后自动进入「可学」。");
  } else if (record.lastPassedAt === undefined) {
    statusLines.push(`已有 ${total} 条证据，尚无通过记录。`);
  } else {
    const dueText =
      due === undefined ? "—" : reviewDue ? `${due}（已过期 ${overdueDays} 天）` : due;
    statusLines.push(`最近通过 ${record.lastPassedAt} · 下次复习 ${dueText}`);
  }

  const parts: string[] = [];
  parts.push(`# ${atom.title}`, "");
  parts.push(
    callout("abstract", `掌握标准 · ${CHECK_LABEL[atom.check.type]}`, atom.check.prompt.split(/\r?\n/)),
    "",
  );
  parts.push(callout("info", "状态", statusLines, true), "");
  parts.push("## 前置", ...bulletLinks(deps, graph, "（起点原子）"), "");
  parts.push("## 解锁", ...bulletLinks(dependents, graph, "（暂无下游）"), "");

  if (atom.materials.length > 0) {
    parts.push("## 材料");
    for (const m of atom.materials) {
      parts.push(
        /^https?:\/\//.test(m.ref) ? `- ${m.type}: [${m.ref}](${m.ref})` : `- ${m.type}: \`${m.ref}\``,
      );
    }
    parts.push("");
  }

  parts.push("## 讲义");
  if (state !== "done") {
    parts.push("> 🔒 掌握后解锁：检验前先看结论会破坏检索练习的效果。");
  } else if (settled !== undefined) {
    parts.push(demoteHeadings(settled));
  } else {
    parts.push("> 尚未沉淀。运行 `learnloop settle " + slug + "` 生成。");
  }
  parts.push("");

  parts.push("## 学习记录");
  if (evidence.length === 0) {
    parts.push("- （暂无证据）");
  } else {
    for (let i = evidence.length - 1; i >= 0; i--) {
      const e = evidence[i]!;
      const note = e.note?.replace(/\s+/g, " ").slice(0, 160);
      parts.push(
        `- \`${e.at}\` ${e.passed ? "✅" : "❌"} \`${e.check}\`${note !== undefined && note.length > 0 ? ` — ${note}` : ""}`,
      );
    }
  }
  parts.push("");

  const preservedUserBlock = userBlock.length > 0 ? userBlock : `\n${DEFAULT_USER_PLACEHOLDER}\n`;
  parts.push("## 我的笔记", "", `${USER_BLOCK_START}${preservedUserBlock}${USER_BLOCK_END}`, "");
  parts.push(`%% 由 learnloop 导出 · ${atom.id} · ${today} %%`, "");

  return `---\n${fmText}\n---\n\n${parts.join("\n")}`;
}

export const BASE_TEMPLATE = `# LearnLoop 学习面板 — 由 learnloop export 生成
filters: 'file.hasTag("learnloop/atom")'

formulas:
  state_icon: 'if(state == "done", "✅", if(state == "learning", "🔥", if(state == "ready", "▶️", "🔒")))'

properties:
  state:
    displayName: 状态
  line:
    displayName: 线
  kind:
    displayName: 类型
  evidence_passed:
    displayName: 通过
  evidence_total:
    displayName: 证据
  due:
    displayName: 到期
  overdue_days:
    displayName: 过期天数
  estimate_min:
    displayName: 预计分钟
  check_type:
    displayName: 检验
  formula.state_icon:
    displayName: ""

views:
  - type: table
    name: 到期复习
    filters: 'review_due == true'
    order:
      - file.name
      - due
      - overdue_days
      - line

  - type: table
    name: 四线总览
    order:
      - file.name
      - formula.state_icon
      - state
      - line
      - kind
      - evidence_passed
      - evidence_total
      - due
    groupBy:
      property: line
      direction: ASC

  - type: cards
    name: 已掌握
    filters: 'state == "done"'
    order:
      - file.name
      - line
      - mastered

  - type: table
    name: 待检验
    filters: 'state == "ready" || state == "learning"'
    order:
      - file.name
      - formula.state_icon
      - state
      - line
      - kind
      - estimate_min
      - check_type
`;

export function renderCanvas(
  graph: Graph,
  states: ReadonlyMap<string, MasteryState>,
  mastery: MasteryValue,
  today: string,
): { readonly nodes: readonly CanvasNode[]; readonly edges: readonly CanvasEdge[] } {
  const nodeId = (slug: string): string =>
    createHash("sha1").update(`node:${slug}`).digest("hex").slice(0, 16);
  const edgeId = (from: string, to: string): string =>
    createHash("sha1").update(`edge:${from}->${to}`).digest("hex").slice(0, 16);

  const depth = new Map<string, number>();
  for (const id of graph.topoOrder) {
    const atom = graph.atoms.get(id);
    if (atom === undefined) continue;
    depth.set(
      id,
      atom.deps.length === 0 ? 0 : Math.max(...atom.deps.map((d) => (depth.get(d) ?? 0) + 1)),
    );
  }

  const columns = new Map<number, Atom[]>();
  for (const id of graph.topoOrder) {
    const atom = graph.atoms.get(id);
    if (atom === undefined) continue;
    const d = depth.get(id) ?? 0;
    const list = columns.get(d) ?? [];
    list.push(atom);
    columns.set(d, list);
  }
  for (const list of columns.values()) {
    list.sort(
      (a, b) => (a.tags[0] ?? "misc").localeCompare(b.tags[0] ?? "misc") || a.id.localeCompare(b.id),
    );
  }

  const nodes: CanvasNode[] = [
    {
      id: nodeId("__title__"),
      type: "text",
      text: "# LearnLoop 依赖地图\n列 = 拓扑深度 · 箭头 = 前置 → 后继 · 颜色 = 状态（绿=已掌握 / 红=到期 / 橙=学习中 / 蓝=可学 / 灰=未解锁）",
      x: 20,
      y: 20,
      width: 720,
      height: 96,
      color: "#8E8E8E",
    },
  ];

  for (const [d, atoms] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    atoms.forEach((atom, index) => {
      const state = stateOf(atom.id, states, mastery);
      const { reviewDue } = reviewInfoOf(mastery[atom.id], today);
      const colorKey: CanvasStateKey = reviewDue ? "due" : state;
      const badge = reviewDue ? `⏰ 到期（${STATE_LABEL[state]}）` : `${STATE_ICON[state]} ${STATE_LABEL[state]}`;
      nodes.push({
        id: nodeId(slugOf(atom.id)),
        type: "text",
        text: `**${atom.title}**\n${atom.tags[0] ?? "misc"} · ${badge}\n[[${slugOf(atom.id)}]]`,
        x: 20 + d * 320,
        y: 160 + index * 150,
        width: 270,
        height: 112,
        color: CANVAS_COLOR[colorKey],
      });
    });
  }

  const edges: CanvasEdge[] = [];
  for (const atom of graph.atoms.values()) {
    for (const dep of new Set(atom.deps)) {
      edges.push({
        id: edgeId(slugOf(dep), slugOf(atom.id)),
        fromNode: nodeId(slugOf(dep)),
        toNode: nodeId(slugOf(atom.id)),
        fromSide: "right",
        toSide: "left",
        fromEnd: "none",
        toEnd: "arrow",
        color: "#9E9E9E",
      });
    }
  }

  const ids = new Set(nodes.map((n) => n.id));
  if (ids.size !== nodes.length) throw new Error("canvas 节点 id 冲突");
  for (const e of edges) {
    if (!ids.has(e.fromNode) || !ids.has(e.toNode)) throw new Error(`canvas 边引用悬空: ${e.id}`);
  }
  return { nodes, edges };
}

export function renderJournal(input: { readonly today: string; readonly plan: DailyPlan }): string {
  const { today, plan } = input;
  const parts: string[] = [];
  parts.push("---", `date: ${today}`, "tags:", "  - learnloop/journal", "---", "");
  parts.push(`# ${today} · 学习计划`, "");
  parts.push(
    callout("tip", "今日建议线", [
      plan.suggested.length > 0 ? plan.suggested.map((p) => p.line).join(" · ") : "无",
      ...plan.reasons,
    ]),
    "",
  );

  parts.push("## 今日任务", "");
  if (plan.suggested.length === 0) parts.push("- （没有 ready 或到期项）", "");
  for (const linePlan of plan.suggested) {
    parts.push(`### ${linePlan.line}`, "");
    for (const atom of linePlan.ready) {
      parts.push(`- [ ] [[${slugOf(atom.id)}]] — ${atom.title}（~${atom.estimateMin}min）`);
    }
    for (const due of linePlan.due) {
      parts.push(
        `- [ ] 复习 [[${slugOf(due.atom.id)}]] — ${due.atom.title}（已过期 ${Math.abs(due.schedule.dueInDays)} 天）`,
      );
    }
    if (linePlan.ready.length === 0 && linePlan.due.length === 0) parts.push("- （该线暂无可学/到期项）");
    parts.push("");
  }

  if (plan.otherDue.length > 0) {
    parts.push("## 其他线到期", "");
    for (const due of plan.otherDue) {
      parts.push(
        `- [ ] 复习 [[${slugOf(due.atom.id)}]] — ${due.atom.title}（已过期 ${Math.abs(due.schedule.dueInDays)} 天）`,
      );
    }
    parts.push("");
  }

  parts.push("## 四线记录", "", "```text", plan.progressRow, "```", "");
  parts.push("## 今日笔记", "", USER_BLOCK_START, "", USER_BLOCK_END, "");
  return parts.join("\n");
}

type LineSummary = {
  readonly line: string;
  readonly total: number;
  readonly done: number;
  readonly ready: number;
  readonly sampleSlug: string;
};

function summarizeLines(
  graph: Graph,
  states: ReadonlyMap<string, MasteryState>,
  mastery: MasteryValue,
): readonly LineSummary[] {
  const byLine = new Map<string, { total: number; done: number; ready: number; sampleSlug: string }>();
  for (const atomId of graph.topoOrder) {
    const atom = graph.atoms.get(atomId);
    if (atom === undefined) continue;
    const line = atom.tags[0] ?? "misc";
    const entry = byLine.get(line) ?? { total: 0, done: 0, ready: 0, sampleSlug: slugOf(atom.id) };
    entry.total += 1;
    const st = stateOf(atom.id, states, mastery);
    if (st === "done") entry.done += 1;
    if (st === "ready") entry.ready += 1;
    byLine.set(line, entry);
  }
  return [...byLine.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([line, info]) => ({ line, ...info }));
}

export function renderIndex(input: {
  readonly folder: string;
  readonly today: string;
  readonly journalExists: boolean;
  readonly stats: ExportObsidianStats;
  readonly lines: readonly LineSummary[];
}): string {
  const lineBullets =
    input.lines.length > 0
      ? input.lines
          .map(
            (l) =>
              `- \`${l.line}\`：${l.done}/${l.total} 已掌握 · ${l.ready} 可学（起点 [[${l.sampleSlug}]]）`,
          )
          .join("\n")
      : "- （暂无路线）";

  return `# ${input.folder}

> 本库由 \`learnloop export\` 单向只读投影生成：一份「可读、可连、可复习」的视图。
> 原子的唯一真相在 \`atoms/*.yaml\`，掌握状态的唯一真相在 \`~/.learnloop/learnloop.sqlite\`。

## 今日

- ${input.journalExists ? `[[Journal/${input.today}|${input.today} 学习计划]]（已存在，未覆盖）` : `[[Journal/${input.today}|${input.today} 学习计划]]`}
- 原子 ${input.stats.atoms} · 已掌握 ${input.stats.done} · 学习中 ${input.stats.learning} · 可学 ${input.stats.ready} · 未解锁 ${input.stats.locked} · 到期 ${input.stats.due}

## 路线

${lineBullets}

## 面板

- [[学习面板.base]]

![[学习面板.base#待检验]]

![[学习面板.base#到期复习]]

## 地图

- [[学习地图.canvas]]

![[学习地图.canvas]]

## 终端命令

\`\`\`bash
learnloop plan                  # 今日计划（≤2 线 + 到期复习）
learnloop study <slug>          # 苏格拉底陪学；/check 进入检验
learnloop check <slug>          # 直接检验：跑测试 / judge 讲解
learnloop review                # 到期复习清单
learnloop settle <slug>         # done 后沉淀讲义
learnloop export --vault <dir>  # 刷新 Obsidian 投影
\`\`\`

> 看完笔记在这里写、检验回终端跑：Obsidian 负责「连接与复盘」，CLI 负责「检索与判分」。
`;
}

async function readIfExists(path: string): Promise<string | undefined> {
  if (!existsSync(path)) return undefined;
  return readFile(path, "utf8");
}

/** 将原子图与只读 MasteryReader 投影到 Obsidian vault。
 *  `dryRun: true` 时只计算完整计划，不创建目录、不写入也不删除任何文件。 */
export async function exportObsidian(options: ExportObsidianOptions): Promise<ExportObsidianResult> {
  const { graph, reader } = options;
  const folder = options.folder ?? DEFAULT_OBSIDIAN_FOLDER;
  const today = options.today ?? localDate();
  const dryRun = options.dryRun ?? false;
  const prune = options.prune ?? false;
  const rootDir = join(resolve(options.vaultDir), folder);
  const atomsDir = join(rootDir, "Atoms");
  const journalDir = join(rootDir, "Journal");

  const mastery = await reader.mastery();
  let interest: InterestValue | undefined;
  try {
    interest = await reader.interest();
  } catch {
    interest = undefined;
  }

  const direct = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) direct.set(atomId, record.state);
  const states = deriveStates(graph, direct);

  const written: string[] = [];
  const skipped: string[] = [];
  const pruned: string[] = [];
  const unchanged: string[] = [];
  const writes: Array<{ readonly abs: string; readonly rel: string; readonly content: string }> = [];

  const validSlugs = new Set<string>();
  const statsCounts = { done: 0, learning: 0, ready: 0, locked: 0, due: 0 };

  for (const atom of graph.atoms.values()) {
    const slug = slugOf(atom.id);
    validSlugs.add(slug);

    const state = stateOf(atom.id, states, mastery);
    statsCounts[state] += 1;
    if (reviewInfoOf(mastery[atom.id], today).reviewDue) statsCounts.due += 1;

    const abs = join(atomsDir, `${slug}.md`);
    const rel = `Atoms/${slug}.md`;
    const existing = await readIfExists(abs);
    const settled = state === "done" ? await readSettled(atom, options.contentDir) : undefined;
    const note = renderAtomNote({
      atom,
      graph,
      states,
      mastery,
      today,
      settled,
      userBlock: extractUserBlock(existing),
    });

    // 自检：frontmatter 必须能被 YAML 解析
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(note);
    if (fmMatch?.[1] === undefined) throw new Error(`${slug}: frontmatter 缺失`);
    parse(fmMatch[1]);

    if (existing === note) {
      unchanged.push(rel);
    } else {
      writes.push({ abs, rel, content: note });
      written.push(rel);
    }
  }

  // Canvas
  const canvas = renderCanvas(graph, states, mastery, today);
  const canvasContent = `${JSON.stringify(canvas, null, 2)}\n`;
  const canvasAbs = join(rootDir, "学习地图.canvas");
  const canvasRel = "学习地图.canvas";
  if ((await readIfExists(canvasAbs)) === canvasContent) {
    unchanged.push(canvasRel);
  } else {
    writes.push({ abs: canvasAbs, rel: canvasRel, content: canvasContent });
    written.push(canvasRel);
  }

  // Bases
  parse(BASE_TEMPLATE);
  const baseAbs = join(rootDir, "学习面板.base");
  const baseRel = "学习面板.base";
  if ((await readIfExists(baseAbs)) === BASE_TEMPLATE) {
    unchanged.push(baseRel);
  } else {
    writes.push({ abs: baseAbs, rel: baseRel, content: BASE_TEMPLATE });
    written.push(baseRel);
  }

  // Journal/<today>.md：已存在则跳过，保住用户勾选与笔记
  const journalAbs = join(journalDir, `${today}.md`);
  const journalRel = `Journal/${today}.md`;
  const journalExists = existsSync(journalAbs);
  if (journalExists) {
    skipped.push(journalRel);
  } else {
    const plan = planDay({
      graph,
      states,
      mastery,
      today,
      ...(interest !== undefined ? { interest } : {}),
    });
    writes.push({ abs: journalAbs, rel: journalRel, content: renderJournal({ today, plan }) });
    written.push(journalRel);
  }

  // Root MOC index
  const stats: ExportObsidianStats = {
    atoms: graph.atoms.size,
    done: statsCounts.done,
    learning: statsCounts.learning,
    ready: statsCounts.ready,
    locked: statsCounts.locked,
    due: statsCounts.due,
    canvasNodes: canvas.nodes.length,
    canvasEdges: canvas.edges.length,
  };
  const indexContent = renderIndex({
    folder,
    today,
    journalExists,
    stats,
    lines: summarizeLines(graph, states, mastery),
  });
  const indexAbs = join(rootDir, `${folder}.md`);
  const indexRel = `${folder}.md`;
  if ((await readIfExists(indexAbs)) === indexContent) {
    unchanged.push(indexRel);
  } else {
    writes.push({ abs: indexAbs, rel: indexRel, content: indexContent });
    written.push(indexRel);
  }

  // Prune：仅清理 Atoms/ 下不再存在于原子图中的生成 .md 文件，绝不删除 Atoms/ 之外的文件
  const toPrune: Array<{ readonly abs: string; readonly rel: string }> = [];
  if (prune && existsSync(atomsDir)) {
    const entries = await readdir(atomsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const slug = entry.name.slice(0, -3);
      if (!validSlugs.has(slug)) {
        const rel = `Atoms/${entry.name}`;
        toPrune.push({ abs: join(atomsDir, entry.name), rel });
        pruned.push(rel);
      }
    }
  }

  if (!dryRun) {
    await mkdir(atomsDir, { recursive: true });
    await mkdir(journalDir, { recursive: true });
    for (const item of writes) {
      await mkdir(dirname(item.abs), { recursive: true });
      await writeFile(item.abs, item.content, "utf8");
    }
    for (const item of toPrune) {
      await rm(item.abs, { force: true });
    }
  }

  return {
    rootDir,
    today,
    dryRun,
    written,
    skipped,
    pruned,
    unchanged,
    stats,
  };
}
