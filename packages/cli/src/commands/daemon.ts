/** learnloop daemon [--channel cli|feishu] [--mode observe|auto]：常驻的 Router-Worker。
 *  cli 通道从 stdin 读消息、往 stdout 回，适合本地试用与排错；
 *  feishu 通道用长连接收事件（需要飞书应用的 App ID 与 Secret），主动触达发到与学生的单聊。 */

import { createInterface } from "node:readline/promises";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import { createFeishuChannel, loadFeishuConfig, startDaemon, type Channel } from "@learnloop/daemon";
import type { ProactiveMode } from "@learnloop/durable";
import { loadVoiceConfig } from "@learnloop/agent";
import { fail, loadLlm, openWritable, optionValue, type CliContext } from "../shared.ts";

export async function daemonCommand(ctx: CliContext): Promise<void> {
  const channelName = optionValue(ctx.rest, "--channel") ?? "cli";
  if (channelName !== "cli" && channelName !== "feishu") fail(`不认识的通道 ${channelName}（可用: cli、feishu）`);

  const mode = optionValue(ctx.rest, "--mode");
  if (mode !== undefined) {
    if (mode !== "observe" && mode !== "auto") fail("--mode 只能是 observe 或 auto");
    const workspace = await openWritable(ctx);
    try {
      await workspace.setRhythm({ mode: mode as ProactiveMode });
    } finally {
      await workspace.close();
    }
  }

  const llm = await loadLlm("daemon");
  const voice = loadVoiceConfig();
  const log = (line: string): void => console.error(`  ${line}`);
  const features = voice === undefined ? " · 未配置语音与联网" : " · 语音与联网已开启";
  const modeLine = (mode: "observe" | "auto"): string =>
    mode === "observe" ? "observe（只推演不真推，learnloop rhythm 看）" : "auto（会真推）";

  if (channelName === "feishu") {
    const config = loadFeishuConfig();
    if (config === undefined) {
      fail("飞书通道需要 LEARNLOOP_FEISHU_APP_ID / _APP_SECRET（见 docs/usage.md「飞书通道」）");
    }
    const feishu = createFeishuChannel(config, { onLog: log });
    // 会话报废时 daemon 会记一行原因并调用它：以非零状态码收尾退出，不做连着却什么都答不上来的僵尸
    let stop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    const daemon = await startDaemon({
      db: ctx.db,
      atomsDir: ctx.atomsDir,
      graph: ctx.graph,
      channel: feishu.channel,
      // 没配 chat_id 就先不知道发到哪：学生在单聊里发来第一条消息后记住
      defaultThreadKey: config.defaultChatId === undefined ? "" : `feishu:chat:${config.defaultChatId}`,
      llm,
      ...(voice === undefined ? {} : { voice }),
      onLog: log,
      onSessionFailed: () => {
        process.exitCode = 1;
        stop();
      },
    });
    feishu.start();
    const rhythm = await daemon.workspace.rhythm();
    console.log(`daemon 已启动（通道 feishu · 主动触达 ${modeLine(rhythm.mode)}${features}）。Ctrl-C 退出。`);
    // 库里记住的会话也算数：之前在单聊里发过消息的话，这里就不用再提示
    if (rhythm.homeThreadKey === undefined) {
      console.log("还没指定主动触达发到哪：在单聊里给机器人发一条消息，它会记住那个会话。");
    }
    await stopped;
    feishu.stop();
    await daemon.close();
    return;
  }

  const channel: Channel = {
    name: "cli",
    send: async (_threadKey, msg) => {
      console.log(`\n📱 ${msg.text}\n`);
    },
  };
  // 会话报废时关掉输入：循环随之结束，以非零状态码退出
  let stop: () => void = () => {};
  const daemon = await startDaemon({
    db: ctx.db,
    atomsDir: ctx.atomsDir,
    graph: ctx.graph,
    channel,
    defaultThreadKey: "cli:default",
    llm,
    ...(voice === undefined ? {} : { voice }),
    onLog: log,
    onSessionFailed: () => {
      process.exitCode = 1;
      stop();
    },
  });
  const rhythm = await daemon.workspace.rhythm();
  console.log(`daemon 已启动（通道 cli · 主动触达 ${modeLine(rhythm.mode)}${features}）`);
  console.log("直接打字：「来一题」做题、「讲解」陪学、「停」放弃这道题；:audio <文件> 发语音；/quit 退出。\n");

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  stop = () => rl.close();
  let n = 0;
  try {
    for await (const line of rl) {
      const text = line.trim();
      if (text === "/quit") break;
      if (text === "") continue;
      if (text.startsWith(":audio ")) {
        const file = text.slice(7).trim();
        try {
          const bytes = await readFile(file);
          await daemon.inbound({
            id: `cli:${Date.now()}:${(n += 1)}`,
            threadKey: "cli:default",
            text: "",
            audio: { bytes, filename: basename(file) },
            home: true,
          });
        } catch (e) {
          console.error(`读不了 ${file}: ${(e as Error).message}`);
        }
        continue;
      }
      await daemon.inbound({ id: `cli:${Date.now()}:${(n += 1)}`, threadKey: "cli:default", text, home: true });
    }
  } catch (e) {
    // 不往上抛：main 的兜底会立刻 process.exit，而 daemon 关闭时还有句柄在收尾
    console.error(`错误: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
    await daemon.close();
  }
}
