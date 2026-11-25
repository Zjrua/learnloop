/** 通道：消息从哪里来、回到哪里去。Router-Worker 不关心是飞书还是终端。 */

import type { Audio } from "@learnloop/agent";
import type { OutboundCard } from "@learnloop/durable";

export type InboundMessage = {
  /** 通道内的消息 id：通道可能重发，daemon 用它去重 */
  readonly id: string;
  /** 话题 key。同一话题的后续消息直投给已绑定的 worker */
  readonly threadKey: string;
  readonly text: string;
  readonly audio?: Audio;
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
  /** 幂等键（可选）：outbox 条目的 id。通道拿它做服务端去重（飞书两个发送接口的 uuid）——
   *  投递超时后按失败重试，而通道后来其实送成了：同一个键保证不重复落地。 */
  readonly id?: string;
};

export type MessageHandler = (msg: InboundMessage) => Promise<void>;

export type Channel = {
  readonly name: string;
  send(threadKey: string, msg: OutboundMessage): Promise<void>;
  /** 推模式通道（飞书）用：登记之后，通道每收到一条消息就调用它。终端这种拉模式通道可以不实现。
   *  顺序：同一个话题里的消息（文字、语音、按钮点击）按到达顺序调用；不同话题之间不保证先后，也互不等待。
   *  handler 返回的 promise 什么时候了结是 daemon 的事（它对处理本身仍是串行的）。 */
  readonly onMessage?: (handler: MessageHandler) => void;
};
