/** LearnLoop 的 durable 层：封装 pi-durable，定义 loop 用的文档与记录。
 *
 * 核心映射：
 *   - 一个 LearnLoop 工作区 = 一个 Session（storage 由调用方注入）
 *   - mastery 状态 = 根会话上的 rewindable conversation doc（可按 entry 回读历史）
 *   - 学习对话 = conversation + entries
 *   - check 证据 = mastery doc 里的 evidence 数组（追加式）
 *   - 未判定项 / 节奏 / 话题路由 / 发件箱 = 全库各一份的 session doc
 */

import { randomUUID } from "node:crypto";
// chord 1.6 起根入口不再转出 context 子模块（pi-durable 自身也从这里引）
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Session, Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import { localDate, type CheckType, type UnavailableReason } from "@learnloop/core";

/** 单个原子的掌握记录（存在 MasteryDoc 中，键 = atom id）。可变 JSON 形态（defineDoc 约束）。 */
export type EvidenceEntry = {
  at: string; // ISO 日期
  check: string;
  passed: boolean;
  note?: string;
};

export type AtomMastery = {
  state: "learning" | "done";
  /** 追加式证据链，最新在末尾 */
  evidence: EvidenceEntry[];
  /** 最近一次通过时间（done 判定 + 遗忘曲线调度用） */
  lastPassedAt?: string;
};

export type MasteryValue = { [atomId: string]: AtomMastery };

export const MasteryDoc = defineDoc<MasteryValue>({
  kind: "learnloop.mastery",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  // mastery 文档很小（每原子一条追加记录），全部走 delta、不写全量基线，保持 as-of 读精确
  checkpointWhen: () => false,
  initial: (): MasteryValue => ({}),
});

/** 未判定记录（UnjudgedDoc 中键 = atom id）。只存「仍未判定」的项：同一原子同一 check 类型只留最新一条。 */
export type UnjudgedEntry = {
  at: string; // ISO 日期
  check: string;
  reason: UnavailableReason;
  detail: string;
};

export type UnjudgedValue = { [atomId: string]: UnjudgedEntry[] };

export const UnjudgedDoc = defineDoc<UnjudgedValue>({
  kind: "learnloop.unjudged",
  version: 1,
  scope: "session", // 全库一份，不挂在根会话上
  checkpointWhen: () => false,
  initial: (): UnjudgedValue => ({}),
});

/** 主动触达的模式：observe 按 auto 的同一套规则在影子记录上推演、记下每一步，但不真推；人审无误后再切 auto。 */
export type ProactiveMode = "observe" | "auto";

/** observe 模式下记下的一条影子决策（本会推送哪道 / 为什么先不推）。 */
export type ObservedDecision = {
  at: string; // ISO 时间戳
  atomId: string;
  reason: string;
};

/** 一次主动触达（daemon 主动找人做一道到期复习）。outcome 在学生回答或超时后补上。
 *  undelivered = 题目根本没送到学生手里：不是「没理会」，不触发退避。 */
export type PushRecord = {
  at: string; // ISO 时间戳
  atomId: string;
  /** 那道题的任务 id：投递失败时据此回写结果 */
  taskId?: number;
  outcome?: "answered" | "ignored" | "stopped" | "undelivered";
};

/** 主动触达的节奏（RhythmDoc，全库一份）。 */
export type RhythmValue = {
  mode: ProactiveMode;
  /** 免打扰时段（本地小时，0–23 的小数）；start > end 表示跨午夜 */
  quietHours: { start: number; end: number };
  /** 每天最多主动触达几次 */
  dailyCap: number;
  /** 连续两次没人理之后，退避多少小时 */
  backoffHours: number;
  /** observe 模式下的影子决策（有界，最新在末尾） */
  observed: ObservedDecision[];
  /** 主动触达记录（有界，最新在末尾） */
  pushes: PushRecord[];
  /** observe 模式下的影子触达：按 auto 的规则模拟出来的，不真推（有界）。 */
  shadow?: PushRecord[];
  /** 主动触达发到哪个话题。没显式配置时，daemon 在学生第一次从通道发来消息后记住它 */
  homeThreadKey?: string;
};

export const RHYTHM_LOG_LIMIT = 50;

/** 每次返回一份新的：文档是可变 JSON，不能让初始值共享同一个对象。 */
export function defaultRhythm(): RhythmValue {
  return {
    mode: "observe",
    quietHours: { start: 23, end: 8 },
    dailyCap: 3,
    backoffHours: 24,
    observed: [],
    pushes: [],
    shadow: [],
  };
}

export const RhythmDoc = defineDoc<RhythmValue>({
  kind: "learnloop.rhythm",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): RhythmValue => defaultRhythm(),
});

/** 话题路由（ThreadRouteDoc）：外部话题 key → 正在这个话题上等回答的那次检验。
 *  话题的第一条消息走 Router；绑定之后，同一话题的后续消息直投给那次检验，不再打扰 Router。 */
export type ThreadRoute = {
  taskId: number;
  atomId: string;
  askedAt: string; // ISO 时间戳
};

export type ThreadRouteValue = { [threadKey: string]: ThreadRoute };

export const ThreadRouteDoc = defineDoc<ThreadRouteValue>({
  kind: "learnloop.thread-routes",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): ThreadRouteValue => ({}),
});

/** 发件箱（OutboxDoc）：worker 不直接给人发消息，只往这里写，由 daemon 投递后删除。
 *  写入与任务状态在同一个 commit 里落库——进程崩溃重启后，没送出去的不会丢。 */
/** 卡片上的按钮。id 是给 daemon 分派用的（study / again / stop…），label 是给学生看的。 */
export type CardAction = {
  readonly id: string;
  readonly label: string;
  /** 主按钮：每张卡片至多一个 */
  readonly primary?: boolean;
};

/** 卡片：标题 + 副标题 + 正文 + 按钮。通道按自己的能力渲染——飞书发交互卡片 2.0，终端打字、把按钮变成「回 xx」的提示。 */
export type OutboundCard = {
  readonly title: string;
  /** 副标题（可选）：展示题型、学习线、掌握进度或状态说明 */
  readonly subtitle?: string;
  /** pass 绿 / fail 橙 / warn 灰 / neutral 蓝 / ask 靛蓝 */
  readonly tone: "pass" | "fail" | "warn" | "neutral" | "ask";
  /** 正文（markdown：支持围栏代码块、行内代码、加粗、列表、链接） */
  readonly body: string;
  /** 脚注 */
  readonly note?: string;
  /** 这张卡片在说哪个知识点：按钮点回来的时候，讲解知道该讲哪一块 */
  readonly atomId?: string;
  // 文档值是可变 JSON（JsonValue 不收 readonly 数组）：这里只能是可变数组的类型，写的时候别去改它
  readonly actions?: CardAction[];
};

/** 卡片的纯文字形态：终端通道用它，发件箱日志也用它。按钮变成「回 xx」的提示。 */
export function cardAsText(card: OutboundCard): string {
  const labels = (card.actions ?? []).map((a) => a.label.replace(/^[^\p{Script=Han}A-Za-z0-9]+/u, "").trim());
  return [
    card.title,
    card.body,
    ...(labels.length === 0 ? [] : [`回「${labels.join("」或「")}」也行。`]),
    ...(card.note === undefined ? [] : [card.note]),
  ].join("\n");
}

export type OutboxItem = {
  id: string;
  threadKey: string;
  text: string;
  /** 有卡片时文字是它的纯文字形态（cardAsText）：通道支持卡片就发卡片，不支持就发文字 */
  card?: OutboundCard;
  /** 同时附带语音回复（学生发了语音或显式要求语音讲解时） */
  voice?: boolean;
  createdAt: string; // ISO 时间戳
  /** kind = ask：这是一道题。它有自己的寿命——过期或落进免打扰时段就不再送。 */
  kind?: "ask";
  taskId?: number;
  proactive?: boolean;
  expiresAt?: number; // 毫秒时间戳
  /** 已经连续送失败几次 */
  attempts?: number;
  /** 下一次重试的时刻（毫秒时间戳）：送失败、正在等退避的消息才有 */
  retryAt?: number;
};

export type OutboxValue = { items: OutboxItem[] };

export const OutboxDoc = defineDoc<OutboxValue>({
  kind: "learnloop.outbox",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): OutboxValue => ({ items: [] }),
});

/** 陪学多轮对话中的一轮消息（可变 JSON 形态）。 */
export type TutorTurn = {
  role: "user" | "assistant";
  content: string;
};

export const TUTOR_HISTORY_LIMIT = 24;

/** 持久化在 TutorDoc 中的进行中多轮陪学会话状态。 */
export type TutorSessionState = {
  atomId: string;
  startedAt: number; // ms from nowMs()
  history: TutorTurn[]; // cap TUTOR_HISTORY_LIMIT (24)
  summary?: string;
  summarizedCount: number;
};

/** 话题上最近一道题的情况（TutorDoc）：陪学拿它当上下文——学生说「讲讲这一块」时说的是哪块、
 *  他刚才怎么答的、判分给了什么反馈。题目了结之后话题绑定就解开了，所以另存一份。
 *  注意：保持 version: 1 以向后兼容既有库中的记录（active 为可选字段）。 */
export type TutorMemory = {
  atomId: string;
  askedAt: string; // ISO 时间戳；未先出题直接开启陪学时为 ""
  /** 学生最近的作答与判定（答过才有） */
  answer?: string;
  verdict?: "pass" | "fail" | "unavailable";
  feedback?: string;
  /** 了结的时刻 */
  settledAt?: string;
  /** 进行中的多轮陪学上下文 */
  active?: TutorSessionState;
};

export type TutorValue = { [threadKey: string]: TutorMemory };

export const TutorDoc = defineDoc<TutorValue>({
  kind: "learnloop.tutor",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): TutorValue => ({}),
});

/** 兴趣/盲区标签权重（InterestDoc）。 */
export type TagWeight = {
  weight: number;
  updatedAt: string; // ISO 时间戳
};

export type WeaknessSignalSource = "chat" | "tutor" | "check-fail";

/** 从日常问答、陪学追问或检验失败中捕获的盲区信号。 */
export type WeaknessSignal = {
  id: string;
  at: string; // ISO 时间戳
  source: WeaknessSignalSource;
  summary: string;
  relatedAtomId?: string;
  tags: string[]; // mutable JSON array for defineDoc
  status: "open" | "resolved";
};

export type InterestValue = {
  tagWeights: { [tag: string]: TagWeight };
  weaknessSignals: WeaknessSignal[];
};

export const INTEREST_SIGNAL_LIMIT = 100;

/** 每次返回一份新的：文档是可变 JSON，不能让初始值共享同一个对象。 */
export function defaultInterest(): InterestValue {
  return { tagWeights: {}, weaknessSignals: [] };
}

export const InterestDoc = defineDoc<InterestValue>({
  kind: "learnloop.interest",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): InterestValue => defaultInterest(),
});

/** 写入盲区/兴趣信号时的入参。 */
export type InterestSignalInput = {
  readonly id?: string;
  readonly at?: string; // ISO 时间戳；daemon 中传 nowMs() 转换的 ISO 字符串
  readonly source: WeaknessSignalSource;
  readonly summary: string;
  readonly relatedAtomId?: string;
  readonly tags?: readonly string[];
  /** 每个 tag 累加的权重增量（默认 1） */
  readonly weightDelta?: number;
};

/** learnloop 自己的 session 文档，一共这几种。daemon 启动时一次建齐（`Workspace.ensureDocs`）：
 *  库不是 daemon 独占的，终端里的命令也会用；谁第一个用到一种文档，谁就替它新建一条持久化记录。
 *  daemon 长开着的时候由终端那边来建，daemon 手里的 id 计数器就会落后（见 daemon 包的 shared-db.ts）。
 *  新增一种文档必须登记在这里——有测试对着源码数 defineDoc 的个数。 */
export const ALL_DOCS = [
  MasteryDoc,
  UnjudgedDoc,
  RhythmDoc,
  ThreadRouteDoc,
  OutboxDoc,
  TutorDoc,
  InterestDoc,
] as const;

/** 出题时记下：这个话题在问哪道题。与题目写进发件箱在同一个 commit 里。 */
export async function commitAsked(tx: Tx, threadKey: string, atomId: string, at: string): Promise<void> {
  (await tx.doc(TutorDoc))[threadKey] = { atomId, askedAt: at };
}

/** 题目了结时补上学生的作答与判定（这个话题上没在问的题就什么都不做）。 */
export async function commitSettled(
  tx: Tx,
  threadKey: string,
  settled: { answer: string; verdict: "pass" | "fail" | "unavailable"; feedback: string },
  at: string,
): Promise<void> {
  const doc = await tx.doc(TutorDoc);
  const prev = doc[threadKey];
  if (prev === undefined) return;
  doc[threadKey] = { ...prev, ...settled, settledAt: at };
}

/** 持久化或清除某个话题进行中的多轮陪学会话，保留既有的出题/作答/判分上下文。 */
export async function commitTutorSession(
  tx: Tx,
  threadKey: string,
  active: TutorSessionState | undefined,
): Promise<void> {
  const doc = await tx.doc(TutorDoc);
  const prev = doc[threadKey];
  if (active === undefined) {
    if (prev === undefined || prev.active === undefined) return;
    delete prev.active;
    return;
  }
  const normalized: TutorSessionState = {
    atomId: active.atomId,
    startedAt: active.startedAt,
    history: active.history.slice(-TUTOR_HISTORY_LIMIT).map((turn) => ({
      role: turn.role,
      content: turn.content,
    })),
    ...(active.summary === undefined ? {} : { summary: active.summary }),
    summarizedCount: active.summarizedCount,
  };
  if (prev === undefined) {
    doc[threadKey] = { atomId: normalized.atomId, askedAt: "", active: normalized };
  } else {
    doc[threadKey] = {
      ...prev,
      ...(prev.askedAt === "" ? { atomId: normalized.atomId } : {}),
      active: normalized,
    };
  }
}

function normalizeSignalSummary(summary: string): string {
  return summary.trim().toLowerCase().replace(/\s+/g, " ");
}

function uniqueTags(raw: readonly string[] | undefined): string[] {
  const result: string[] = [];
  for (const item of raw ?? []) {
    const tag = item.trim();
    if (tag !== "" && !result.includes(tag)) result.push(tag);
  }
  return result;
}

/** 记录或刷新一条盲区信号，并按标签累加兴趣/盲区权重。
 *  同一 relatedAtomId 或相同归一化 summary 的未解决信号会原地去重刷新并移至末尾；
 *  总条数超过 INTEREST_SIGNAL_LIMIT 时优先淘汰最旧的 resolved 条目，再淘汰最旧的 open 条目。 */
export async function commitInterestSignal(tx: Tx, input: InterestSignalInput): Promise<void> {
  const doc = await tx.doc(InterestDoc);
  const at = input.at ?? new Date().toISOString();
  const tags = uniqueTags(input.tags);
  const delta = input.weightDelta ?? 1;
  if (Number.isFinite(delta) && delta !== 0) {
    for (const tag of tags) {
      const prev = doc.tagWeights[tag];
      doc.tagWeights[tag] = {
        weight: Math.max(0, (prev?.weight ?? 0) + delta),
        updatedAt: at,
      };
    }
  }

  const summary = input.summary.trim();
  if (summary === "") return;

  const normSummary = normalizeSignalSummary(summary);
  let matchIdx = -1;
  if (input.relatedAtomId !== undefined) {
    for (let i = doc.weaknessSignals.length - 1; i >= 0; i--) {
      const existing = doc.weaknessSignals[i]!;
      if (existing.status === "open" && existing.relatedAtomId === input.relatedAtomId) {
        matchIdx = i;
        break;
      }
    }
  }
  if (matchIdx < 0) {
    for (let i = doc.weaknessSignals.length - 1; i >= 0; i--) {
      const existing = doc.weaknessSignals[i]!;
      if (existing.status !== "open") continue;
      const sameSummary = normalizeSignalSummary(existing.summary) === normSummary;
      const atomCompatible =
        input.relatedAtomId === undefined ||
        existing.relatedAtomId === undefined ||
        existing.relatedAtomId === input.relatedAtomId;
      if (sameSummary && atomCompatible) {
        matchIdx = i;
        break;
      }
    }
  }

  if (matchIdx >= 0) {
    const prev = doc.weaknessSignals[matchIdx]!;
    const mergedTags = uniqueTags([...prev.tags, ...tags]);
    const relatedAtomId = input.relatedAtomId ?? prev.relatedAtomId;
    const refreshed: WeaknessSignal = {
      id: prev.id,
      at,
      source: input.source,
      summary,
      ...(relatedAtomId === undefined ? {} : { relatedAtomId }),
      tags: mergedTags,
      status: "open",
    };
    doc.weaknessSignals.splice(matchIdx, 1);
    doc.weaknessSignals.push(refreshed);
  } else {
    const created: WeaknessSignal = {
      id: input.id ?? randomUUID(),
      at,
      source: input.source,
      summary,
      ...(input.relatedAtomId === undefined ? {} : { relatedAtomId: input.relatedAtomId }),
      tags,
      status: "open",
    };
    doc.weaknessSignals.push(created);
  }

  while (doc.weaknessSignals.length > INTEREST_SIGNAL_LIMIT) {
    const resolvedIdx = doc.weaknessSignals.findIndex((s) => s.status === "resolved");
    if (resolvedIdx >= 0) {
      doc.weaknessSignals.splice(resolvedIdx, 1);
    } else {
      doc.weaknessSignals.shift();
    }
  }
}

/** 将指定原子的全部未解决盲区信号标记为 resolved。 */
export async function commitResolveInterest(tx: Tx, atomId: string): Promise<void> {
  const doc = await tx.doc(InterestDoc);
  for (let i = 0; i < doc.weaknessSignals.length; i++) {
    const sig = doc.weaknessSignals[i]!;
    if (sig.status === "open" && sig.relatedAtomId === atomId) {
      sig.status = "resolved";
    }
  }
}

/** 去掉某原子下与 check 同类型的未判定条目；清空后返回 undefined（文档里不留空数组）。 */
function withoutCheck(entries: UnjudgedEntry[] | undefined, check: string): UnjudgedEntry[] | undefined {
  if (entries === undefined) return undefined;
  const rest = entries.filter((e) => e.check !== check);
  return rest.length > 0 ? rest : undefined;
}

/** 在一个事务里追加证据并推进状态（规则见 recordEvidence）。
 *  recordEvidence 与 daemon 的碎片检验共用：后者要把它和任务的终态放进同一个 commit，
 *  重启才不会重复记证据。 */
export async function commitEvidence(
  tx: Tx,
  rootId: ConversationId,
  atomId: string,
  check: CheckType,
  passed: boolean,
  note?: string,
  at?: string,
): Promise<void> {
  const today = at ?? localDate();
  const m = await tx.doc(MasteryDoc, rootId);
  const prev = m[atomId];
  const prevEvidence = prev?.evidence ?? [];
  const entry = {
    at: today,
    check,
    passed,
    ...(note === undefined ? {} : { note }),
  };
  let state: "learning" | "done" = prev?.state ?? "learning";
  let lastPassedAt = prev?.lastPassedAt;
  if (passed) {
    // 规则：上一条证据是同类型通过 + 本次通过 + 跨天（last.at !== today）→ done（防同日复述注水）
    // 已是 done 时复习失败保持 done（靠 review 持续提醒，不重锁下游）
    const last = prevEvidence.at(-1);
    if (last !== undefined && last.passed && last.check === check && last.at !== today) {
      state = "done";
    }
    lastPassedAt = today;
  }
  m[atomId] = {
    state,
    evidence: [...prevEvidence, entry],
    ...(lastPassedAt === undefined ? {} : { lastPassedAt }),
  };

  // 有了真实判定就不再「未判定」
  const u = await tx.doc(UnjudgedDoc);
  const pending = withoutCheck(u[atomId], check);
  if (pending === undefined) delete u[atomId];
  else u[atomId] = pending;

  // 检验通过后自动消解该原子的未解决盲区信号
  if (passed) {
    await commitResolveInterest(tx, atomId);
  }
}

/** 在一个事务里登记一次判分故障（没有产生判定，不是证据）。 */
export async function commitUnjudged(
  tx: Tx,
  atomId: string,
  check: string,
  reason: UnavailableReason,
  detail: string,
  at?: string,
): Promise<void> {
  const today = at ?? localDate();
  const u = await tx.doc(UnjudgedDoc);
  u[atomId] = [...(withoutCheck(u[atomId], check) ?? []), { at: today, check, reason, detail }];
}

/** 追加一条待投递的消息。 */
export async function commitOutbox(tx: Tx, item: OutboxItem): Promise<void> {
  (await tx.doc(OutboxDoc)).items.push(item);
}

export type RhythmPatch = Partial<
  Pick<RhythmValue, "mode" | "quietHours" | "dailyCap" | "backoffHours" | "homeThreadKey">
>;

export type RemoveEvidenceResult = {
  readonly before: number;
  readonly after: number;
  readonly state: "learning" | "done";
};

/** 读写工作区的统一最小接口：本地 Workspace 与经 daemon 转发的远程客户端共用同一契约。 */
export type WorkspaceClient = {
  mastery(): Promise<MasteryValue>;
  unjudged(): Promise<UnjudgedValue>;
  rhythm(): Promise<RhythmValue>;
  setRhythm(patch: RhythmPatch): Promise<void>;
  interest(): Promise<InterestValue>;
  recordInterestSignal(input: InterestSignalInput): Promise<void>;
  resolveInterest(atomId: string): Promise<void>;
  setTutorSession(threadKey: string, active: TutorSessionState | undefined): Promise<void>;
  recordEvidence(atomId: string, check: CheckType, passed: boolean, note?: string, at?: string): Promise<void>;
  recordUnjudged(atomId: string, check: string, reason: UnavailableReason, detail: string, at?: string): Promise<void>;
  removeEvidence(atomId: string, at: string, forcedState?: "learning" | "done"): Promise<RemoveEvidenceResult | undefined>;
  setState(atomId: string, state: "learning" | "done"): Promise<void>;
  newConversation(): Promise<ConversationId>;
  appendEntry(
    conversationId: ConversationId,
    kind: string,
    model: ReadonlyArray<{ role: string; content: string }>,
  ): Promise<EntryId>;
  close(): Promise<void>;
};

/** LearnLoop 工作区：持有一个 durable Session 和根会话。 */
export class Workspace implements WorkspaceClient {
  readonly session: Session;
  readonly rootConversationId: ConversationId;
  #ctx: Context;

  private constructor(session: Session, rootId: ConversationId, ctx: Context) {
    this.session = session;
    this.rootConversationId = rootId;
    this.#ctx = ctx;
  }

  /** 打开（或首次创建）工作区。storage 里没有任何 conversation 时建根会话。 */
  static async open(session: Session, ctx: Context): Promise<Workspace> {
    // 找最小的 ownerless conversation 当根；没有则创建
    const page = await session.commit((tx) => tx.scanConversations({}, 1, undefined), ctx);
    if (page.items.length > 0) {
      return new Workspace(session, page.items[0]!.id, ctx);
    }
    const root = await session.commit(
      (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
      ctx,
    );
    return new Workspace(session, root.id, ctx);
  }

  /** 读当前 mastery 快照（不存在返回空对象）。 */
  async mastery(): Promise<MasteryValue> {
    return (await this.session.snapshot(MasteryDoc, this.rootConversationId, this.#ctx)) ?? {};
  }

  /** 回读某个 entry 时点的 mastery（用于「上周我会什么」类查询）。 */
  async masteryAsOf(entryId: EntryId): Promise<MasteryValue> {
    return (await this.session.snapshotAsOf(MasteryDoc, this.rootConversationId, entryId, this.#ctx)) ?? {};
  }

  /** 根会话里的全部 entry id（升序），用于配合 masteryAsOf 回放历史快照。 */
  async rootEntryIds(): Promise<readonly EntryId[]> {
    return this.session.commit(async (tx) => {
      const ids: EntryId[] = [];
      let cursor: Parameters<Tx["scanEntries"]>[2];
      while (true) {
        const page = await tx.scanEntries(
          { conversationId: this.rootConversationId, order: "ascending" },
          200,
          cursor,
        );
        for (const item of page.items) ids.push(item.id);
        if (page.next === undefined) break;
        cursor = page.next;
      }
      return ids;
    }, this.#ctx);
  }

  /** 读当前未判定项（键 = atom id；不存在返回空对象）。 */
  async unjudged(): Promise<UnjudgedValue> {
    return (await this.session.snapshot(UnjudgedDoc, this.#ctx)) ?? {};
  }

  /** 读主动触达的节奏设置与记录（没设置过就是默认值）。 */
  async rhythm(): Promise<RhythmValue> {
    return (await this.session.snapshot(RhythmDoc, this.#ctx)) ?? defaultRhythm();
  }

  /** 改节奏设置（模式、免打扰时段、每日上限、退避时长、主动触达的去向）。 */
  async setRhythm(patch: RhythmPatch): Promise<void> {
    await this.session.commit(async (tx) => {
      const r = await tx.doc(RhythmDoc);
      if (patch.mode !== undefined) r.mode = patch.mode;
      if (patch.quietHours !== undefined) r.quietHours = { ...patch.quietHours };
      if (patch.dailyCap !== undefined) r.dailyCap = patch.dailyCap;
      if (patch.backoffHours !== undefined) r.backoffHours = patch.backoffHours;
      if (patch.homeThreadKey !== undefined) r.homeThreadKey = patch.homeThreadKey;
    }, this.#ctx);
  }

  /** 当前的话题路由（话题 key → 等回答的检验）。 */
  async threadRoutes(): Promise<ThreadRouteValue> {
    return (await this.session.snapshot(ThreadRouteDoc, this.#ctx)) ?? {};
  }

  /** 记录一条 check 证据并更新状态。passed→按规则推进 state。
   * at：证据日期（YYYY-MM-DD），默认今天；历史导入时传实际完成日。
   * CLI check / import-done / scripts/record-check.mts 都走这里。 */
  async recordEvidence(
    atomId: string,
    check: CheckType,
    passed: boolean,
    note?: string,
    at?: string,
  ): Promise<void> {
    await this.session.commit((tx) => commitEvidence(tx, this.rootConversationId, atomId, check, passed, note, at), this.#ctx);
  }

  /** 登记一次判分故障——没有产生判定，不是证据：mastery 与「连续 2 次通过」计数都不动。
   * 同一原子同一 check 类型只留最新一条。at：ISO 日期，默认今天。 */
  async recordUnjudged(
    atomId: string,
    check: string,
    reason: UnavailableReason,
    detail: string,
    at?: string,
  ): Promise<void> {
    await this.session.commit((tx) => commitUnjudged(tx, atomId, check, reason, detail, at), this.#ctx);
  }

  /** 删除指定日期的误写证据并重算 lastPassedAt；默认保持原状态（防历史导入被误降级）。 */
  async removeEvidence(
    atomId: string,
    at: string,
    forcedState?: "learning" | "done",
  ): Promise<RemoveEvidenceResult | undefined> {
    return this.session.commit(async (tx) => {
      const m = await tx.doc(MasteryDoc, this.rootConversationId);
      const rec = m[atomId];
      if (rec === undefined) return undefined;
      const kept = rec.evidence.filter((e) => e.at !== at);
      const state = forcedState ?? rec.state;
      if (kept.length === rec.evidence.length) {
        return { before: rec.evidence.length, after: kept.length, state };
      }
      const lastPass = [...kept].reverse().find((e) => e.passed);
      m[atomId] = {
        state,
        evidence: kept,
        ...(lastPass === undefined ? {} : { lastPassedAt: lastPass.at }),
      };
      return { before: rec.evidence.length, after: kept.length, state };
    }, this.#ctx);
  }

  /** 显式改状态（如「重新学习中」回退 done→learning）。 */
  async setState(atomId: string, state: "learning" | "done"): Promise<void> {
    await this.session.commit(async (tx) => {
      const m = await tx.doc(MasteryDoc, this.rootConversationId);
      const prev = m[atomId];
      m[atomId] = {
        state,
        evidence: prev?.evidence ?? [],
        ...(prev?.lastPassedAt === undefined ? {} : { lastPassedAt: prev.lastPassedAt }),
      };
    }, this.#ctx);
  }

  /** 新建学习对话（挂在根会话体系外的独立 conversation）。 */
  async newConversation(): Promise<ConversationId> {
    const conv = await this.session.commit(
      (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
      this.#ctx,
    );
    return conv.id;
  }

  /** 追加一条 entry 到指定会话。 */
  async appendEntry(
    conversationId: ConversationId,
    kind: string,
    model: ReadonlyArray<{ role: string; content: string }>,
  ): Promise<EntryId> {
    const entry = await this.session.commit(
      (tx) => tx.appendEntry(conversationId, { kind, model: model as never }),
      this.#ctx,
    );
    return entry.id;
  }

  /** 把还没建的文档建起来，别的不动（ALL_DOCS 里每一种；有测试对着）。新建记录用的 id 来自进程内的计数器，
   *  所以这件事只由 daemon 在启动时做一次；之后终端里的命令只会改已有的文档。 */
  async ensureDocs(): Promise<void> {
    await this.session.commit(
      async (tx) => {
        await tx.doc(MasteryDoc, this.rootConversationId);
        await tx.doc(UnjudgedDoc);
        await tx.doc(RhythmDoc);
        await tx.doc(ThreadRouteDoc);
        await tx.doc(OutboxDoc);
        await tx.doc(TutorDoc);
        await tx.doc(InterestDoc);
      },
      this.#ctx,
    );
  }

  /** 每个话题上最近一道题的情况（陪学的上下文）。 */
  async tutorMemory(): Promise<TutorValue> {
    return (await this.session.snapshot(TutorDoc, this.#ctx)) ?? {};
  }

  /** 持久化或清除某个话题进行中的多轮陪学会话。 */
  async setTutorSession(threadKey: string, active: TutorSessionState | undefined): Promise<void> {
    await this.session.commit((tx) => commitTutorSession(tx, threadKey, active), this.#ctx);
  }

  /** 读兴趣标签权重与盲区信号（未写过返回默认空结构）。 */
  async interest(): Promise<InterestValue> {
    return (await this.session.snapshot(InterestDoc, this.#ctx)) ?? defaultInterest();
  }

  /** 记录或刷新一条盲区/兴趣信号。 */
  async recordInterestSignal(input: InterestSignalInput): Promise<void> {
    await this.session.commit((tx) => commitInterestSignal(tx, input), this.#ctx);
  }

  /** 消解指定原子的全部未解决盲区信号。 */
  async resolveInterest(atomId: string): Promise<void> {
    await this.session.commit((tx) => commitResolveInterest(tx, atomId), this.#ctx);
  }

  async close(): Promise<void> {
    await this.session.close(this.#ctx);
  }
}
