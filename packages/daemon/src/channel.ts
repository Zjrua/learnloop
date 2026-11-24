/** 通道：消息从哪里来、回到哪里去。Router-Worker 不关心是飞书还是终端。 */

import type { Audio } from "@learnloop/agent";

export type InboundMessage = {
  /** 通道内的消息 id：通道可能重发，daemon 用它去重 */
  readonly id: string;
  /** 话题 key。同一话题的后续消息直投给已绑定的 worker */
  readonly threadKey: string;
  readonly text: string;
  readonly audio?: Audio;
  /** 这是学生与助手的「主场」会话（终端的默认话题、飞书的单聊）：主动触达可以发到这里 */
  readonly home?: boolean;
};

export type OutboundMessage = {
  readonly text: string;
};

export type MessageHandler = (msg: InboundMessage) => Promise<void>;

export type Channel = {
  readonly name: string;
  send(threadKey: string, msg: OutboundMessage): Promise<void>;
  /** 推模式通道（飞书）用：登记之后，通道每收到一条消息就调用它。终端这种拉模式通道可以不实现。 */
  readonly onMessage?: (handler: MessageHandler) => void;
};
