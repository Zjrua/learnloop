/** 通道：消息从哪里来、回到哪里去。Router-Worker 不关心是飞书还是终端。 */

import type { Audio } from "@learnloop/agent";
import type { OutboundCard } from "@learnloop/durable";

export type InboundImage = {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly filename?: string;
};

export type InboundFile = {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mimeType?: string;
};

export type InboundMessage = {
  /** 通道内的消息 id：通道可能重发，daemon 用它去重 */
  readonly id: string;
  /** 话题 key。同一话题的后续消息直投给已绑定的 worker */
  readonly threadKey: string;
  readonly text: string;
  readonly audio?: Audio;
  readonly audioError?: string;
  readonly image?: InboundImage;
  readonly imageError?: string;
  readonly file?: InboundFile;
  readonly fileError?: string;
  /** 这是学生与助手的「主场」会话（终端的默认话题、飞书的单聊）：主动触达可以发到这里 */
  readonly home?: boolean;
  /** 学生点的是卡片上的按钮，不是发来一条消息（text 为空）：id 是按钮的标识，value 是按钮随身带的参数 */
  readonly button?: { readonly id: string; readonly value?: Readonly<Record<string, unknown>> };
};

export type OutboundMessage = {
  /** 纯文字：通道不支持卡片时发它 */
  readonly text: string;
  /** 卡片（可选）：支持的通道渲染成带按钮的卡片 */
  readonly card?: OutboundCard;
  /** 引用回复的目标消息 id（可选）：单聊中可将回复关联到触发消息 */
  readonly replyTo?: string;
};

/** 流式卡片句柄（如飞书 CardKit 2.0 打字机输出）。 */
export type StreamHandle = {
  /** 传入截至当前的完整累积正文 */
  update(content: string): Promise<void>;
  /** 收尾：关闭流式状态并写入最终卡片（含交互按钮与脚注） */
  finish(finalCard: OutboundCard): Promise<void>;
  /** 异常中止：关闭流式状态并展示错误提示 */
  abort(fallbackText?: string): Promise<void>;
};

export type MessageHandler = (msg: InboundMessage) => Promise<void>;

export type Channel = {
  readonly name: string;
  send(threadKey: string, msg: OutboundMessage): Promise<void>;
  /** 发一条语音回复（可选：飞书转 Opus 上传后发 audio；终端等不支持的通道省略） */
  readonly sendAudio?: (threadKey: string, audio: { readonly bytes: Uint8Array; readonly mime: string }) => Promise<void>;
  /** 给用户的某条消息贴「正在处理」状态（如飞书 Typing 表情），返回清理函数。失败应静默降级，不阻断主流程。 */
  readonly typing?: (messageId: string) => Promise<() => Promise<void>>;
  /** 启动一张流式卡片（打字机效果）。不支持或权限不足时返回 undefined，由调用方回退普通卡片。 */
  readonly startStream?: (
    threadKey: string,
    initialCard: OutboundCard,
    replyTo?: string,
  ) => Promise<StreamHandle | undefined>;
  /** 推模式通道（飞书）用：登记之后，通道每收到一条消息就调用它。终端这种拉模式通道可以不实现。 */
  readonly onMessage?: (handler: MessageHandler) => void;
};
