/** Router：注意力的守门人（借鉴 dsh-superagent）。
 *
 * 一条外部消息进来，先过零 token 的确定性门禁（Gate），判不了的才交给模型评估（Assessor）。
 * Router 自己不干活，只决定「接不接、交给谁」。
 *
 * 学生自己发来的消息永远不算打扰，不受节奏门禁；门禁只管 daemon 主动找人（见 rhythm.ts）。 */

export type WorkerKind = "learn" | "chat" | "ingest";

export type Intent =
  | { readonly kind: "micro" }
  | { readonly kind: "plan" }
  | { readonly kind: "status" }
  | { readonly kind: "stop" }
  | { readonly kind: "ingest"; readonly url: string }
  | { readonly kind: "chat" };

export type Decision =
  | { readonly action: "attach"; readonly reason: string }
  | { readonly action: "accept"; readonly worker: WorkerKind; readonly intent: Intent; readonly reason: string }
  | { readonly action: "ignore"; readonly reason: string };

export type RouterInput = {
  readonly text: string;
  readonly hasAudio: boolean;
  /** 这个话题上有没有一道题正在等回答 */
  readonly asked: boolean;
};

export type Assessment = { readonly intent: "learn" | "chat" | "ignore"; readonly reason: string };
export type Assessor = (text: string) => Promise<Assessment>;

const URL_RE = /https?:\/\/[^\s<>"'）)\]]+/;

/** 显式命令：学生自己发的，不用模型判。 */
const COMMANDS: readonly (readonly [RegExp, Intent])[] = [
  [/^(?:再来一题|下一题|来一题|出题|开始|复习|学习|继续)[。！!]?$/u, { kind: "micro" }],
  [/^(?:计划|今日计划|今天学什么)[。！!？?]?$/u, { kind: "plan" }],
  [/^(?:状态|进度)[。！!？?]?$/u, { kind: "status" }],
  [/^(?:停|停止|别打扰|不学了|放弃)[。！!]?$/u, { kind: "stop" }],
];

const commandOf = (text: string): Intent | undefined => COMMANDS.find(([re]) => re.test(text))?.[1];

/** 确定性门禁。返回 undefined 表示规则判不了，要交给 Assessor。 */
export function gate(input: RouterInput): Decision | undefined {
  const text = input.text.trim();
  if (!input.hasAudio) {
    const command = commandOf(text);
    if (command !== undefined) {
      return { action: "accept", worker: "learn", intent: command, reason: `显式命令（${command.kind}）` };
    }
  }
  // 这个话题正在等回答：后续消息就是回答，直投给那次检验，不再过 Router
  if (input.asked) return { action: "attach", reason: "这个话题正在等回答" };
  if (input.hasAudio) {
    return { action: "accept", worker: "learn", intent: { kind: "micro" }, reason: "发来一段语音：先出一道题" };
  }
  if (text === "") return { action: "ignore", reason: "空消息" };
  const url = URL_RE.exec(text)?.[0];
  if (url !== undefined && text.length - url.length <= 20) {
    return { action: "accept", worker: "ingest", intent: { kind: "ingest", url }, reason: "消息就是一个链接" };
  }
  return undefined;
}

export async function route(assessor: Assessor, input: RouterInput): Promise<Decision> {
  const gated = gate(input);
  if (gated !== undefined) return gated;
  const a = await assessor(input.text);
  if (a.intent === "learn") {
    return { action: "accept", worker: "learn", intent: { kind: "micro" }, reason: a.reason };
  }
  if (a.intent === "ignore") return { action: "ignore", reason: a.reason };
  return { action: "accept", worker: "chat", intent: { kind: "chat" }, reason: a.reason };
}
