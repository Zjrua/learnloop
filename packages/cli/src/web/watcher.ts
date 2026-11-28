/** 本地代码保存即验（Auto-Verify Watcher）与 SSE 事件推送中心。
 *
 * 监听 code-problem 原子 verify 目标文件所在目录（兼容直接覆写与编辑器原子重命名保存），
 * 经防抖后执行干跑验证（绝不自动写库），并通过 Server-Sent Events 广播结果给前端。
 */

import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, resolve } from "node:path";
import type { Atom, UnavailableReason, Verdict } from "@learnloop/core";
import { DEFAULT_CODE_TIMEOUT_MS, runCheck, verdictTitle } from "@learnloop/agent";
import { id } from "../shared.ts";

export type VerifyTargetInfo = {
  readonly command: string;
  readonly path: string;
  readonly exists: boolean;
};

export type ActiveWatchInfo = {
  readonly slug: string;
  readonly atomId: string;
  readonly path: string;
};

export type WatcherVerifyEvent = {
  readonly type: "verify";
  readonly slug: string;
  readonly atomId: string;
  readonly verdict: Verdict;
  readonly reason?: UnavailableReason;
  readonly summary: string;
  readonly output: string;
  readonly at: string;
};

export type WatcherStatusEvent = {
  readonly type: "status";
  readonly watching: ActiveWatchInfo | null;
  readonly at: string;
};

export type WatcherEvent = WatcherVerifyEvent | WatcherStatusEvent;

export type CodeWatcherOptions = {
  /** verify 命令工作目录（通常为 atomsDir 的父目录） */
  readonly verifyCwd: string;
  /** 防抖毫秒数，默认 250ms */
  readonly debounceMs?: number;
  /** verify 超时毫秒数，默认 30s */
  readonly timeoutMs?: number;
  /** 心跳间隔毫秒数，默认 25s */
  readonly keepaliveMs?: number;
};

const VALUE_FLAGS = new Set(["-e", "-c", "-m", "--eval", "--config", "-p"]);
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** 将 shell 命令按引号拆分出参数列表（轻量解析，无 shell 注入风险）。 */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/** 从 code-problem 的 verify 命令中解析待验证目标脚本路径。 */
export function resolveVerifyTarget(verify: string, verifyCwd: string): VerifyTargetInfo | undefined {
  const tokens = tokenizeCommand(verify);
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx += 1;
  // 跳过可执行程序本身（python / node / pytest 等）
  idx += 1;

  const candidates: string[] = [];
  for (; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    if (tok === "&&" || tok === "||" || tok === ";") break;
    if (VALUE_FLAGS.has(tok)) {
      idx += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    candidates.push(tok);
  }

  for (const tok of candidates) {
    const resolved = resolve(verifyCwd, tok);
    if (existsSync(resolved)) {
      return { command: verify, path: resolved, exists: true };
    }
  }
  for (const tok of candidates) {
    if (tok.includes("/") || tok.includes("\\") || FILE_EXT_RE.test(tok)) {
      const resolved = resolve(verifyCwd, tok);
      return { command: verify, path: resolved, exists: existsSync(resolved) };
    }
  }
  return undefined;
}

function sameFileName(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class CodeWatcher {
  readonly #verifyCwd: string;
  readonly #debounceMs: number;
  readonly #timeoutMs: number;
  readonly #clients = new Set<ServerResponse>();
  readonly #keepaliveTimer: ReturnType<typeof setInterval>;

  #watcher: FSWatcher | undefined;
  #active: { readonly atom: Atom; readonly info: ActiveWatchInfo; lastMtimeMs: number } | undefined;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #pendingRerun = false;
  #closed = false;

  constructor(options: CodeWatcherOptions) {
    this.#verifyCwd = options.verifyCwd;
    this.#debounceMs = options.debounceMs ?? 250;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CODE_TIMEOUT_MS;
    const keepaliveMs = options.keepaliveMs ?? 25_000;
    this.#keepaliveTimer = setInterval(() => {
      for (const res of this.#clients) {
        if (!res.writableEnded) res.write(": keepalive\n\n");
      }
    }, keepaliveMs);
    this.#keepaliveTimer.unref();
  }

  status(): ActiveWatchInfo | null {
    return this.#active?.info ?? null;
  }

  /** 注册一个 SSE 客户端连接，立即下发当前监听状态。 */
  subscribe(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    this.#clients.add(res);
    const cleanup = (): void => {
      this.#clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    this.#sendTo(res, {
      type: "status",
      watching: this.status(),
      at: new Date().toISOString(),
    });
  }

  /** 开始监听某个 code-problem 原子的验证目标文件；重复调用会替换旧监听。 */
  watch(atom: Atom): ActiveWatchInfo {
    if (this.#closed) throw new Error("watcher 已关闭");
    if (atom.check.type !== "code-problem" || atom.check.verify === undefined) {
      throw new Error(`原子 ${atom.id} 不是可监听的 code-problem`);
    }
    const target = resolveVerifyTarget(atom.check.verify, this.#verifyCwd);
    if (target === undefined) {
      throw new Error(`无法从 verify 命令解析监听目标文件: ${atom.check.verify}`);
    }
    if (!target.exists) {
      throw new Error(`待监听的目标文件不存在: ${target.path}`);
    }

    this.#stopInternal(false);

    const info: ActiveWatchInfo = {
      slug: id(atom),
      atomId: atom.id,
      path: target.path,
    };
    const watchDir = dirname(target.path);
    const watchFile = basename(target.path);
    let initialMtime = 0;
    try {
      initialMtime = statSync(target.path).mtimeMs;
    } catch {
      initialMtime = 0;
    }
    this.#active = { atom, info, lastMtimeMs: initialMtime };

    const fsWatcher = watch(watchDir, (_eventType, filename) => {
      if (this.#closed || this.#active?.info.path !== target.path) return;
      if (typeof filename === "string") {
        if (!sameFileName(basename(filename), watchFile)) return;
      } else {
        // 个别平台 filename 为 null 时用 mtime 兜底过滤无关文件改动
        try {
          const mtime = statSync(target.path).mtimeMs;
          if (mtime === this.#active.lastMtimeMs) return;
          this.#active.lastMtimeMs = mtime;
        } catch {
          return;
        }
      }
      this.#scheduleVerify();
    });
    fsWatcher.on("error", () => {
      // 文件系统瞬态错误不导致主服务崩溃
    });
    this.#watcher = fsWatcher;

    this.#broadcast({
      type: "status",
      watching: info,
      at: new Date().toISOString(),
    });
    return info;
  }

  /** 停止当前文件监听并广播状态变更。 */
  stop(): void {
    this.#stopInternal(true);
  }

  /** 关闭监听并优雅结束所有 SSE 连接。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#keepaliveTimer);
    this.#stopInternal(false);
    for (const res of this.#clients) {
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // 连接可能已提前断开
        }
      }
    }
    this.#clients.clear();
  }

  #stopInternal(broadcast: boolean): void {
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#pendingRerun = false;
    if (this.#watcher !== undefined) {
      try {
        this.#watcher.close();
      } catch {
        // 忽略重复关闭
      }
      this.#watcher = undefined;
    }
    const hadActive = this.#active !== undefined;
    this.#active = undefined;
    if (broadcast && hadActive) {
      this.#broadcast({
        type: "status",
        watching: null,
        at: new Date().toISOString(),
      });
    }
  }

  #scheduleVerify(): void {
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      void this.#runOnce();
    }, this.#debounceMs);
    this.#debounceTimer.unref();
  }

  async #runOnce(): Promise<void> {
    if (this.#closed || this.#active === undefined) return;
    if (this.#running) {
      this.#pendingRerun = true;
      return;
    }
    const current = this.#active;
    this.#running = true;
    try {
      const outcome = await runCheck(current.atom, {
        cwd: this.#verifyCwd,
        timeoutMs: this.#timeoutMs,
      });
      if (this.#closed || this.#active?.info.atomId !== current.info.atomId) return;
      const event: WatcherVerifyEvent = {
        type: "verify",
        slug: current.info.slug,
        atomId: current.info.atomId,
        verdict: outcome.verdict,
        ...(outcome.verdict === "unavailable" ? { reason: outcome.reason } : {}),
        summary: verdictTitle(outcome.verdict),
        output: outcome.detail,
        at: new Date().toISOString(),
      };
      this.#broadcast(event);
    } finally {
      this.#running = false;
      if (!this.#closed && this.#pendingRerun && this.#active !== undefined) {
        this.#pendingRerun = false;
        void this.#runOnce();
      }
    }
  }

  #broadcast(event: WatcherEvent): void {
    for (const res of this.#clients) {
      this.#sendTo(res, event);
    }
  }

  #sendTo(res: ServerResponse, event: WatcherEvent): void {
    if (res.writableEnded) {
      this.#clients.delete(res);
      return;
    }
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      this.#clients.delete(res);
    }
  }
}
