/** 各命令共用的东西：上下文、参数小工具、只读 / 可写两种打开方式、LLM 配置。 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Atom, deriveStates, type Graph, type MasteryState } from "@learnloop/core";
import {
  EMPTY_READER,
  type DeadLetterValue,
  type MasteryValue,
  type RhythmValue,
  type UnjudgedValue,
  Workspace,
  openSharedStorage,
  openSnapshot,
} from "@learnloop/durable";
import { type LlmConfig, loadEnvFile, loadLlmConfig } from "@learnloop/agent";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

/** index.ts 解析完全局参数后交给各命令的东西。rest 是命令之后的原始参数。 */
export type CliContext = {
  readonly rest: readonly string[];
  readonly atomsDir: string;
  readonly db: string;
  readonly graph: Graph;
};

/** 一次读出来的全部状态：纯读命令的输入。 */
export type ReadState = {
  readonly graph: Graph;
  readonly mastery: MasteryValue;
  readonly states: ReadonlyMap<string, MasteryState>;
  readonly unjudged: UnjudgedValue;
  readonly rhythm: RhythmValue;
  /** 发件箱里被放弃的消息留痕（丢信） */
  readonly deadLetters: DeadLetterValue;
};

export function fail(msg: string): never {
  console.error(`错误: ${msg}`);
  process.exit(1);
}

/** 去掉 ka/ 前缀的短 id，给用户看的。 */
export const id = (a: { readonly id: string }): string => a.id.replace("ka/", "");

/** slug → 原子（ka/ 前缀可省）；不存在则报错退出。 */
export function atomBySlug(graph: Graph, slug: string): Atom {
  const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
  const atom = graph.atoms.get(atomId);
  if (atom === undefined) fail(`原子不存在: ${atomId}（learnloop status 查看全部）`);
  return atom;
}

/** 后面跟一个值的选项。 */
const VALUE_FLAGS = new Set([
  "--atoms", "--db", "--limit", "--line", "--lines", "--manifest",
  "--minutes", "--voice", "--channel", "--mode", "--cap", "--quiet",
]);

/** 命令的位置参数：第一个既不是选项、也不是选项值的参数。 */
export function positional(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("--")) return arg;
  }
  return undefined;
}

/** `--x <值>` 选项的解析结果：没传 / 合法值，以及四种用得不对的形态——
 *  empty（缺值）、flag（值是另一个选项）、blank（空串或全是空白）、duplicate（传了不止一次）。 */
export type ValueOption =
  | { readonly kind: "missing" }
  | { readonly kind: "empty" }
  | { readonly kind: "flag"; readonly flag: string }
  | { readonly kind: "blank" }
  | { readonly kind: "duplicate"; readonly values: readonly string[] }
  | { readonly kind: "value"; readonly value: string };

/** 解析一个带值选项（纯函数，供测试与报错共用）。用得不对的不替学生猜：`--db --atoms` 不把 `--db` 当库名、
 *  `--atoms a --atoms b` 不悄悄取第一个。 */
export function parseValueOption(rest: readonly string[], name: string): ValueOption {
  // 每次出现时紧跟在它后面的那个参数（没跟就是 undefined）
  const values = rest.flatMap((arg, i): (string | undefined)[] => (arg === name ? [rest[i + 1]] : []));
  if (values.length === 0) return { kind: "missing" };
  if (values.length > 1) return { kind: "duplicate", values: values.map((v) => v ?? "") };
  const value = values[0];
  if (value === undefined) return { kind: "empty" };
  if (value.trim() === "") return { kind: "blank" };
  if (value.startsWith("--")) return { kind: "flag", flag: value };
  return { kind: "value", value };
}

/** 这个选项用得不对时的说明；没问题时 undefined。 */
export function optionProblem(name: string, parsed: ValueOption): string | undefined {
  switch (parsed.kind) {
    case "empty":
      return `${name} 需要一个值`;
    case "flag":
      return `${name} 需要一个值（后面跟的是另一个选项 ${parsed.flag}）`;
    case "blank":
      return `${name} 需要一个值（收到的是空串）`;
    case "duplicate":
      return `${name} 只能传一次（收到了 ${parsed.values.join("、")}）`;
    default:
      return undefined;
  }
}

/** 选项的值（`--db <path>` 形态）；没给这个选项时为 undefined，用得不对（缺值 / 值是另一个选项 / 空串 /
 *  重复传）时报错退出。所有带值选项都从这里走。 */
export function optionValue(rest: readonly string[], name: string): string | undefined {
  const parsed = parseValueOption(rest, name);
  const problem = optionProblem(name, parsed);
  if (problem !== undefined) return fail(problem);
  return parsed.kind === "value" ? parsed.value : undefined;
}

/** 纯读命令的状态来源。库不存在 = 空证据（首次使用）；存在则走只读快照，真库不会被写。 */
export async function readState(ctx: CliContext): Promise<ReadState> {
  const reader = existsSync(ctx.db) ? await openSnapshot(ctx.db) : EMPTY_READER;
  try {
    const mastery = await reader.mastery();
    const direct = new Map<string, "done" | "learning">();
    for (const [atomId, record] of Object.entries(mastery)) direct.set(atomId, record.state);
    return {
      graph: ctx.graph,
      mastery,
      states: deriveStates(ctx.graph, direct),
      unjudged: await reader.unjudged(),
      rhythm: await reader.rhythm(),
      deadLetters: await reader.deadLetters(),
    };
  } finally {
    await reader.close();
  }
}

/** 写命令用：可写工作区。调用方负责 close()。
 *  与 daemon 共用同一个库（openSharedStorage + 文档不缓存）：终端里发的 id 不和长开的 daemon 撞号，
 *  刚从库里读的证据链也不会是 daemon 写之前的旧稿（见 @learnloop/durable 的 shared-storage.ts）。 */
export async function openWritable(ctx: CliContext): Promise<Workspace> {
  await mkdir(join(ctx.db, ".."), { recursive: true });
  return Workspace.open(
    createSession(await openSharedStorage(ctx.db), { documentRetentionMs: 0 }),
    BACKGROUND_CONTEXT,
  );
}

/** study / check / settle 的 LLM 配置。
 * 本地 oMLX 优先（不覆盖已有 key），.env 为远端 fallback。 */
export async function loadLlm(what: string): Promise<LlmConfig> {
  for (const file of [".env.omlx", ".env", ".env.local"]) {
    await loadEnvFile(join(process.cwd(), file));
  }
  try {
    return loadLlmConfig();
  } catch (e) {
    fail(`${what} 需要 LLM 配置: ${(e as Error).message}`);
  }
}
