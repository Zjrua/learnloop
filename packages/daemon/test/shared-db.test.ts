/** 单写者端到端集成测试：真实 daemon（SQLite + 本地写代理）运行期间，
 *  CLI 经 openWritableWorkspace 并发写入证据、学习对话、节奏设置——零 id 撞号、零覆盖、立刻对 daemon 可见。 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph, parseAtom } from "@learnloop/core";
import { openWritableWorkspace, readActiveDaemonLock } from "@learnloop/durable";
import { startDaemon, type Channel, type Daemon } from "../src/index.ts";

const dirs: string[] = [];
const daemons: Daemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0).reverse()) await d.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDb = (): { dir: string; db: string } => {
  const dir = mkdtempSync(join(tmpdir(), "learnloop-single-writer-"));
  dirs.push(dir);
  return { dir, db: join(dir, "loop.sqlite") };
};

const atomA = parseAtom({
  id: "ka/sw-a",
  title: "单写者 A",
  kind: "concept",
  tags: ["ml"],
  estimateMin: 5,
  check: { type: "quiz", prompt: "解释单写者", answer: "同一时刻仅由 daemon 写库" },
});
const atomB = parseAtom({
  id: "ka/sw-b",
  title: "单写者 B",
  kind: "concept",
  tags: ["ml"],
  estimateMin: 5,
  check: { type: "feynman", prompt: "解释事务" },
});
const graph = buildGraph([atomA, atomB]);

function makeChannel(): { channel: Channel; texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    channel: {
      name: "test",
      send: async (_threadKey, msg) => {
        texts.push(msg.text);
      },
    },
  };
}

describe("daemon 单写者收口（CLI 写命令经本地代理转发）", () => {
  it("daemon 运行期间，CLI 写证据/新建对话/改节奏全部走代理：无 id 撞号、无缓存覆盖、且立刻可见", async () => {
    const { dir, db } = tempDb();
    const ch = makeChannel();
    const daemon = await startDaemon({
      db,
      atomsDir: dir,
      graph,
      channel: ch.channel,
      llm: { baseUrl: "http://stub.local/v1", apiKey: "k", model: "m" },
      defaultThreadKey: "cli:default",
      overrides: {
        judge: async () => ({ verdict: "pass", feedback: "很好" }),
        assessor: async () => ({ intent: "chat", reason: "stub" }),
        chat: async () => "ok",
        ingest: async () => "ok",
        tutorOpening: async () => "ok",
        tutorFollowUp: async () => "ok",
      },
    });
    daemons.push(daemon);
    await daemon.idle();

    // 锁文件已包含本机写代理端口与 token
    const lock = await readActiveDaemonLock(db);
    expect(lock).toMatchObject({ pid: process.pid, port: expect.any(Number), token: expect.any(String) });

    // CLI 经 openWritableWorkspace 转发写入（模拟 study + check + rhythm）
    const cli = await openWritableWorkspace(db);
    const conv1 = await cli.newConversation();
    await cli.appendEntry(conv1, "turn", [{ role: "user", content: "什么是单写者" }]);
    await cli.recordEvidence("ka/sw-b", "feynman", true, "CLI 记的第一条", "2026-11-20");
    await cli.setRhythm({ dailyCap: 5 });
    await cli.close();

    // daemon 侧立刻看到 CLI 写入的证据与节奏，且自身继续创建 MicroCheck 任务不撞 id
    expect((await daemon.workspace.mastery())["ka/sw-b"]?.evidence).toHaveLength(1);
    expect((await daemon.workspace.rhythm()).dailyCap).toBe(5);

    // CLI 刚记了 11-20 的通过证据（已到期），daemon 立刻感知并在「来一题」时优先抽考 ka/sw-b；
    // 回答通过后证据接在 CLI 那条后面，跨天推进为 done（零 id 撞号、零缓存覆盖）
    await daemon.inbound({ id: "m1", threadKey: "cli:default", text: "来一题", home: true });
    await daemon.inbound({ id: "m2", threadKey: "cli:default", text: "我的回答", home: true });
    const rec = (await daemon.workspace.mastery())["ka/sw-b"];
    expect(rec?.state).toBe("done");
    expect(rec?.evidence.map((e) => e.note)).toEqual(["CLI 记的第一条", "很好"]);

    // 第二个 daemon 启动（哪怕带 initialMode）被单实例锁挡下，且不会绕过锁改写活库 mode
    await expect(
      startDaemon({
        db,
        atomsDir: dir,
        graph,
        channel: ch.channel,
        llm: { baseUrl: "http://stub.local/v1", apiKey: "k", model: "m" },
        initialMode: "auto",
      }),
    ).rejects.toThrow(/另一个 daemon 正在用这个库/);
    expect((await daemon.workspace.rhythm()).mode).toBe("observe");

    // 关闭 daemon 后，锁释放，CLI 直开 SQLite 读到全部持久化的记录
    await daemon.close();
    daemons.pop();
    expect(await readActiveDaemonLock(db)).toBeUndefined();

    const after = await openWritableWorkspace(db);
    const m = await after.mastery();
    expect(m["ka/sw-b"]?.state).toBe("done");
    expect(m["ka/sw-b"]?.evidence.map((e) => e.note)).toEqual(["CLI 记的第一条", "很好"]);
    await after.close();
  });
});
