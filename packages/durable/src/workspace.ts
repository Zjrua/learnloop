/** LearnLoop 的 durable 层：封装 pi-durable，定义 loop 用的文档与记录。
 *
 * 核心映射（M1 范围）：
 *   - 一个 LearnLoop 工作区 = 一个 Session（storage 由调用方注入）
 *   - mastery 状态 = 根会话上的 rewindable conversation doc（可按 entry 回读历史）
 *   - 学习对话 = conversation + entries
 *   - check 证据 = mastery doc 里的 evidence 数组（追加式）
 */

// chord 1.6 起根入口不再转出 context 子模块（pi-durable 自身也从这里引）
import type { Context } from "@earendil-works/chord/context";
import type {
  ConversationId,
  EntryId,
  JsonObject,
  Session,
} from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import type { CheckType } from "@learnloop/core";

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

  /** 记录一条 check 证据并更新状态。passed→按规则推进 state。
   * at：证据日期（YYYY-MM-DD），默认今天；历史导入时传实际完成日。 */
  async recordEvidence(
    atomId: string,
    check: CheckType,
    passed: boolean,
    note?: string,
    at?: string,
  ): Promise<void> {
    const today = at ?? new Date().toISOString().slice(0, 10);
    await this.session.commit(async (tx) => {
      const m = await tx.doc(MasteryDoc, this.rootConversationId);
      const prev = m[atomId];
      const prevEvidence = prev?.evidence ?? [];
      const nextNote = note === undefined ? undefined : note;
      const entry = {
        at: today,
        check,
        passed,
        ...(nextNote === undefined ? {} : { note: nextNote }),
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
      const evidence = [...prevEvidence, entry];
      const record: AtomMastery = {
        state,
        evidence,
        ...(lastPassedAt === undefined ? {} : { lastPassedAt }),
      };
      m[atomId] = record;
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

  async close(): Promise<void> {
    await this.session.close(this.#ctx);
  }
}
