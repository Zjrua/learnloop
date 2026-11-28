import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { buildGraph, parseAtom } from "@learnloop/core";
import { Workspace, openSnapshot } from "@learnloop/durable";
import { startWebServer } from "../src/web/server.ts";
import { resolveVerifyTarget } from "../src/web/watcher.ts";
import { cmdWeb, webCommand } from "../src/commands/web.ts";

const ctx = BACKGROUND_CONTEXT;
const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

const rootDir = mkdtempSync(join(tmpdir(), "learnloop-web-test-"));
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

function makeFixture() {
  const atomsDir = join(rootDir, "atoms");
  const contentDir = join(rootDir, "content");
  const scriptsDir = join(rootDir, "scripts");
  mkdirSync(atomsDir, { recursive: true });
  mkdirSync(contentDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });

  const passScript = join(scriptsDir, "pass-check.mjs");
  const failScript = join(scriptsDir, "fail-check.mjs");
  const watchScript = join(scriptsDir, "watch-check.mjs");
  writeFileSync(passScript, 'console.log("ALL_TESTS_OK");\n', "utf8");
  writeFileSync(failScript, 'console.error("ASSERT_FAILED"); process.exit(1);\n', "utf8");
  writeFileSync(watchScript, 'console.log("WATCH_INITIAL_PASS");\n', "utf8");

  writeFileSync(
    join(contentDir, "ml-base.md"),
    "# 线性代数基础\n\n## 核心结论\n- 特征分解与奇异值分解。\n",
    "utf8",
  );
  writeFileSync(
    join(contentDir, "ml-attn.md"),
    "# 缩放点积注意力\n\nSECRET_CONTENT_SPOILER_ATTN\n",
    "utf8",
  );

  const atoms = [
    parseAtom({
      id: "ka/ml-base",
      title: "线性代数基础",
      kind: "concept",
      tags: ["ml", "math"],
      estimateMin: 20,
      check: {
        type: "quiz",
        prompt: "什么是正交矩阵？",
        answer: "SECRET_DONE_ANSWER_BASE",
      },
    }),
    parseAtom({
      id: "ka/ml-attn",
      title: "缩放点积注意力",
      kind: "concept",
      deps: ["ka/ml-base"],
      tags: ["ml", "transformer"],
      estimateMin: 25,
      check: {
        type: "quiz",
        prompt: "为什么要除以 sqrt(d_k)？",
        answer: "SECRET_SPOILER_MUST_NOT_LEAK",
      },
    }),
    parseAtom({
      id: "ka/agent-loop",
      title: "工具调用循环",
      kind: "project-skill",
      deps: ["ka/ml-attn"],
      tags: ["agent"],
      estimateMin: 30,
      check: {
        type: "feynman",
        prompt: "口述 ReAct 循环的终止条件",
      },
    }),
    parseAtom({
      id: "ka/lc-pass",
      title: "代码验证通过样例",
      kind: "algorithm",
      tags: ["lc"],
      estimateMin: 15,
      check: {
        type: "code-problem",
        prompt: "实现样例函数",
        verify: "node scripts/pass-check.mjs",
      },
    }),
    parseAtom({
      id: "ka/lc-fail",
      title: "代码验证失败样例",
      kind: "algorithm",
      tags: ["lc"],
      estimateMin: 15,
      check: {
        type: "code-problem",
        prompt: "修复断言失败",
        verify: "node scripts/fail-check.mjs",
      },
    }),
    parseAtom({
      id: "ka/lc-watch",
      title: "保存即验监听样例",
      kind: "algorithm",
      tags: ["lc"],
      estimateMin: 15,
      check: {
        type: "code-problem",
        prompt: "保存文件自动触发验证",
        verify: "node scripts/watch-check.mjs",
      },
    }),
  ];

  return {
    atomsDir,
    contentDir,
    watchScript,
    graph: buildGraph(atoms),
  };
}

describe("Web Workbench (learnloop web)", () => {
  it("HTML、overview、graph、atom 详情（含防剧透）、timeline 与只读快照隔离", async () => {
    const fixture = makeFixture();
    const db = join(rootDir, "readonly-workbench.sqlite");

    const ws = await Workspace.open(createSession(await openNodeSqliteStorage(db)), ctx);
    const e1 = await ws.appendEntry(ws.rootConversationId, "user", [{ role: "user", content: "day1" }]);
    await ws.recordEvidence("ka/ml-base", "quiz", true, "day1 pass", "2026-11-10");
    const e2 = await ws.appendEntry(ws.rootConversationId, "assistant", [{ role: "assistant", content: "day2" }]);
    await ws.recordEvidence("ka/ml-base", "quiz", true, "day2 pass -> done", "2026-11-12");
    await ws.recordEvidence("ka/ml-attn", "quiz", false, "漏了方差推导", "2026-11-15");
    await ws.recordUnjudged("ka/ml-attn", "quiz", "model_error", "gateway timeout", "2026-11-16");
    await ws.recordInterestSignal({
      id: "sig-attn",
      at: "2026-11-16T08:00:00.000Z",
      source: "chat",
      summary: "点积注意力方差缩放直觉不清",
      relatedAtomId: "ka/ml-attn",
      tags: ["ml", "transformer"],
    });
    await ws.close();

    const dbHashBefore = sha256(db);
    const server = await startWebServer({
      graph: fixture.graph,
      db,
      atomsDir: fixture.atomsDir,
      contentDir: fixture.contentDir,
      port: 0,
      now: () => new Date("2026-11-20T12:00:00+08:00"),
    });

    try {
      // 1. GET / serves Morandi SPA HTML
      const htmlRes = await fetch(server.url);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      const html = await htmlRes.text();
      expect(html).toContain("#F5F5F3");
      expect(html).toContain("#6B8E78");
      expect(html).toContain("#5B7C99");
      expect(html).toContain("#C89D7C");
      expect(html).toContain("LearnLoop 工作台");
      // 校验内联浏览器脚本语法合法（防止模板字符串转义失误）
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      expect(() => new Function(scriptMatch![1]!)).not.toThrow();
      expect(typeof webCommand).toBe("function");
      expect(cmdWeb).toBe(webCommand);

      // 2. GET /api/overview
      const ovRes = await fetch(`${server.url}/api/overview`);
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as {
        counts: { done: number; learning: number; ready: number; locked: number; unjudged: number; due: number };
        lines: Array<{ line: string; done: number; total: number }>;
        dueReviews: Array<{ slug: string; overdueDays: number }>;
        rhythm: { mode: string; metrics: { reviewDue: number } };
        interest: {
          openWeaknessSignals: Array<{ id: string; relatedSlug?: string }>;
          topTagWeights: Array<{ tag: string; weight: number }>;
        };
      };
      expect(ov.counts.done).toBe(1); // ml-base
      expect(ov.counts.learning).toBe(1); // ml-attn
      expect(ov.counts.locked).toBe(1); // agent-loop (dep ml-attn not done)
      expect(ov.counts.ready).toBe(3); // lc-pass, lc-fail, lc-watch
      expect(ov.counts.unjudged).toBe(1);
      expect(ov.dueReviews.some((d) => d.slug === "ml-base" && d.overdueDays > 0)).toBe(true);
      expect(ov.lines.find((l) => l.line === "ml")).toMatchObject({ done: 1, total: 2 });
      expect(ov.rhythm.mode).toBe("observe");
      expect(ov.rhythm.metrics.reviewDue).toBe(1);
      expect(ov.interest.openWeaknessSignals).toHaveLength(1);
      expect(ov.interest.openWeaknessSignals[0]?.relatedSlug).toBe("ml-attn");
      expect(ov.interest.topTagWeights.map((t) => t.tag)).toContain("ml");

      // 3. GET /api/graph
      const grRes = await fetch(`${server.url}/api/graph`);
      expect(grRes.status).toBe(200);
      const gr = (await grRes.json()) as {
        nodes: Array<{ id: string; slug: string; depth: number; state: string; due: boolean; unlocks: string[] }>;
        edges: Array<{ from: string; to: string }>;
      };
      expect(gr.nodes).toHaveLength(6);
      expect(gr.edges).toEqual([
        { from: "ka/ml-base", to: "ka/ml-attn" },
        { from: "ka/ml-attn", to: "ka/agent-loop" },
      ]);
      const baseNode = gr.nodes.find((n) => n.slug === "ml-base");
      const loopNode = gr.nodes.find((n) => n.slug === "agent-loop");
      expect(baseNode).toMatchObject({ depth: 0, state: "done", due: true, unlocks: ["ka/ml-attn"] });
      expect(loopNode).toMatchObject({ depth: 2, state: "locked" });

      // 4. GET /api/atoms/:slug — spoiler protection & content markdown preview
      const attnRes = await fetch(`${server.url}/api/atoms/ml-attn`);
      expect(attnRes.status).toBe(200);
      const attn = (await attnRes.json()) as {
        state: string;
        check: { prompt: string; answer?: string };
        content: { exists: boolean; markdown?: string };
        upstream: Array<{ slug: string }>;
        downstream: Array<{ slug: string }>;
        evidence: Array<{ passed: boolean }>;
        unjudged: Array<{ reason: string }>;
      };
      expect(attn.state).toBe("learning");
      expect(attn.check.answer).toBeUndefined(); // 非 done 绝不暴露参考答案
      expect(attn.content.exists).toBe(false); // 非 done 绝不暴露讲义正文
      expect(attn.content.markdown).toBeUndefined();
      expect(JSON.stringify(attn)).not.toContain("SECRET_SPOILER_MUST_NOT_LEAK");
      expect(JSON.stringify(attn)).not.toContain("SECRET_CONTENT_SPOILER_ATTN");
      expect(attn.upstream.map((u) => u.slug)).toEqual(["ml-base"]);
      expect(attn.downstream.map((d) => d.slug)).toEqual(["agent-loop"]);
      expect(attn.evidence).toHaveLength(1);
      expect(attn.unjudged).toHaveLength(1);

      // 非法百分号编码返回 400 而不是 500
      const malformedRes = await fetch(`${server.url}/api/atoms/%E0%A4%A`);
      expect(malformedRes.status).toBe(400);

      const baseRes = await fetch(`${server.url}/api/atoms/ml-base`);
      expect(baseRes.status).toBe(200);
      const baseDetail = (await baseRes.json()) as {
        state: string;
        check: { answer?: string };
        content: { exists: boolean; markdown?: string };
      };
      expect(baseDetail.state).toBe("done");
      expect(baseDetail.check.answer).toBe("SECRET_DONE_ANSWER_BASE");
      expect(baseDetail.content.exists).toBe(true);
      expect(baseDetail.content.markdown).toContain("特征分解与奇异值分解");

      // 5. GET /api/timeline (+ ?at=YYYY-MM-DD + ?entryId=...)
      const tlRes = await fetch(`${server.url}/api/timeline`);
      expect(tlRes.status).toBe(200);
      const tl = (await tlRes.json()) as {
        mode: string;
        dates: string[];
        rootEntryIds: number[];
        states: Record<string, string>;
      };
      expect(tl.mode).toBe("current");
      expect(tl.dates).toEqual(["2026-11-10", "2026-11-12", "2026-11-15"]);
      expect(tl.rootEntryIds).toEqual([e1, e2]);
      expect(tl.states["ka/ml-base"]).toBe("done");

      // 2026-11-10: ml-base 仅通过 1 次 → learning，因此下游 ml-attn 仍为 locked
      const tlDay1Res = await fetch(`${server.url}/api/timeline?at=2026-11-10`);
      expect(tlDay1Res.status).toBe(200);
      const tlDay1 = (await tlDay1Res.json()) as { mode: string; at: string; states: Record<string, string> };
      expect(tlDay1.mode).toBe("date");
      expect(tlDay1.at).toBe("2026-11-10");
      expect(tlDay1.states["ka/ml-base"]).toBe("learning");
      expect(tlDay1.states["ka/ml-attn"]).toBe("locked");

      // 2026-11-12: ml-base 跨天第 2 次通过 → done，下游 ml-attn 解锁为 ready（11-15 尚未发生）
      const tlDay2Res = await fetch(`${server.url}/api/timeline?at=2026-11-12`);
      expect(tlDay2Res.status).toBe(200);
      const tlDay2 = (await tlDay2Res.json()) as { states: Record<string, string> };
      expect(tlDay2.states["ka/ml-base"]).toBe("done");
      expect(tlDay2.states["ka/ml-attn"]).toBe("ready");

      // entryId 回放
      const tlEntryRes = await fetch(`${server.url}/api/timeline?entryId=${e2}`);
      expect(tlEntryRes.status).toBe(200);
      const tlEntry = (await tlEntryRes.json()) as { mode: string; states: Record<string, string> };
      expect(tlEntry.mode).toBe("entry");
      expect(tlEntry.states["ka/ml-base"]).toBe("learning");

      // 非法参数返回 400
      expect((await fetch(`${server.url}/api/timeline?at=not-a-date`)).status).toBe(400);
      expect((await fetch(`${server.url}/api/timeline?entryId=999999`)).status).toBe(400);

      // 只读隔离校验：全部 GET 走完后原 SQLite 文件字节零变更
      expect(sha256(db)).toBe(dbHashBefore);
    } finally {
      await server.close();
    }
  });

  it("数据库不存在时安全退回 EMPTY_READER 且不创建数据库文件", async () => {
    const fixture = makeFixture();
    const absentDb = join(rootDir, "never-created.sqlite");
    const server = await startWebServer({
      graph: fixture.graph,
      db: absentDb,
      atomsDir: fixture.atomsDir,
      contentDir: fixture.contentDir,
      port: 0,
    });
    try {
      const ov = (await (await fetch(`${server.url}/api/overview`)).json()) as {
        counts: { done: number; learning: number; ready: number; locked: number };
      };
      expect(ov.counts.done).toBe(0);
      expect(ov.counts.learning).toBe(0);
      expect(ov.counts.ready).toBe(4); // ml-base + 3 lc atoms
      expect(ov.counts.locked).toBe(2); // ml-attn + agent-loop
    } finally {
      await server.close();
    }
  });

  it("POST /api/verify/:slug 支持干跑（不写库）与显式 record=true 落库", async () => {
    const fixture = makeFixture();
    const db = join(rootDir, "verify-test.sqlite");
    const server = await startWebServer({
      graph: fixture.graph,
      db,
      atomsDir: fixture.atomsDir,
      contentDir: fixture.contentDir,
      port: 0,
    });

    try {
      // 非 code-problem 拒绝
      const badRes = await fetch(`${server.url}/api/verify/ml-base`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ record: false }),
      });
      expect(badRes.status).toBe(400);

      // 干跑通过：不落库
      const dryRes = await fetch(`${server.url}/api/verify/lc-pass`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ record: false }),
      });
      expect(dryRes.status).toBe(200);
      const dry = (await dryRes.json()) as { verdict: string; output: string; recorded: boolean };
      expect(dry.verdict).toBe("pass");
      expect(dry.output).toContain("ALL_TESTS_OK");
      expect(dry.recorded).toBe(false);

      // 失败脚本返回 fail
      const failRes = await fetch(`${server.url}/api/verify/lc-fail`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const failed = (await failRes.json()) as { verdict: string; output: string; recorded: boolean };
      expect(failed.verdict).toBe("fail");
      expect(failed.output).toContain("ASSERT_FAILED");
      expect(failed.recorded).toBe(false);

      // 显式 record=true 写入证据链
      const recRes = await fetch(`${server.url}/api/verify/lc-pass`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ record: true }),
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as { verdict: string; recorded: boolean };
      expect(rec.verdict).toBe("pass");
      expect(rec.recorded).toBe(true);

      const reader = await openSnapshot(db);
      try {
        const mastery = await reader.mastery();
        expect(mastery["ka/lc-pass"]?.state).toBe("learning");
        expect(mastery["ka/lc-pass"]?.evidence).toHaveLength(1);
        expect(mastery["ka/lc-pass"]?.evidence[0]?.passed).toBe(true);
      } finally {
        await reader.close();
      }
    } finally {
      await server.close();
    }
  });

  it("保存即验（watcher + SSE）：修改目标脚本后经 SSE 推送 verify 事件并可干净关闭", async () => {
    const fixture = makeFixture();
    const db = join(rootDir, "watcher-test.sqlite");
    const server = await startWebServer({
      graph: fixture.graph,
      db,
      atomsDir: fixture.atomsDir,
      contentDir: fixture.contentDir,
      port: 0,
      watchDebounceMs: 60,
    });

    const controller = new AbortController();
    const received: Array<{ type: string; slug?: string; verdict?: string; output?: string; watching?: unknown }> = [];

    try {
      // 1. 建立 SSE 连接
      const sseRes = await fetch(`${server.url}/api/watcher/events`, { signal: controller.signal });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const waitForEvent = async (
        predicate: (evt: (typeof received)[number]) => boolean,
        timeoutMs = 8000,
      ): Promise<(typeof received)[number]> => {
        const existing = received.find(predicate);
        if (existing !== undefined) return existing;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((resolve) =>
              setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, deadline - Date.now())),
            ),
          ]);
          if (chunk.done || chunk.value === undefined) break;
          buf += decoder.decode(chunk.value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame
              .split("\n")
              .find((l) => l.startsWith("data: "));
            if (dataLine === undefined) continue;
            const parsed = JSON.parse(dataLine.slice(6)) as (typeof received)[number];
            received.push(parsed);
            if (predicate(parsed)) return parsed;
          }
        }
        throw new Error(`等待 SSE 事件超时；已收到: ${JSON.stringify(received)}`);
      };

      // 初始 status 事件
      const initial = await waitForEvent((e) => e.type === "status");
      expect(initial.watching).toBeNull();

      // 2. 开启对 lc-watch 的保存监听
      const startWatchRes = await fetch(`${server.url}/api/watcher/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "lc-watch" }),
      });
      expect(startWatchRes.status).toBe(200);
      const watchStatus = await waitForEvent((e) => e.type === "status" && e.watching !== null);
      expect(watchStatus.watching).toMatchObject({ slug: "lc-watch", atomId: "ka/lc-watch" });

      // 3. 保存修改脚本，触发防抖自动验证
      writeFileSync(fixture.watchScript, 'console.log("SAVED_AND_VERIFIED_OK");\n', "utf8");
      const verifyEvt = await waitForEvent((e) => e.type === "verify" && e.slug === "lc-watch");
      expect(verifyEvt.verdict).toBe("pass");
      expect(verifyEvt.output).toContain("SAVED_AND_VERIFIED_OK");

      // 4. 停止监听
      const stopWatchRes = await fetch(`${server.url}/api/watcher/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: null }),
      });
      expect(stopWatchRes.status).toBe(200);
      expect(await stopWatchRes.json()).toEqual({ watching: null });
    } finally {
      controller.abort();
      await server.close();
    }
  });

  it("resolveVerifyTarget 能正确解析带路径或引号的 verify 命令", () => {
    makeFixture();
    const verifyCwd = rootDir;
    const ok = resolveVerifyTarget("node scripts/pass-check.mjs", verifyCwd);
    expect(ok).toBeDefined();
    expect(ok?.exists).toBe(true);
    expect(ok?.path).toBe(join(rootDir, "scripts", "pass-check.mjs"));

    const missing = resolveVerifyTarget("python ../Interview_prep/leetcode/code/0053.py", verifyCwd);
    expect(missing).toBeDefined();
    expect(missing?.exists).toBe(false);

    const inlineEval = resolveVerifyTarget('node -e "process.exit(0)"', verifyCwd);
    expect(inlineEval).toBeUndefined();
  });

  it("安全护栏：拒绝非 application/json POST、跨站 Origin POST 与恶意 Host DNS-rebinding 且不写库", async () => {
    const fixture = makeFixture();
    const db = join(rootDir, "csrf-guard-test.sqlite");
    const server = await startWebServer({
      graph: fixture.graph,
      db,
      atomsDir: fixture.atomsDir,
      contentDir: fixture.contentDir,
      port: 0,
    });

    try {
      // 1. 简单跨站 POST（Content-Type: text/plain）→ 415，不执行、不写库
      const plainPost = await fetch(`${server.url}/api/verify/lc-pass`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ record: true }),
      });
      expect(plainPost.status).toBe(415);

      // 2. 跨站 Origin POST → 403，不执行、不写库
      const evilOriginPost = await fetch(`${server.url}/api/verify/lc-pass`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://evil.example",
        },
        body: JSON.stringify({ record: true }),
      });
      expect(evilOriginPost.status).toBe(403);

      // 3. 伪造 Host 头（DNS rebinding）GET → 403
      const evilHostStatus = await new Promise<number>((resolveStatus, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: server.port,
            path: "/api/overview",
            method: "GET",
            headers: { Host: "evil.example" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(evilHostStatus).toBe(403);

      // 4. 确认上述被拦截请求未触发任何落库写入
      expect(existsSync(db)).toBe(false);
    } finally {
      await server.close();
    }
  });
});
