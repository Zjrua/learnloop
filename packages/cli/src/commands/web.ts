/** learnloop web [--port 3180] [--open] [--json-ready]：启动本地浅色莫兰迪 Web 工作台。 */

import { spawn } from "node:child_process";
import { fail, optionValue, type CliContext } from "../shared.ts";
import { DEFAULT_WEB_PORT, startWebServer } from "../web/server.ts";

function openBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // 浏览器打开失败不影响服务继续运行
  }
}

export async function webCommand(ctx: CliContext): Promise<void> {
  const portRaw = optionValue(ctx.rest, "--port");
  let port = DEFAULT_WEB_PORT;
  if (portRaw !== undefined) {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      fail(`无效端口 --port ${portRaw}（必须是 0–65535 的整数）`);
    }
    port = parsed;
  }

  const shouldOpen = ctx.rest.includes("--open");
  const jsonReady = ctx.rest.includes("--json-ready");

  const handle = await startWebServer({
    graph: ctx.graph,
    db: ctx.db,
    atomsDir: ctx.atomsDir,
    port,
  });

  if (jsonReady) {
    // 机器可读单行就绪信号，供 apps/desktop Electron RunAsNode 挂载
    process.stdout.write(`${JSON.stringify({ url: handle.url, port: handle.port })}\n`);
  } else {
    console.log(`LearnLoop Web 工作台已启动: ${handle.url}`);
    console.log(`原子目录: ${ctx.atomsDir}`);
    console.log(`数据库:   ${ctx.db}（读走只读快照，写经单写者通道）`);
    console.log("按 Ctrl-C 退出。");
  }

  if (shouldOpen) {
    openBrowser(handle.url);
  }

  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });

  await handle.close();
}

export { webCommand as cmdWeb };
