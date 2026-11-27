/** Router：注意力的守门人（借鉴 dsh-superagent）。
 *
 * 一条外部消息进来，先过零 token 的确定性门禁（Gate），判不了的才交给模型评估（Assessor）。
 * Router 自己不干活，只决定「接不接、交给谁」。
 *
 * 「学」和「练」是两件事：想学、想弄懂一块知识（study）交给陪学去讲；想做题、被考（micro）才出题。
 * 以前「想学」一律当成出题，学生答错后说「给我讲讲这一块」，换来的是同一道题再出一遍。
 *
 * 学生自己发来的消息永远不算打扰，不受节奏门禁；门禁只管 daemon 主动找人（见 rhythm.ts）。 */

export type WorkerKind = "learn" | "chat" | "ingest";

export type Intent =
  | { readonly kind: "micro" }
  | { readonly kind: "study"; readonly topic?: string; readonly voice?: true }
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

/** 模型的四分类：learn = 想学、想弄懂（交给陪学）；practice = 想做题、被考。 */
export type Assessment = { readonly intent: "learn" | "practice" | "chat" | "ignore"; readonly reason: string };
export type Assessor = (text: string) => Promise<Assessment>;

const URL_RE = /https?:\/\/[^\s<>"'）)\]]+/;

/** 「讲讲 X」里 X 的话尾巴：「这一块吗」「函数调用是什么」→ 指代词由 daemon 结合话题上下文去认，这里只把话题收拾干净。 */
export function cleanTopic(raw: string): string {
  let topic = raw.trim();
  for (let guard = 0; guard < 4; guard++) {
    // 「么」不算语气词：它是「什么」的一部分。先去语气词再去话尾巴，循环到不再变化
    const bare = topic.replace(/(?:吗|呢|吧|啊|呀|哈|嘛)+$/u, "");
    const next = bare.replace(/(?:是什么意思|是什么|是怎么回事|的知识点|这个知识点|这块知识|的知识)$/u, "");
    if (next === topic) break;
    topic = next;
  }
  return topic.trim();
}

/** 卡住/不会时的前置表达：「不会，给我讲讲」「忘了，讲一下这一块」。注意不要放单独的「不」「别」——「你别讲了」不是请求。 */
const STUCK = String.raw`(?:(?:我)?(?:不会|不懂|不明白|没懂|没听懂|忘了|想不起来|答不上来|卡住了)[\s,，。！!]*)*`;
/** 请求的前缀，可以叠着用：「那你能给我」「能不能简单」「用语音给我」。「别」「不」这类否定词不在里面——「你别讲了」不会被当成请求。 */
const ASK = String.raw`${STUCK}(?<prefix>(?:[\s,，]*(?:(?:用|发)?语音|那|那么|所以|能|能不能|可不可以|可以|请|请你|你|你能|你给我|给我|帮我|麻烦|我想|我要|就|也|再|还|详细|稍微|简单))*)`;
/** 显式要求语音讲解的修饰词。 */
const VOICE_MOD = String.raw`(?<voice>(?:用|发)?语音)?`;
/** 「讲」的各种说法。 */
const TEACH = String.raw`(?:讲解|讲讲|讲一下|讲解一下|说说|说一说|解释|解释一下|科普一下|教教我|教教|教我|我想学|我要学|想学)`;

/** 显式命令：学生自己发的，不用模型判。第二个元素从匹配结果里取出意图（带话题的要把话题取出来）。 */
const COMMANDS: readonly (readonly [RegExp, (m: RegExpExecArray) => Intent])[] = [
  // 练：做题
  [/^(?:再来一题|下一题|来一题|出题|考考我|考我一下|测测我|自测|复习|开始|继续)[。！!]?$/u, () => ({ kind: "micro" })],
  [/^(?:计划|今日计划|今天学什么)[。！!？?]?$/u, () => ({ kind: "plan" })],
  [/^(?:状态|进度)[。！!？?]?$/u, () => ({ kind: "status" })],
  [/^(?:停|停止|别打扰|不学了|放弃)[。！!]?$/u, () => ({ kind: "stop" })],
  // 学：讲这个话题上最近问的那道题（可选带「语音」）
  [
    new RegExp(String.raw`^${VOICE_MOD}(?:${TEACH}|学习)[。！!？?]?$`, "u"),
    (m) => (m.groups?.voice ? { kind: "study", voice: true } : { kind: "study" }),
  ],
  [
    /^(?:这一块|这块|这个|这道题|这题|刚才那道题|它)(?:是)?(?:什么意思|怎么理解|是怎么回事|为什么(?:这样|要这样)?)[。！!？?]?$/u,
    () => ({ kind: "study" }),
  ],
  // 学：讲某个话题（支持「不会，给我讲讲」「用语音给我讲讲 X」「给我用语音讲讲 X」）
  [
    new RegExp(String.raw`^${ASK}\s*${TEACH}(?:一下)?\s*(?<topic>.*?)[。！!？?]*$`, "u"),
    (m) => {
      const topic = cleanTopic(m.groups?.topic ?? "");
      const hasVoice = /语音/u.test(m.groups?.prefix ?? "");
      const voice = hasVoice ? ({ voice: true } as const) : {};
      return topic === "" ? { kind: "study", ...voice } : { kind: "study", topic, ...voice };
    },
  ],
];

function commandOf(text: string): Intent | undefined {
  for (const [re, intent] of COMMANDS) {
    const m = re.exec(text);
    if (m !== null) return intent(m);
  }
  return undefined;
}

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
  // 想学、想弄懂 → 陪学（讲哪一块由 daemon 结合话题上下文去认）；想做题、被考 → 出题
  if (a.intent === "learn") {
    return { action: "accept", worker: "learn", intent: { kind: "study" }, reason: a.reason };
  }
  if (a.intent === "practice") {
    return { action: "accept", worker: "learn", intent: { kind: "micro" }, reason: a.reason };
  }
  if (a.intent === "ignore") return { action: "ignore", reason: a.reason };
  return { action: "accept", worker: "chat", intent: { kind: "chat" }, reason: a.reason };
}
