/** learnloop daemon [--channel cli] [--mode observe|auto]：常驻的 Router-Worker。
 *  cli 通道从 stdin 读消息、往 stdout 回，适合本地试用与排错；主动触达也发到这个通道。 */

import { createInterface } from "node:readline/promises";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import { startDaemon, type Channel } from "@learnloop/daemon";
import type { ProactiveMode } from "@learnloop/durable";
import { loadVoiceConfig } from "@learnloop/agent";
import { fail, loadLlm, openWritable, optionValue, type CliContext } from "../shared.ts";

export async function daemonCommand(ctx: CliContext): Promise<void> {
  const channelName = optionValue(ctx.rest, "--channel") ?? "cli";
  if (channelName !== "cli") fail(`不认识的通道 ${channelName}（目前只有 cli）`);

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
  const channel: Channel = {
    name: "cli",
    send: async (_threadKey, msg) => {
      console.log(`\n📱 ${msg.text}\n`);
    },
  };
  const daemon = await startDaemon({
    db: ctx.db,
    atomsDir: ctx.atomsDir,
    graph: ctx.graph,
    channel,
    llm,
    ...(voice === undefined ? {} : { voice }),
    onLog: (line) => console.error(`  ${line}`),
  });
  const rhythm = await daemon.workspace.rhythm();
  console.log(
    `daemon 已启动（通道 cli · 主动触达 ${rhythm.mode}${voice === undefined ? " · 未配置语音与联网" : " · 语音与联网已开启"}）`,
  );
  console.log("直接打字；:audio <文件> 发语音；/quit 退出。\n");

  const rl = createInterface({ input: process.stdin, output: process.stderr });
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
          await daemon.inbound({ id: `cli:${Date.now()}:${(n += 1)}`, threadKey: "cli:default", text: "", audio: { bytes, filename: basename(file) } });
        } catch (e) {
          console.error(`读不了 ${file}: ${(e as Error).message}`);
        }
        continue;
      }
      await daemon.inbound({ id: `cli:${Date.now()}:${(n += 1)}`, threadKey: "cli:default", text });
    }
  } finally {
    rl.close();
    await daemon.close();
  }
}
