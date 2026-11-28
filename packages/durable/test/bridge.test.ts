import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import {
  Workspace,
  acquireDaemonLock,
  createRemoteWorkspace,
  daemonLockPath,
  openWritableWorkspace,
  readActiveDaemonLock,
  startWriteBridge,
} from "../src/index.ts";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-bridge-"));
  dirs.push(dir);
  return join(dir, "loop.sqlite");
};

describe("单实例锁文件（acquireDaemonLock）", () => {
  it("同一个库认领两次：第二次被挡下，并说清楚是谁占着；放掉之后就能再认领", async () => {
    const db = tempDb();
    const first = await acquireDaemonLock(db);
    await expect(acquireDaemonLock(db)).rejects.toThrow(new RegExp(`另一个 daemon 正在用这个库（PID ${process.pid}`));
    await first.release();

    const second = await acquireDaemonLock(db);
    await second.release();
    // 放两次不报错
    await second.release();
    const third = await acquireDaemonLock(db);
    await third.release();
  });

  it("持有者已经不在了，或锁文件坏了：直接接管", async () => {
    const db = tempDb();
    const gone = spawnSync(process.execPath, ["-e", ""], { cwd: fileURLToPath(new URL("../../", import.meta.url)) });
    writeFileSync(daemonLockPath(db), JSON.stringify({ pid: gone.pid, at: "2026-11-28T00:00:00.000Z" }), "utf8");
    const taken = await acquireDaemonLock(db);
    await taken.release();

    writeFileSync(daemonLockPath(db), "not json", "utf8");
    const repaired = await acquireDaemonLock(db);
    await repaired.release();
  });

  it("lock.update 把写代理端口与 token 原子补进锁文件", async () => {
    const db = tempDb();
    const lock = await acquireDaemonLock(db);
    cleanups.push(() => lock.release());
    expect((await readActiveDaemonLock(db))?.port).toBeUndefined();

    await lock.update({ port: 41234, token: "secret-token" });
    expect(await readActiveDaemonLock(db)).toMatchObject({ pid: process.pid, port: 41234, token: "secret-token" });
  });
});

describe("本地单写者代理（startWriteBridge + openWritableWorkspace）", () => {
  it("鉴权校验：无 token 或错误 token 一律返回 401", async () => {
    const ws = await Workspace.open(createSession(new MemoryStorage()), ctx);
    cleanups.push(() => ws.close());
    const bridge = await startWriteBridge(ws);
    cleanups.push(() => bridge.close());

    const noAuth = await fetch(`http://127.0.0.1:${bridge.port}/health`);
    expect(noAuth.status).toBe(401);

    const badAuth = await fetch(`http://127.0.0.1:${bridge.port}/rpc`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
      body: JSON.stringify({ method: "mastery", args: [] }),
    });
    expect(badAuth.status).toBe(401);
  });

  it("远程客户端覆盖全部读写方法：证据、未判定、删除证据、节奏、对话与条目", async () => {
    const ws = await Workspace.open(createSession(new MemoryStorage()), ctx);
    cleanups.push(() => ws.close());
    const bridge = await startWriteBridge(ws);
    cleanups.push(() => bridge.close());
    const remote = createRemoteWorkspace(bridge.port, bridge.token);

    await remote.recordUnjudged("ka/a", "feynman", "model_error", "502", "2026-11-20");
    expect((await remote.unjudged())["ka/a"]).toHaveLength(1);

    await remote.recordEvidence("ka/a", "feynman", true, "第一次通过", "2026-11-20");
    await remote.recordEvidence("ka/a", "feynman", true, "次日通过", "2026-11-21");
    expect(await remote.unjudged()).toEqual({});
    expect((await remote.mastery())["ka/a"]?.state).toBe("done");

    const removed = await remote.removeEvidence("ka/a", "2026-11-21", "learning");
    expect(removed).toEqual({ before: 2, after: 1, state: "learning" });
    expect((await ws.mastery())["ka/a"]?.lastPassedAt).toBe("2026-11-20");

    await remote.setState("ka/a", "done");
    expect((await ws.mastery())["ka/a"]?.state).toBe("done");

    await remote.setRhythm({ mode: "auto", dailyCap: 5 });
    expect(await remote.rhythm()).toMatchObject({ mode: "auto", dailyCap: 5 });

    await remote.setTutorSession("thread:rpc", {
      atomId: "ka/a",
      startedAt: 1_700_000_000_000,
      history: [{ role: "user", content: "讲一下重点" }],
      summary: "首轮摘要",
      summarizedCount: 1,
    });
    expect((await ws.tutorMemory())["thread:rpc"]?.active).toEqual({
      atomId: "ka/a",
      startedAt: 1_700_000_000_000,
      history: [{ role: "user", content: "讲一下重点" }],
      summary: "首轮摘要",
      summarizedCount: 1,
    });
    // 经 JSON-RPC 传 undefined（序列化为 null）也能正确清掉 active
    await remote.setTutorSession("thread:rpc", undefined);
    expect((await ws.tutorMemory())["thread:rpc"]?.active).toBeUndefined();
    expect((await ws.tutorMemory())["thread:rpc"]?.atomId).toBe("ka/a");

    await remote.recordInterestSignal({
      id: "rpc-sig",
      at: "2026-11-28T05:00:00.000Z",
      source: "tutor",
      summary: "边界条件总漏判",
      relatedAtomId: "ka/a",
      tags: ["algo"],
    });
    expect(await remote.interest()).toEqual({
      tagWeights: { algo: { weight: 1, updatedAt: "2026-11-28T05:00:00.000Z" } },
      weaknessSignals: [
        {
          id: "rpc-sig",
          at: "2026-11-28T05:00:00.000Z",
          source: "tutor",
          summary: "边界条件总漏判",
          relatedAtomId: "ka/a",
          tags: ["algo"],
          status: "open",
        },
      ],
    });
    await remote.resolveInterest("ka/a");
    expect((await remote.interest()).weaknessSignals[0]?.status).toBe("resolved");

    const convId = await remote.newConversation();
    const entryId = await remote.appendEntry(convId, "turn", [{ role: "user", content: "hi" }]);
    expect(convId).toBeGreaterThan(0);
    expect(entryId).toBeGreaterThan(0);
  });

  it("openWritableWorkspace：有活跃 daemon 写代理时经代理转发；无 daemon 时直开 SQLite；代理失联但进程活着时拒绝双写", async () => {
    const db = tempDb();
    // 1. 无 daemon：直开 SQLite 写入
    const direct = await openWritableWorkspace(db);
    await direct.recordEvidence("ka/direct", "quiz", true, "直写", "2026-11-20");
    await direct.close();

    // 2. 模拟 daemon 持锁并启动写代理（内存 ws 即可验证流量确实走代理而非直开 SQLite）
    const lock = await acquireDaemonLock(db);
    const backing = await Workspace.open(createSession(new MemoryStorage()), ctx);
    const bridge = await startWriteBridge(backing);
    await lock.update({ port: bridge.port, token: bridge.token });

    const viaBridge = await openWritableWorkspace(db);
    await viaBridge.recordEvidence("ka/remote", "quiz", true, "走代理", "2026-11-21");
    await viaBridge.close();
    expect((await backing.mastery())["ka/remote"]?.evidence).toHaveLength(1);

    // 3. 代理关了但锁的进程还活着 → 拒绝双写，绝不回退直开 SQLite
    await bridge.close();
    await backing.close();
    await expect(openWritableWorkspace(db)).rejects.toThrow(/避免双写损坏库/);
    await lock.release();

    // 4. 锁释放后，又能直开 SQLite 读到第 1 步写入的数据
    const reopened = await openWritableWorkspace(db);
    expect((await reopened.mastery())["ka/direct"]?.evidence).toHaveLength(1);
    await reopened.close();
  });
});
