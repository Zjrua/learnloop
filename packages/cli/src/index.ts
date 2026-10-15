#!/usr/bin/env node
/** learnloop CLI — status / next / study / check / review / plan / settle / import-done。
 *
 * 用法：
 *   learnloop status [--atoms <dir>] [--db <sqlite>]
 *   learnloop next [--atoms <dir>] [--db <sqlite>] [--limit N] [--line a,b]
 *   learnloop study <slug> · check <slug> · review [--all] · settle [slug]
 *   learnloop plan [--lines a,b] · import-done [--manifest <file>]
 */

import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { deriveStates, readyAtoms, unlocks } from "@learnloop/core";
import type { MasteryState } from "@learnloop/core";
import { loadAtoms } from "./loader.ts";
import { Workspace } from "@learnloop/durable";
import { createSession } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadEnvFile, loadLlmConfig, studyCommand, runCheckFlow } from "@learnloop/agent";

const STATE_ICON: Record<MasteryState, string> = {
  done: "✅",
  learning: "🔥",
  ready: "▶️",
  locked: "🔒",
};

function defaultWorkspace(): { atomsDir: string; db: string } {
  const root = join(homedir(), ".learnloop");
  // cwd 下有 atoms/ 就优先（仓内免 --atoms），否则回退全局目录
  const localAtoms = join(process.cwd(), "atoms");
  const atomsDir = existsSync(localAtoms) ? localAtoms : join(root, "atoms");
  return { atomsDir, db: join(root, "learnloop.sqlite") };
}

function fail(msg: string): never {
  console.error(`错误: ${msg}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === undefined || cmd === "help" || cmd === "--help") {
    console.log(`learnloop — 非线性学习闭环 Agent

用法:
  learnloop status              全部原子状态总览（依赖图推导）
  learnloop next [--limit N] [--line a,b]  推荐下一个可学原子（可按线过滤）
  learnloop study <slug>        进入陪学对话（/check 检验 · /quit 退出）
  learnloop check <slug>        直接执行该原子的检验
  learnloop review [--all]      遗忘曲线到期复习列表
  learnloop plan [--lines a,b]  今日计划（节奏感知：≤2 线 + 到期复习 + 记录表行）
  learnloop settle [slug]       把 done 原子沉淀为教材（无 slug = 全部）
  learnloop import-done         按 imports.yaml 把历史进度导入为 done 证据
  learnloop help

选项:
  --atoms <dir>   原子目录（默认：cwd 下的 ./atoms，不存在则 ~/.learnloop/atoms）
  --db <sqlite>   durable 数据库（默认 ~/.learnloop/learnloop.sqlite）

环境:
  .env.omlx / .env / .env.local  LEARNLOOP_BASE_URL / LEARNLOOP_API_KEY /
                                 LEARNLOOP_MODEL（study/check/settle 需要）`);
    return;
  }

  const ws = defaultWorkspace();
  let atomsDir = ws.atomsDir;
  let db = ws.db;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--atoms") atomsDir = rest[i + 1] ?? fail("--atoms 需要一个目录参数");
    if (rest[i] === "--db") db = rest[i + 1] ?? fail("--db 需要一个路径参数");
  }

  const loaded = await loadAtoms(atomsDir);
  if (!loaded.ok) fail(loaded.errors.join("\n  "));
  const { graph } = loaded;

  // mastery 证据从 durable db 读；db 不存在 → 空证据（首次使用）
  const evidence = new Map<string, "done" | "learning">();
  let masterySnapshot: Record<string, import("@learnloop/durable").AtomMastery> = {};
  if (existsSync(db)) {
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
    const workspace = await Workspace.open(createSession(await openNodeSqliteStorage(db)), BACKGROUND_CONTEXT);
    const mastery = await workspace.mastery();
    masterySnapshot = mastery as Record<string, import("@learnloop/durable").AtomMastery>;
    for (const [atomId, record] of Object.entries(mastery)) {
      evidence.set(atomId, record.state);
    }
    await workspace.close();
  }
  const states = deriveStates(graph, evidence);

  if (cmd === "status") {
    const counts = { done: 0, learning: 0, ready: 0, locked: 0 } as Record<MasteryState, number>;
    for (const s of states.values()) counts[s] += 1;
    console.log(`共 ${graph.atoms.size} 个原子 — ✅${counts.done} 🔥${counts.learning} ▶️${counts.ready} 🔒${counts.locked}\n`);
    for (const id of graph.topoOrder) {
      const a = graph.atoms.get(id);
      const st = states.get(id);
      if (!a || !st) continue;
      const deps = a.deps.length > 0 ? `  ⟵ ${a.deps.map((d) => d.replace("ka/", "")).join(", ")}` : "";
      const unlock = unlocks(graph, id);
      const unlockNote = unlock.length > 0 && st !== "done" ? `  → 解锁 ${unlock.map((u) => u.replace("ka/", "")).join(",")}` : "";
      console.log(`${STATE_ICON[st]} ${id.replace("ka/", "")}  ${a.title}${deps}${unlockNote}`);
    }
    return;
  }

  if (cmd === "next") {
    let limit = 5;
    let lineFilter: string[] | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--limit") limit = Number(rest[i + 1] ?? 5);
      if (rest[i] === "--line") {
        const v = rest[i + 1] ?? fail("--line 需要线名（如 ml 或 ml,eval）");
        lineFilter = v.split(",").map((s) => s.trim()).filter(Boolean);
      }
    }
    let ready = readyAtoms(graph, states);
    if (lineFilter !== undefined) {
      ready = ready.filter((a) => lineFilter!.includes(a.tags[0] ?? "misc"));
      if (ready.length === 0) {
        console.log(`线 ${lineFilter.join(",")} 没有 ready 原子（learnloop status 查看全部）。`);
        return;
      }
    }
    if (ready.length === 0) {
      console.log("没有 ready 状态的原子——先完成 learning 中的，或补充原子库。");
      return;
    }
    console.log(`可学（ready，拓扑序前 ${limit} 个${lineFilter !== undefined ? `，线: ${lineFilter.join(",")}` : ""}）：\n`);
    for (const a of ready.slice(0, limit)) {
      console.log(`▶️ ${id(a)}  ${a.title}  [${a.kind}, ~${a.estimateMin}min]`);
      console.log(`   检验: ${a.check.type} — ${a.check.prompt}`);
      const ul = unlocks(graph, a.id);
      if (ul.length > 0) console.log(`   学完解锁: ${ul.map((u) => u.replace("ka/", "")).join(", ")}`);
      console.log();
    }
    return;
  }

  if (cmd === "review") {
    // learnloop review [--due] [--all]：遗忘曲线到期 / 全部复习计划
    const showAll = rest.includes("--all");
    const { isDue, scheduleOf } = await import("@learnloop/agent");
    const dueList: string[] = [];
    const upcomingList: string[] = [];
    for (const [atomId, record] of Object.entries(masterySnapshot)) {
      const atom = graph.atoms.get(atomId);
      if (atom === undefined) continue;
      const s = scheduleOf(record);
      if (s === undefined) continue;
      const line = `⏰ ${atomId.replace("ka/", "")}  ${atom.title} — 第${s.stage + 1}轮 间隔${s.intervalDays}天 ease ${s.ease}${s.dueInDays < 0 ? `，已过期 ${Math.abs(s.dueInDays)} 天` : `，${s.dueInDays} 天后到期`}`;
      if (s.dueInDays <= 0) dueList.push(line);
      else upcomingList.push(line);
    }
    if (showAll) {
      console.log(`复习计划（${dueList.length} 到期 / ${upcomingList.length} 未到期）：\n`);
      for (const l of dueList) console.log(l);
      console.log();
      for (const l of upcomingList) console.log(l);
    } else {
      if (dueList.length === 0) {
        console.log("没有到期的复习。learnloop review --all 看全部计划。");
        return;
      }
      console.log(`到期复习（${dueList.length} 个，learnloop check <slug> 复检）：\n`);
      for (const l of dueList) console.log(l);
    }
    return;
  }

  if (cmd === "plan") {
    // learnloop plan [--lines a,b]：节奏感知的今日计划（纯本地规则，不用 LLM）
    let lines: string[] | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--lines") {
        const v = rest[i + 1] ?? fail("--lines 需要线名（如 ml,eval）");
        lines = v.split(",").map((s) => s.trim()).filter(Boolean);
      }
    }
    const { planDay } = await import("@learnloop/agent");
    const plan = planDay({ graph, states, mastery: masterySnapshot, ...(lines === undefined ? {} : { lines }) });
    console.log(`📖 今日计划（${plan.today}）`);
    if (plan.suggested.length > 0) {
      console.log(`建议线（最多 2 条）: ${plan.suggested.map((p) => p.line).join(", ")}`);
    } else {
      console.log("建议线: 无（没有 ready 或到期的四线原子）");
    }
    for (const r of plan.reasons) console.log(`理由: ${r}`);
    console.log();
    for (const p of plan.suggested) {
      console.log(`== ${p.line} ==`);
      if (p.ready.length === 0 && p.due.length === 0) {
        console.log("  （该线暂无可学/到期项）");
      }
      for (const a of p.ready) {
        console.log(`  ▶️ ${id(a)}  ${a.title}  [${a.kind}, ~${a.estimateMin}min]`);
        console.log(`     检验: ${a.check.type} — ${a.check.prompt.slice(0, 60)}…`);
      }
      for (const d of p.due) {
        console.log(`  ⏰ 复习 ${id(d.atom)}  ${d.atom.title}（已过期 ${Math.abs(d.schedule.dueInDays)} 天）`);
      }
      console.log();
    }
    if (plan.otherDue.length > 0) {
      console.log(`⏰ 其他线到期复习（不占今日线额）:`);
      for (const d of plan.otherDue) {
        console.log(`  ${id(d.atom)}  ${d.atom.title}（已过期 ${Math.abs(d.schedule.dueInDays)} 天）`);
      }
      console.log();
    }
    console.log("📌 项目仓: learnloop / llm-eval-workbench 每天至少一段真实推进");
    console.log("\n四线记录表一行（粘贴进 Interview_prep/docs/progress.md）:");
    console.log(plan.progressRow);
    return;
  }

  if (cmd === "settle") {
    // learnloop settle [slug]：把 done 原子沉淀为教材；无 slug = 全部 done
    // 本地 oMLX 优先（不覆盖已存在 key），.env 为远端 fallback
    await loadEnvFile(join(process.cwd(), ".env.omlx"));
    await loadEnvFile(join(process.cwd(), ".env"));
    await loadEnvFile(join(process.cwd(), ".env.local"));
    let llm;
    try {
      llm = loadLlmConfig();
    } catch (e) {
      fail(`settle 需要 LLM 配置: ${(e as Error).message}`);
    }
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
    if (!existsSync(db)) fail(`durable db 不存在: ${db}（先完成一次 check）`);
    const workspace = await Workspace.open(
      createSession(await openNodeSqliteStorage(db)),
      BACKGROUND_CONTEXT,
    );
    const { settleAtom } = await import("@learnloop/agent");
    const contentDir = join(atomsDir, "..", "content");
    const slug = rest.find((r) => !r.startsWith("--") && r !== cmd);
    const targets =
      slug !== undefined
        ? [graph.atoms.get(slug.startsWith("ka/") ? slug : `ka/${slug}`)].filter(
            (a): a is NonNullable<typeof a> => a !== undefined,
          )
        : loaded.ok
          ? [...graph.atoms.values()].filter((a) => masterySnapshot[a.id]?.state === "done")
          : [];
    if (targets.length === 0) fail("没有可沉淀的 done 原子（或指定的 slug 不存在）");
    try {
      for (const atom of targets) {
        const r = await settleAtom(atom, workspace, llm, contentDir);
        console.log(r.written ? `✍️  ${r.path}` : `⏭️  ${atom.id} 未 done，跳过`);
      }
    } finally {
      await workspace.close();
    }
    return;
  }

  if (cmd === "import-done") {
    // learnloop import-done [--manifest <file>]：历史进度批量导入为 done 证据
    let manifestPath = "imports.yaml";
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--manifest") manifestPath = rest[i + 1] ?? fail("--manifest 需要一个文件参数");
    }
    const { readFile, mkdir } = await import("node:fs/promises");
    const { parse } = await import("yaml");
    let rows: { slug?: unknown; at?: unknown; note?: unknown }[] = [];
    try {
      const parsed = parse(await readFile(manifestPath, "utf8"));
      if (!Array.isArray(parsed)) fail(`manifest 必须是列表: ${manifestPath}`);
      rows = parsed;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      fail(`manifest 不存在: ${manifestPath}`);
    }
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
    await mkdir(join(db, ".."), { recursive: true });
    const workspace = await Workspace.open(
      createSession(await openNodeSqliteStorage(db)),
      BACKGROUND_CONTEXT,
    );
    try {
      const mastery = await workspace.mastery();
      const seen = new Set<string>();
      let imported = 0;
      let skipped = 0;
      for (const row of rows) {
        const slug = row.slug;
        const at = row.at;
        if (typeof slug !== "string" || typeof at !== "string") {
          fail(`manifest 行缺少 slug/at 字段: ${JSON.stringify(row)}`);
        }
        const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
        const atom = graph.atoms.get(atomId);
        if (atom === undefined) fail(`原子不存在: ${atomId}（learnloop status 查看全部）`);
        if (mastery[atomId]?.evidence.length || seen.has(atomId)) {
          console.log(`⏭️  ${slug} 已有证据，跳过`);
          skipped += 1;
          continue;
        }
        seen.add(atomId);
        const note = typeof row.note === "string" ? row.note : "imported";
        await workspace.recordEvidence(atom.id, atom.check.type, true, note, at);
        await workspace.setState(atom.id, "done");
        console.log(`📥 ${slug} ← ${at}（${note}）`);
        imported += 1;
      }
      console.log(`\n导入 ${imported} 个，跳过 ${skipped} 个 — learnloop review 看复习计划`);
    } finally {
      await workspace.close();
    }
    return;
  }

  if (cmd === "study" || cmd === "check") {
    // 参数: learnloop study <atom-slug>（ka/ 前缀可省）
    const slug = rest.find((r) => !r.startsWith("--") && r !== cmd);
    if (slug === undefined) fail(`用法: learnloop ${cmd} <atom-slug>（如 ${cmd} lc0053）`);
    const atomId = slug.startsWith("ka/") ? slug : `ka/${slug}`;
    const atom = graph.atoms.get(atomId);
    if (atom === undefined) fail(`原子不存在: ${atomId}（learnloop status 查看全部）`);

    // 环境与 LLM
    // 本地 oMLX 优先（不覆盖已存在 key），.env 为远端 fallback
    await loadEnvFile(join(process.cwd(), ".env.omlx"));
    await loadEnvFile(join(process.cwd(), ".env"));
    await loadEnvFile(join(process.cwd(), ".env.local"));
    let llm;
    try {
      llm = loadLlmConfig();
    } catch (e) {
      fail(`study/check 需要 LLM 配置: ${(e as Error).message}`);
    }

    // 打开可写 workspace
    const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(db, ".."), { recursive: true });
    const workspace = await Workspace.open(
      createSession(await openNodeSqliteStorage(db)),
      BACKGROUND_CONTEXT,
    );

    try {
      if (cmd === "study") {
        await studyCommand(atom, workspace, llm, atomsDir);
      } else {
        const { Input } = await import("@learnloop/agent");
        const input = new Input();
        try {
          await runCheckFlow(atom, workspace, llm, atomsDir, input);
        } finally {
          input.close();
        }
      }
    } finally {
      await workspace.close();
    }
    return;
  }

  fail(`未知命令: ${cmd}（可用: status / next / study / check / review / plan / settle / import-done / help）`);
}

const id = (a: { id: string }): string => a.id.replace("ka/", "");

main().catch((e) => fail((e as Error).message));
