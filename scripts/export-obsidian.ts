#!/usr/bin/env node
/** Obsidian 投影：把 atoms/*.yaml + durable 掌握证据导出成一个可浏览的 vault。
 *
 * 产物（全部落在 <vault>/LearnLoop/ 下，可重复执行、幂等覆盖）：
 *   Atoms/<slug>.md       一个原子 = 一篇笔记（frontmatter 属性 + 前置/后继 wikilink + 讲义 + 证据）
 *   Journal/<today>.md    今日计划（已存在则跳过，保住你的勾选）
 *   学习面板.base          Bases 仪表盘：今日可学 / 到期复习 / 全部原子 / 已掌握
 *   学习地图.canvas        JSON Canvas 依赖图（列 = 拓扑深度，箭头 = 前置 → 后继）
 *   LearnLoop.md          索引页（嵌入面板与地图）
 *
 * 单向投影：YAML 仍是原子的唯一真相，SQLite 仍是掌握状态的唯一真相；
 * vault 是「阅读/连接/复盘」层，不参与判分。笔记里 `%% ll:user:start %%` 之间的
 * 用户笔记在重导出时原样保留。
 *
 * 用法：
 *   node --experimental-strip-types scripts/export-obsidian.ts --vault <dir>
 *        [--atoms atoms] [--db ~/.learnloop/learnloop.sqlite] [--today YYYY-MM-DD]
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parse, stringify } from "yaml";
import { deriveStates, type Atom, type Graph, type MasteryState } from "@learnloop/core";
import { Workspace, type AtomMastery, type MasteryValue } from "@learnloop/durable";
import { planDay, scheduleOf } from "@learnloop/agent";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadAtoms } from "../packages/cli/src/loader.ts";

const DAY_MS = 86_400_000;
const FOLDER = "LearnLoop";
const USER_BLOCK_START = "%% ll:user:start %%";
const USER_BLOCK_END = "%% ll:user:end %%";
const DEFAULT_USER_PLACEHOLDER = "（在 Obsidian 里写你的理解、类比、疑问；重新导出会保留这一段。）";

const USAGE = `把 learnloop 原子库投影成 Obsidian vault。

用法:
  node --experimental-strip-types scripts/export-obsidian.ts --vault <dir>
       [--atoms atoms] [--db ~/.learnloop/learnloop.sqlite] [--today YYYY-MM-DD]

产物（<vault>/LearnLoop/ 下）:
  Atoms/<slug>.md      原子笔记（属性 + 前置/后继链接 + 讲义 + 证据）
  Journal/<today>.md   今日计划（已存在则跳过）
  学习面板.base        Bases 仪表盘
  学习地图.canvas      JSON Canvas 依赖图
  LearnLoop.md         索引页

说明:
  - 单向投影：YAML 是原子真相，SQLite 是状态真相，vault 只读生成。
  - %% ll:user:start %% 与 %% ll:user:end %% 之间的用户笔记会保留。
  - 重复执行幂等；不会删除 vault 里的其他文件。`;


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

type Options = {
  readonly vault: string;
  readonly atomsDir: string;
  readonly db: string;
  readonly today: string;
  readonly folder: string;
};

const slugOf = (atomId: string): string => atomId.replace(/^ka\//, "");

function localToday(now = new Date()): string {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(later: string, earlier: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / DAY_MS);
}

function parseOptions(argv: readonly string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === undefined) continue;
    if (!key.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} 需要一个参数`);
    values.set(key, value);
    i += 1;
  }
  const vault = values.get("--vault");
  if (vault === undefined) {
    throw new Error(
      "缺少 --vault <dir>。示例：node scripts/export-obsidian.ts --vault C:/Users/me/Documents/learnloop-vault",
    );
  }
  const atomsArg = values.get("--atoms");
  const atomsDir =
    atomsArg !== undefined
      ? resolve(atomsArg)
      : existsSync(join(process.cwd(), "atoms"))
        ? join(process.cwd(), "atoms")
        : join(homedir(), ".learnloop", "atoms");
  const db = values.get("--db") ?? join(homedir(), ".learnloop", "learnloop.sqlite");
  return {
    vault: resolve(vault),
    atomsDir,
    db: resolve(db),
    today: values.get("--today") ?? localToday(),
    folder: values.get("--folder") ?? FOLDER,
  };
}

async function readMastery(db: string): Promise<MasteryValue> {
  if (!existsSync(db)) return {};
  // pi-durable 1.5 的 Session/SQLite storage 无 readOnly；schema 迁移与 WAL 写入只能落在副本上。
  const tempDir = await mkdtemp(join(tmpdir(), "learnloop-export-"));
  try {
    const snapshot = join(tempDir, "learnloop.sqlite");
    const source = new DatabaseSync(db, { readOnly: true });
    try {
      await backup(source, snapshot);
    } finally {
      source.close();
    }
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
    const workspace = await Workspace.open(createSession(await openNodeSqliteStorage(snapshot)), BACKGROUND_CONTEXT);
    try {
      return await workspace.mastery();
    } finally {
      await workspace.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function stateOf(
  atomId: string,
  states: ReadonlyMap<string, MasteryState>,
  mastery: MasteryValue,
): MasteryState {
  return states.get(atomId) ?? mastery[atomId]?.state ?? "locked";
}

/** 取 settle 生成的讲义正文（去掉 frontmatter、H1、自测/材料/页脚），保留核心结论/易错点/复查建议。 */
async function readSettled(atom: Atom, contentDir: string): Promise<string | undefined> {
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

function bulletLinks(
  ids: readonly string[],
  graph: Graph,
  emptyText: string,
): string[] {
  if (ids.length === 0) return [`- ${emptyText}`];
  return ids.map((id) => {
    const atom = graph.atoms.get(id);
    return `- [[${slugOf(id)}]]${atom !== undefined ? ` — ${atom.title}` : ""}`;
  });
}

function userBlockOf(existing: string | undefined): string {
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

function renderAtomNote(input: {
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
  const schedule =
    record !== undefined
      ? scheduleOf(record, new Date(`${today}T12:00:00Z`))
      : undefined;
  const due =
    record?.lastPassedAt !== undefined && schedule !== undefined
      ? addDays(record.lastPassedAt, schedule.intervalDays)
      : undefined;
  const reviewDue = due !== undefined && due <= today;
  const overdueDays = reviewDue && due !== undefined ? Math.max(0, daysBetween(today, due)) : 0;

  const tags = [...new Set(["learnloop/atom", line, ...atom.tags])];
  const deps = atom.deps;
  const dependents = [...(graph.dependents.get(atom.id) ?? [])].sort((a, b) => {
    const ia = graph.topoOrder.indexOf(a);
    const ib = graph.topoOrder.indexOf(b);
    return ia - ib;
  });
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
    ...(state === "done" && record?.lastPassedAt !== undefined
      ? { mastered: record.lastPassedAt }
      : {}),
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
      due === undefined
        ? "—"
        : reviewDue
          ? `${due}（已过期 ${overdueDays} 天）`
          : due;
    statusLines.push(`最近通过 ${record.lastPassedAt} · 下次复习 ${dueText}`);
  }

  const parts: string[] = [];
  parts.push(`# ${atom.title}`, "");
  parts.push(callout("abstract", `掌握标准 · ${CHECK_LABEL[atom.check.type]}`, atom.check.prompt.split(/\r?\n/)), "");
  parts.push(callout("info", "状态", statusLines, true), "");
  parts.push("## 前置", ...bulletLinks(deps, graph, "（起点原子）"), "");
  parts.push("## 解锁", ...bulletLinks(dependents, graph, "（暂无下游）"), "");

  if (atom.materials.length > 0) {
    parts.push("## 材料");
    for (const m of atom.materials) {
      parts.push(/^https?:\/\//.test(m.ref) ? `- ${m.type}: [${m.ref}](${m.ref})` : `- ${m.type}: \`${m.ref}\``);
    }
    parts.push("");
  }

  parts.push("## 讲义（沉淀）");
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
    for (const e of [...evidence].reverse()) {
      const note = e.note?.replace(/\s+/g, " ").slice(0, 160);
      parts.push(`- \`${e.at}\` ${e.passed ? "✅" : "❌"} \`${e.check}\`${note !== undefined && note.length > 0 ? ` — ${note}` : ""}`);
    }
  }
  parts.push("");

  const preservedUserBlock = userBlock.length > 0 ? userBlock : `\n${DEFAULT_USER_PLACEHOLDER}\n`;
  parts.push("## 我的笔记", "", `${USER_BLOCK_START}${preservedUserBlock}${USER_BLOCK_END}`, "");
  parts.push(`%% 由 learnloop 导出 · ${atom.id} · ${today} %%`, "");

  return `---\n${fmText}\n---\n\n${parts.join("\n")}`;
}

function renderIndex(input: {
  readonly today: string;
  readonly journalCreated: boolean;
  readonly atomCount: number;
  readonly done: number;
  readonly ready: number;
  readonly due: number;
}): string {
  return `# LearnLoop

> 本库由 \`learnloop\` 生成：一份「可读、可连、可复习」的投影。
> 原子的唯一真相在 \`atoms/*.yaml\`，掌握状态的唯一真相在 \`~/.learnloop/learnloop.sqlite\`。

## 今日

- ${input.journalCreated ? `[[Journal/${input.today}|${input.today} 学习计划]]` : `[[Journal/${input.today}|${input.today} 学习计划]]（已存在，未覆盖）`}
- 原子 ${input.atomCount} · 已掌握 ${input.done} · 可学 ${input.ready} · 到期 ${input.due}

## 面板

![[学习面板.base#今日可学]]

![[学习面板.base#到期复习]]

## 地图

![[学习地图.canvas]]

## 终端命令

\`\`\`bash
learnloop plan                  # 今日计划（≤2 线 + 到期复习）
learnloop study <slug>          # 苏格拉底陪学；/check 进入检验
learnloop check <slug>          # 直接检验：跑测试 / judge 讲解
learnloop review                # 到期复习清单
learnloop settle <slug>         # done 后沉淀讲义
\`\`\`

> 看完笔记在这里写、检验回终端跑：Obsidian 负责「连接与复盘」，CLI 负责「检索与判分」。
`;
}

const BASE_TEMPLATE = `# LearnLoop 学习面板 — 由 scripts/export-obsidian.ts 生成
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
    name: 今日可学
    filters: 'state == "ready"'
    order:
      - file.name
      - formula.state_icon
      - line
      - kind
      - estimate_min
      - check_type

  - type: table
    name: 到期复习
    filters: 'review_due == true'
    order:
      - file.name
      - due
      - overdue_days
      - line

  - type: table
    name: 全部原子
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
`;

type CanvasNode = {
  readonly id: string;
  readonly type: "text";
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
};

type CanvasEdge = {
  readonly id: string;
  readonly fromNode: string;
  readonly toNode: string;
  readonly fromSide: "right";
  readonly toSide: "left";
  readonly fromEnd: "none";
  readonly toEnd: "arrow";
  readonly color: string;
};

const CANVAS_COLOR: Record<MasteryState, string> = {
  done: "#2E7D32",
  learning: "#EF6C00",
  ready: "#1565C0",
  locked: "#6D6D6D",
};

function renderCanvas(
  graph: Graph,
  states: ReadonlyMap<string, MasteryState>,
  mastery: MasteryValue,
): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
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
    list.sort((a, b) => (a.tags[0] ?? "misc").localeCompare(b.tags[0] ?? "misc") || a.id.localeCompare(b.id));
  }

  const nodes: CanvasNode[] = [
    {
      id: nodeId("__title__"),
      type: "text",
      text: "# LearnLoop 依赖地图\n列 = 拓扑深度 · 箭头 = 前置 → 后继 · 颜色 = 状态",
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
      nodes.push({
        id: nodeId(slugOf(atom.id)),
        type: "text",
        text: `**${atom.title}**\n${atom.tags[0] ?? "misc"} · ${STATE_ICON[state]} ${STATE_LABEL[state]}\n[[${slugOf(atom.id)}]]`,
        x: 20 + d * 320,
        y: 160 + index * 150,
        width: 270,
        height: 112,
        color: CANVAS_COLOR[state],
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

function renderJournal(input: {
  readonly today: string;
  readonly plan: ReturnType<typeof planDay>;
}): string {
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

async function writeNote(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const options = parseOptions(process.argv.slice(2));
  const loaded = await loadAtoms(options.atomsDir);
  if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
  const { graph } = loaded;
  const mastery = await readMastery(options.db);
  const evidence = new Map<string, "done" | "learning">();
  for (const [atomId, record] of Object.entries(mastery)) evidence.set(atomId, record.state);
  const states = deriveStates(graph, evidence);

  const root = join(options.vault, options.folder);
  const atomsDir = join(root, "Atoms");
  const journalDir = join(root, "Journal");
  const contentDir = join(options.atomsDir, "..", "content");
  await mkdir(atomsDir, { recursive: true });
  await mkdir(journalDir, { recursive: true });

  let written = 0;
  for (const atom of graph.atoms.values()) {
    const slug = slugOf(atom.id);
    const path = join(atomsDir, `${slug}.md`);
    const existing = existsSync(path) ? await readFile(path, "utf8") : undefined;
    const settled = await readSettled(atom, contentDir);
    const note = renderAtomNote({
      atom,
      graph,
      states,
      mastery,
      today: options.today,
      settled,
      userBlock: userBlockOf(existing),
    });
    // 自检：frontmatter 必须能被 YAML 解析
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(note);
    if (fmMatch?.[1] === undefined) throw new Error(`${slug}: frontmatter 缺失`);
    parse(fmMatch[1]);
    await writeFile(path, note, "utf8");
    written += 1;
  }

  const canvas = renderCanvas(graph, states, mastery);
  await writeFile(join(root, "学习地图.canvas"), `${JSON.stringify(canvas, null, 2)}\n`, "utf8");

  const basePath = join(root, "学习面板.base");
  const baseText = BASE_TEMPLATE;
  parse(baseText); // 自检：.base 必须是合法 YAML
  await writeFile(basePath, baseText, "utf8");

  const journalPath = join(journalDir, `${options.today}.md`);
  const journalExists = existsSync(journalPath);
  if (!journalExists) {
    const plan = planDay({ graph, states, mastery, today: options.today });
    await writeNote(journalPath, renderJournal({ today: options.today, plan }));
  }

  const counts = { done: 0, ready: 0, due: 0 };
  for (const atom of graph.atoms.values()) {
    const state = stateOf(atom.id, states, mastery);
    if (state === "done") counts.done += 1;
    if (state === "ready") counts.ready += 1;
    const record = mastery[atom.id];
    const schedule = record !== undefined ? scheduleOf(record, new Date(`${options.today}T12:00:00Z`)) : undefined;
    if (record?.lastPassedAt !== undefined && schedule !== undefined) {
      const due = addDays(record.lastPassedAt, schedule.intervalDays);
      if (due <= options.today) counts.due += 1;
    }
  }

  await writeNote(
    join(root, `${options.folder}.md`),
    renderIndex({
      today: options.today,
      journalCreated: !journalExists,
      atomCount: graph.atoms.size,
      done: counts.done,
      ready: counts.ready,
      due: counts.due,
    }),
  );

  console.log(`📚 原子笔记 ${written} 篇 → ${atomsDir}`);
  console.log(`🗺️  学习地图.canvas（${canvas.nodes.length} 节点 / ${canvas.edges.length} 边）`);
  console.log(`📊 学习面板.base（4 视图）`);
  console.log(`📅 Journal/${options.today}.md${journalExists ? "（已存在，跳过）" : "（新建）"}`);
  console.log(`🏠 索引 ${join(root, `${options.folder}.md`)}`);
  console.log(`\n打开方式：Obsidian → Open folder as vault → ${options.vault}`);
}

main().catch((error: unknown) => {
  console.error(`错误: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
