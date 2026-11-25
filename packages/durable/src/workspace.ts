/** LearnLoop 的 durable 层：封装 pi-durable，定义 loop 用的文档与记录。
 *
 * 核心映射：
 *   - 一个 LearnLoop 工作区 = 一个 Session（storage 由调用方注入）
 *   - mastery 状态 = 根会话上的 rewindable conversation doc（可按 entry 回读历史）
 *   - 学习对话 = conversation + entries
 *   - check 证据 = mastery doc 里的 evidence 数组（追加式）
 *   - 未判定项 / 节奏 / 话题路由 / 发件箱 = 全库各一份的 session doc
 */

// chord 1.6 起根入口不再转出 context 子模块（pi-durable 自身也从这里引）
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Session, Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import type { CheckType, UnavailableReason } from "@learnloop/core";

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

/** 卡片：标题 + 正文 + 按钮。通道按自己的能力渲染——飞书发交互卡片，终端打字、把按钮变成「回 xx」的提示。 */
export type OutboundCard = {
  readonly title: string;
  /** pass 绿 / fail 橙 / warn 灰 / neutral 蓝 */
  readonly tone: "pass" | "fail" | "warn" | "neutral";
  /** 正文（markdown：粗体、斜体、链接、换行；列表不保证渲染成列表） */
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

/** 话题上最近一道题的情况（TutorDoc）：陪学拿它当上下文——学生说「讲讲这一块」时说的是哪块、
 *  他刚才怎么答的、判分给了什么反馈。题目了结之后话题绑定就解开了，所以另存一份。 */
/** 陪学会话里的一轮师生对话（与 @learnloop/agent 的 LlmMessage 结构相同；durable 不反向依赖
 *  agent 的类型，就地定义——赋给 LlmMessage[] 是结构兼容的）。 */
export type TutorTurn = { role: "user" | "assistant"; content: string };

/** 这个话题上正在进行的一段陪学（每个话题至多一段，重启后恢复）。「最近问的题」与「活动陪学」
 *  同属这个话题的陪学上下文，放在一起；session 自带讲的是哪块，不依赖条目的 atomId。 */
export type TutorSession = {
  /** 这段陪学讲的是哪块（可能与条目的 atomId 不同：刚答完别的题又点名学另一块） */
  atomId: string;
  /** 这段陪学开始于何时（ISO 时间戳）：之后这个话题上又出过题，它就过期了 */
  startedAt: string;
  /** 有界的历史（≤24 条，裁剪规则见 daemon.ts 的 tutorTurn） */
  history: TutorTurn[];
  /** 学生画像（较早的对话压成的，见 agent/history.ts） */
  summary?: string;
  /** 会话内累计的、已压进画像的消息条数（绝对偏移，含被裁掉的） */
  summarizedUpTo: number;
  /** history 开头已被裁掉的总条数：summarizedUpTo 换算回当前 history 下标用 */
  baseOffset: number;
};

export type TutorMemory = {
  atomId: string;
  askedAt: string; // ISO 时间戳
  /** 这道题（durable task）的 id：整数、同库单调，比时间戳可靠——同一毫秒里出的题也分得出先后。
   *  旧库的条目没有这个字段，比较先后时退化到时间戳。 */
  taskId?: number;
  /** 学生最近的作答与判定（答过才有） */
  answer?: string;
  verdict?: "pass" | "fail" | "unavailable";
  feedback?: string;
  /** 了结的时刻 */
  settledAt?: string;
  /** 这个话题上还开着的陪学会话（出题 / 停 / 改学别的知识点时清掉） */
  session?: TutorSession;
  /** 条目只是陪学的落点、不是真的「最近问的题」：话题上还没问过题就开始了陪学。
   *  「最近问的题」的指代（「讲讲这一块」）不指向它；commitAsked 落库时会整体替换掉。 */
  sessionOnly?: true;
};

export type TutorValue = { [threadKey: string]: TutorMemory };

export const TutorDoc = defineDoc<TutorValue>({
  kind: "learnloop.tutor",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): TutorValue => ({}),
});

/** 入站事件的去重记录（InboundSeenDoc，全库一份，有界）：通道（飞书）会重投同一事件，
 *  进程内存里的记录一重启就没了——同一事件会被再走一遍 Router（又建一道题）。
 *  记录是两段式的：收到时登记成 pending，处理成功走完才标 done。 */
export type SeenEntry = {
  id: string;
  /** 第一次收到的时刻（ISO 时间戳） */
  at: string;
  /** pending = 收到了、业务效果还没落库（处理到一半崩了，或者处理出错、已经回了学生）：重投时要重新处理；
   *  done = 效果已经落库：重投丢弃。旧数据没有这个字段，当作 done——旧库升级后不会把历史重放一遍。 */
  status?: "pending" | "done";
  /** 这次处理里已经往发件箱放过的回复的幂等键（有界）。处理没走完就崩了的话，重投后重新处理时靠它认出
   *  「这条上次已经发过」，不再发。 */
  replies?: string[];
  /** 首次把这条消息识别成「回答」时绑上的那道题（durable task 的 id），识别的当时、先于答案信号的那次提交
   *  写进这里。答案信号提交之前进程崩了的话，重投进来不再走路由、只投这道题——话题上后来换的新题
   *  不会被这份旧答案投到（见 daemon 的重放路径）。 */
  taskId?: number;
};

export type InboundSeenValue = { items: SeenEntry[] };

/** 去重记录的上限：最多留这么多条，旧的挤出去（与以前的进程内上限一致） */
export const INBOUND_SEEN_LIMIT = 500;
/** 一条事件的去重记录里最多记多少条已发回复的键：一条消息的回复本来就只有几条，超了最早的被挤出去 */
export const INBOUND_REPLIES_LIMIT = 16;

export const InboundSeenDoc = defineDoc<InboundSeenValue>({
  kind: "learnloop.inbound-seen",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): InboundSeenValue => ({ items: [] }),
});

/** 发件箱里放弃投递的消息（DeadLetterDoc，全库一份，有界）：耗尽重试上限、题目过期、
 *  免打扰时段撤回时留痕——原来只打一行 stderr 就删掉，status 里看不到丢了什么。 */
export type DeadLetter = {
  /** 原 outbox 条目的 id（也是发送幂等键） */
  id: string;
  threadKey: string;
  /** 原文全文 */
  text: string;
  kind?: "ask";
  taskId?: number;
  /** 为什么不送了 */
  reason: string;
  /** 留痕时刻（ISO 时间戳） */
  at: string;
  /** 连续送失败几次后放弃（送失败到上限的才有） */
  attempts?: number;
};

export type DeadLetterValue = { items: DeadLetter[] };

export const DEAD_LETTER_LIMIT = 50;

export const DeadLetterDoc = defineDoc<DeadLetterValue>({
  kind: "learnloop.dead-letters",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): DeadLetterValue => ({ items: [] }),
});

/** 评估器（Assessor）故障留痕（AssessorFailDoc，全库一份，有界）：解析失败或调用异常
 *  以前静默降级 chat，没有任何记录。不进 UnjudgedDoc——那是判分故障、按原子归档的，语义不同。 */
export type AssessorFailure = {
  at: string; // ISO 时间戳
  reason: "model_error" | "unparsed";
  /** 学生消息的前 100 字 */
  text: string;
};

export type AssessorFailValue = { items: AssessorFailure[] };

export const ASSESSOR_FAIL_LIMIT = 50;

export const AssessorFailDoc = defineDoc<AssessorFailValue>({
  kind: "learnloop.assessor-failures",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: (): AssessorFailValue => ({ items: [] }),
});

/** learnloop 自己的 session 文档，一共这几种。daemon 启动时一次建齐（`Workspace.ensureDocs`）：
 *  库不是 daemon 独占的，终端里的命令也会用；谁第一个用到一种文档，谁就替它新建一条持久化记录。
 *  daemon 长开着的时候由终端那边来建，daemon 手里的 id 计数器就会落后（见本包的 shared-storage.ts）。
 *  新增一种文档必须登记在这里——有测试对着源码数 defineDoc 的个数。 */
export const ALL_DOCS = [
  MasteryDoc,
  UnjudgedDoc,
  RhythmDoc,
  ThreadRouteDoc,
  OutboxDoc,
  TutorDoc,
  InboundSeenDoc,
  DeadLetterDoc,
  AssessorFailDoc,
] as const;

/** 出题时记下：这个话题在问哪道题。与题目写进发件箱在同一个 commit 里；taskId 一并落库，
 *  陪学与出题的先后用它比（时间戳在同一毫秒里比不出先后）。 */
export async function commitAsked(tx: Tx, threadKey: string, atomId: string, at: string, taskId: number): Promise<void> {
  (await tx.doc(TutorDoc))[threadKey] = { atomId, askedAt: at, taskId };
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
  const today = at ?? new Date().toISOString().slice(0, 10);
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
    // 规则：上一条证据是同类型通过 + 本次通过 → done（连续 2 次）
    const last = prevEvidence.at(-1);
    if (last !== undefined && last.passed && last.check === check) {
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
  const today = at ?? new Date().toISOString().slice(0, 10);
  const u = await tx.doc(UnjudgedDoc);
  u[atomId] = [...(withoutCheck(u[atomId], check) ?? []), { at: today, check, reason, detail }];
}

/** 追加一条待投递的消息。 */
export async function commitOutbox(tx: Tx, item: OutboxItem): Promise<void> {
  (await tx.doc(OutboxDoc)).items.push(item);
}

/** 这条去重记录算不算处理完：没有 status 的旧格式算处理完。 */
export function inboundSeenDone(entry: SeenEntry): boolean {
  return (entry.status ?? "done") === "done";
}

/** 登记一条入站事件。返回 undefined = 处理过了（done，含旧格式），丢弃；否则要处理：新事件记成 pending，
 *  上次没处理完的（也是 pending）重新处理，replies 是上一次没走完的处理已经发过的回复的键（首次处理时为空），
 *  taskId 是上一次已经把这条消息识别成回答、绑上去的那道题（有它就不再走路由、只投那道题）。
 *  登记先于处理——效果落库、处理成功走完之后由 commitInboundDone 标成 done。 */
export async function commitInboundSeen(
  tx: Tx,
  id: string,
  at: string,
): Promise<{ readonly replies: readonly string[]; readonly taskId?: number } | undefined> {
  const d = await tx.doc(InboundSeenDoc);
  const prev = d.items.find((e) => e.id === id);
  if (prev !== undefined && inboundSeenDone(prev)) return undefined;
  if (prev !== undefined) {
    return {
      replies: [...(prev.replies ?? [])],
      ...(prev.taskId === undefined ? {} : { taskId: prev.taskId }),
    };
  }
  d.items.push({ id, at, status: "pending" });
  if (d.items.length > INBOUND_SEEN_LIMIT) d.items.splice(0, d.items.length - INBOUND_SEEN_LIMIT);
  return { replies: [] };
}

/** 记下：这次处理往发件箱放了一条键为 key 的回复（与发件箱的写入放在同一个 commit 里）。 */
export async function commitInboundReply(tx: Tx, id: string, key: string): Promise<void> {
  const d = await tx.doc(InboundSeenDoc);
  const entry = d.items.find((e) => e.id === id);
  if (entry === undefined) return;
  entry.replies = [...(entry.replies ?? []), key].slice(-INBOUND_REPLIES_LIMIT);
}

/** 把一条入站事件绑到它当时投给的那道题上（entry 不存在就什么都不做，同 commitInboundReply 的写法）。
 *  调用方把它放在答案信号之前的那次提交里：信号提交之前崩了，重投时也能从记录里读回这道题。 */
export async function commitInboundTaskId(tx: Tx, id: string, taskId: number): Promise<void> {
  const d = await tx.doc(InboundSeenDoc);
  const entry = d.items.find((e) => e.id === id);
  if (entry === undefined) return;
  entry.taskId = taskId;
}

/** 一条入站事件处理成功走完：标成 done，之后重投丢弃。已经是 done 的（效果落库的那次提交里就标过的）什么都不写。 */
export async function commitInboundDone(tx: Tx, id: string): Promise<void> {
  const d = await tx.doc(InboundSeenDoc);
  const entry = d.items.find((e) => e.id === id);
  if (entry !== undefined && !inboundSeenDone(entry)) entry.status = "done";
}

/** LearnLoop 工作区：持有一个 durable Session 和根会话。 */
export class Workspace {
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

  /** 读当前未判定项（键 = atom id；不存在返回空对象）。 */
  async unjudged(): Promise<UnjudgedValue> {
    return (await this.session.snapshot(UnjudgedDoc, this.#ctx)) ?? {};
  }

  /** 读主动触达的节奏设置与记录（没设置过就是默认值）。 */
  async rhythm(): Promise<RhythmValue> {
    return (await this.session.snapshot(RhythmDoc, this.#ctx)) ?? defaultRhythm();
  }

  /** 改节奏设置（模式、免打扰时段、每日上限、退避时长、主动触达的去向）。 */
  async setRhythm(
    patch: Partial<Pick<RhythmValue, "mode" | "quietHours" | "dailyCap" | "backoffHours" | "homeThreadKey">>,
  ): Promise<void> {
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
        await tx.doc(InboundSeenDoc);
        await tx.doc(DeadLetterDoc);
        await tx.doc(AssessorFailDoc);
      },
      this.#ctx,
    );
  }

  /** 每个话题上最近一道题的情况（陪学的上下文）。 */
  async tutorMemory(): Promise<TutorValue> {
    return (await this.session.snapshot(TutorDoc, this.#ctx)) ?? {};
  }

  /** 发件箱里被放弃的消息留痕（丢信）。 */
  async deadLetters(): Promise<DeadLetterValue> {
    return (await this.session.snapshot(DeadLetterDoc, this.#ctx)) ?? { items: [] };
  }

  /** 评估器故障留痕（不进 UnjudgedDoc：那是判分故障、按原子归档的，语义不同）。 */
  async assessorFailures(): Promise<AssessorFailValue> {
    return (await this.session.snapshot(AssessorFailDoc, this.#ctx)) ?? { items: [] };
  }

  async close(): Promise<void> {
    await this.session.close(this.#ctx);
  }
}
