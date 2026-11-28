/** 本地 Web 工作台 HTTP 服务（纯 Node 内置 node:http，绑定 127.0.0.1，零外部依赖）。 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import type { Graph } from "@learnloop/core";
import { DEFAULT_CODE_TIMEOUT_MS } from "@learnloop/agent";
import { handleApiRequest, type ApiContext } from "./api.ts";
import { renderWorkbenchHtml } from "./ui.ts";
import { CodeWatcher } from "./watcher.ts";

export const DEFAULT_WEB_PORT = 3180;

export type WebServerOptions = {
  readonly graph: Graph;
  readonly db: string;
  readonly atomsDir: string;
  /** 可选覆盖 content 目录；默认与 atomsDir 同级 `../content` */
  readonly contentDir?: string;
  /** 默认 127.0.0.1（仅本机可访问） */
  readonly host?: string;
  /** 默认 3180；传 0 使用 OS 分配的临时空闲端口 */
  readonly port?: number;
  /** code-problem verify 执行超时（毫秒），默认 30s */
  readonly verifyTimeoutMs?: number;
  /** 保存即验防抖毫秒数，默认 250ms */
  readonly watchDebounceMs?: number;
  /** 注入时钟，便于确定性测试 */
  readonly now?: () => Date;
};

export type WebServerHandle = {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly watcher: CodeWatcher;
  close(): Promise<void>;
};

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? DEFAULT_WEB_PORT;
  const resolvedAtomsDir = resolve(options.atomsDir);
  const verifyCwd = dirname(resolvedAtomsDir);
  const contentDir = options.contentDir === undefined ? join(verifyCwd, "content") : resolve(options.contentDir);
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS;

  const watcher = new CodeWatcher({
    verifyCwd,
    ...(options.watchDebounceMs === undefined ? {} : { debounceMs: options.watchDebounceMs }),
    timeoutMs: verifyTimeoutMs,
  });

  const apiCtx: ApiContext = {
    graph: options.graph,
    db: options.db,
    atomsDir: resolvedAtomsDir,
    contentDir,
    verifyCwd,
    verifyTimeoutMs,
    watcher,
    now: options.now ?? (() => new Date()),
  };

  const html = renderWorkbenchHtml();
  let boundPort = requestedPort;

  const isAllowedHost = (rawHost: string | undefined): boolean => {
    if (rawHost === undefined) return false;
    const normalized = rawHost.trim().toLowerCase();
    const allowed = new Set([
      `127.0.0.1:${boundPort}`,
      `localhost:${boundPort}`,
      `[::1]:${boundPort}`,
      `${host.toLowerCase()}:${boundPort}`,
    ]);
    return allowed.has(normalized);
  };

  const server = createServer((req, res) => {
    void (async () => {
      try {
        // 防 DNS Rebinding：严格校验 Host 头必须指向本机回环地址及当前监听端口
        const reqHost = req.headers.host?.trim().toLowerCase();
        if (!isAllowedHost(reqHost)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Forbidden host" }));
          return;
        }

        const method = req.method ?? "GET";
        if (method === "POST") {
          // 防跨站 CSRF：校验 Origin（若存在必须同源）并强制 Content-Type: application/json
          const origin = req.headers.origin?.trim().toLowerCase();
          if (origin !== undefined && origin !== `http://${reqHost}`) {
            res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Forbidden origin" }));
            return;
          }
          const mediaType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
          if (mediaType !== "application/json") {
            res.writeHead(415, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Content-Type 必须为 application/json" }));
            return;
          }
        }

        const rawUrl = req.url ?? "/";
        const url = new URL(rawUrl, `http://${host}`);

        if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(html);
          return;
        }

        if (url.pathname.startsWith("/api/")) {
          const handled = await handleApiRequest(apiCtx, req, res, url);
          if (handled) return;
        }

        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not Found" }));
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      boundPort = (server.address() as AddressInfo).port;
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const port = boundPort;
  const url = `http://${host}:${port}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    watcher.close();
    server.closeIdleConnections();
    server.closeAllConnections();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => {
        if (err !== undefined && err !== null) rejectClose(err);
        else resolveClose();
      });
    });
  };

  return { server, host, port, url, watcher, close };
}
