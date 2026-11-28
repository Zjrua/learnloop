/** 单写者收口：daemon 锁文件 + 仅限本机 127.0.0.1 的轻量写代理。
 *
 * 原理：pi-durable 的 SQLite 存储不支持跨进程并发写。
 *  - daemon 独占打开库，拿到 `<db>.daemon.lock`，并启动一个仅绑定 127.0.0.1 随机空闲端口的
 *    HTTP JSON-RPC 写代理，把 `{ pid, at, port, token }` 原子写入锁文件。
 *  - CLI 写命令与脚本统一通过 `openWritableWorkspace(db)` 打开：
 *      · 检测到活着的 daemon 且写代理可达 → 返回 `RemoteWorkspace`，把读写全部转发给 daemon
 *        在同一个 Session 内提交（零缓存陈旧、零 id 撞号、零跨进程 SQLite 写锁竞争，彻底解除对
 *        pi-durable 内部私有字段的反射依赖）。
 *      · 没有活着的 daemon → 直接以 `openNodeSqliteStorage(db)` 打开本地 `Workspace`。
 *      · daemon 活着但写代理不可达 / 未开启 → 明确报错拒绝，绝不退回双写污染库。 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, type ConversationId, type EntryId } from "@earendil-works/pi-durable";
import type { CheckType, UnavailableReason } from "@learnloop/core";
import {
  Workspace,
  type InterestSignalInput,
  type InterestValue,
  type MasteryValue,
  type RemoveEvidenceResult,
  type RhythmPatch,
  type RhythmValue,
  type TutorSessionState,
  type UnjudgedValue,
  type WorkspaceClient,
} from "./workspace.ts";

export type DaemonLockInfo = {
  readonly pid: number;
  readonly at: string;
  readonly port?: number;
  readonly token?: string;
};

export type DaemonLock = {
  /** daemon 启动写代理后把端口与一次性 token 原子补进锁文件 */
  update(bridge: { readonly port: number; readonly token: string }): Promise<void>;
  release(): Promise<void>;
};

export type WriteBridge = {
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 2_000;
const STARTUP_WAIT_ATTEMPTS = 10;
const STARTUP_WAIT_STEP_MS = 50;

export const daemonLockPath = (db: string): string => `${db}.daemon.lock`;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // 存在但没权限发信号：也算活着；只有「没有这个进程」才算死了
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readRawLock(path: string): Promise<Partial<DaemonLockInfo> | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null) return undefined;
    return {
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.at === "string" ? { at: raw.at } : {}),
      ...(typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 ? { port: raw.port } : {}),
      ...(typeof raw.token === "string" && raw.token !== "" ? { token: raw.token } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 读取当前仍存活的 daemon 锁信息；无锁、坏锁或进程已退出则返回 undefined。 */
export async function readActiveDaemonLock(db: string): Promise<DaemonLockInfo | undefined> {
  const raw = await readRawLock(daemonLockPath(db));
  if (raw === undefined || raw.pid === undefined || !isProcessAlive(raw.pid)) return undefined;
  return {
    pid: raw.pid,
    at: raw.at ?? "",
    ...(raw.port === undefined ? {} : { port: raw.port }),
    ...(raw.token === undefined ? {} : { token: raw.token }),
  };
}

async function writeLockAtomic(path: string, info: DaemonLockInfo): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(info), "utf8");
  await rename(tmp, path);
}

/** 认领一个库：同一时刻只能有一个 daemon 开着它。持有者已退出或锁文件损坏时直接接管。 */
export async function acquireDaemonLock(db: string): Promise<DaemonLock> {
  const path = daemonLockPath(db);
  await mkdir(dirname(path), { recursive: true });
  const active = await readActiveDaemonLock(db);
  if (active !== undefined) {
    throw new Error(
      `另一个 daemon 正在用这个库（PID ${active.pid}，${active.at !== "" ? active.at : "未知时刻"} 启动）。` +
        `一个库同一时刻只能有一个 daemon。如果它其实已经不在了，删掉 ${path} 再试。`,
    );
  }
  const startedAt = new Date().toISOString();
  await writeLockAtomic(path, { pid: process.pid, at: startedAt });
  let released = false;
  return {
    update: async (bridge) => {
      if (released) return;
      await writeLockAtomic(path, { pid: process.pid, at: startedAt, port: bridge.port, token: bridge.token });
    },
    release: async () => {
      if (released) return;
      released = true;
      // 只删自己的：避免误删新接管者的锁
      if ((await readRawLock(path))?.pid !== process.pid) return;
      try {
        await unlink(path);
      } catch {
        // 锁文件已经不在了
      }
    },
  };
}

type RpcMethod =
  | "mastery"
  | "unjudged"
  | "rhythm"
  | "setRhythm"
  | "interest"
  | "recordInterestSignal"
  | "resolveInterest"
  | "setTutorSession"
  | "recordEvidence"
  | "recordUnjudged"
  | "removeEvidence"
  | "setState"
  | "newConversation"
  | "appendEntry";

type RpcRequest = { method: RpcMethod; args: unknown[] };

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length);
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error("请求体过大"), { statusCode: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function dispatchRpc(workspace: WorkspaceClient, req: RpcRequest): Promise<unknown> {
  const a = req.args;
  switch (req.method) {
    case "mastery":
      return workspace.mastery();
    case "unjudged":
      return workspace.unjudged();
    case "rhythm":
      return workspace.rhythm();
    case "setRhythm":
      return workspace.setRhythm(a[0] as RhythmPatch);
    case "interest":
      return workspace.interest();
    case "recordInterestSignal":
      return workspace.recordInterestSignal(a[0] as InterestSignalInput);
    case "resolveInterest":
      return workspace.resolveInterest(a[0] as string);
    case "setTutorSession":
      return workspace.setTutorSession(
        a[0] as string,
        a[1] === null || a[1] === undefined ? undefined : (a[1] as TutorSessionState),
      );
    case "recordEvidence":
      return workspace.recordEvidence(
        a[0] as string,
        a[1] as CheckType,
        a[2] as boolean,
        a[3] as string | undefined,
        a[4] as string | undefined,
      );
    case "recordUnjudged":
      return workspace.recordUnjudged(
        a[0] as string,
        a[1] as string,
        a[2] as UnavailableReason,
        a[3] as string,
        a[4] as string | undefined,
      );
    case "removeEvidence":
      return workspace.removeEvidence(a[0] as string, a[1] as string, a[2] as "learning" | "done" | undefined);
    case "setState":
      return workspace.setState(a[0] as string, a[1] as "learning" | "done");
    case "newConversation":
      return workspace.newConversation();
    case "appendEntry":
      return workspace.appendEntry(
        a[0] as ConversationId,
        a[1] as string,
        a[2] as ReadonlyArray<{ role: string; content: string }>,
      );
    default:
      throw Object.assign(new Error(`不支持的 RPC 方法: ${String(req.method)}`), { statusCode: 400 });
  }
}

/** 启动仅监听 127.0.0.1 的本地写代理：把外部 CLI / 脚本的写入串行转发进 daemon 唯一会话。 */
export async function startWriteBridge(workspace: WorkspaceClient): Promise<WriteBridge> {
  const token = randomBytes(32).toString("hex");
  let queue: Promise<void> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (!tokenMatches(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method !== "POST" || req.url !== "/rpc") {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      let parsed: RpcRequest;
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw) as Partial<RpcRequest>;
        if (typeof body.method !== "string" || !Array.isArray(body.args)) {
          sendJson(res, 400, { ok: false, error: "invalid_rpc_payload" });
          return;
        }
        parsed = { method: body.method as RpcMethod, args: body.args };
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode ?? 400;
        sendJson(res, status, { ok: false, error: (e as Error).message });
        return;
      }
      try {
        const result = await serialize(() => dispatchRpc(workspace, parsed));
        sendJson(res, 200, { ok: true, result: result ?? null });
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode ?? 500;
        sendJson(res, status, { ok: false, error: (e as Error).message });
      }
    })();
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("写代理未能绑定本机端口"));
        return;
      }
      resolve(addr.port);
    });
  });
  server.unref();

  let closed = false;
  return {
    port,
    token,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/** 经本机 127.0.0.1 写代理访问 daemon 的 WorkspaceClient。 */
export function createRemoteWorkspace(
  port: number,
  token: string,
  options?: { readonly timeoutMs?: number },
): WorkspaceClient {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const endpoint = `http://127.0.0.1:${port}/rpc`;

  async function call<T>(method: RpcMethod, ...args: unknown[]): Promise<T> {
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ method, args }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`连不上本机 daemon 写代理（127.0.0.1:${port}）：${(e as Error).message}`);
    }
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
    if (!res.ok || data.ok !== true) {
      throw new Error(`daemon 写代理拒绝（${res.status}）：${data.error ?? "未知错误"}`);
    }
    return data.result as T;
  }

  return {
    mastery: () => call<MasteryValue>("mastery"),
    unjudged: () => call<UnjudgedValue>("unjudged"),
    rhythm: () => call<RhythmValue>("rhythm"),
    setRhythm: async (patch) => {
      await call<null>("setRhythm", patch);
    },
    interest: () => call<InterestValue>("interest"),
    recordInterestSignal: async (input) => {
      await call<null>("recordInterestSignal", input);
    },
    resolveInterest: async (atomId) => {
      await call<null>("resolveInterest", atomId);
    },
    setTutorSession: async (threadKey, active) => {
      await call<null>("setTutorSession", threadKey, active ?? null);
    },
    recordEvidence: async (atomId, check, passed, note, at) => {
      await call<null>("recordEvidence", atomId, check, passed, note, at);
    },
    recordUnjudged: async (atomId, check, reason, detail, at) => {
      await call<null>("recordUnjudged", atomId, check, reason, detail, at);
    },
    removeEvidence: async (atomId, at, forcedState) => {
      const r = await call<RemoveEvidenceResult | null>("removeEvidence", atomId, at, forcedState);
      return r === null ? undefined : r;
    },
    setState: async (atomId, state) => {
      await call<null>("setState", atomId, state);
    },
    newConversation: () => call<ConversationId>("newConversation"),
    appendEntry: (conversationId, kind, model) => call<EntryId>("appendEntry", conversationId, kind, model),
    close: async () => {},
  };
}

async function bridgeHealthy(port: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 统一的可写工作区入口：
 *  - 若该库有活跃 daemon → 强制经本地写代理转发（若代理不可达且进程仍活着则报错，拒绝双写）；
 *  - 若无活跃 daemon → 直接打开本地 SQLite Workspace。 */
export async function openWritableWorkspace(db: string): Promise<WorkspaceClient> {
  let active = await readActiveDaemonLock(db);
  // daemon 刚拿到锁、正在起写代理的几十毫秒里稍等一下再读
  if (active !== undefined && (active.port === undefined || active.token === undefined)) {
    for (let i = 0; i < STARTUP_WAIT_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, STARTUP_WAIT_STEP_MS));
      active = await readActiveDaemonLock(db);
      if (active === undefined || (active.port !== undefined && active.token !== undefined)) break;
    }
  }

  if (active !== undefined) {
    if (active.port !== undefined && active.token !== undefined) {
      if (await bridgeHealthy(active.port, active.token)) {
        return createRemoteWorkspace(active.port, active.token);
      }
      if (isProcessAlive(active.pid)) {
        throw new Error(
          `daemon 正在运行（PID ${active.pid}），但本地写入口（127.0.0.1:${active.port}）暂不可达；为避免双写损坏库，本次写入已中止。`,
        );
      }
    } else if (isProcessAlive(active.pid)) {
      throw new Error(
        `daemon 正在运行（PID ${active.pid}）但未开启本地写入口；为避免双写损坏库，本次写入已中止。请重启 daemon 或等其退出后重试。`,
      );
    }
  }

  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  await mkdir(dirname(db), { recursive: true });
  return Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
}
