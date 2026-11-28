/** learnloop rhythm：主动触达的节奏设置与影子决策日志。
 *  默认 observe：daemon 不真推，只按 auto 的规则在影子记录上推演，每一步都记在这里；看过觉得对了，再 --mode auto。 */

import type { RhythmValue } from "@learnloop/durable";
import { fail, openWritable, optionValue, readState, type CliContext } from "../shared.ts";
import { formatRhythmMetrics, rhythmMetrics } from "../view.ts";

export async function rhythmCommand(ctx: CliContext): Promise<void> {
  const patch: { mode?: RhythmValue["mode"]; dailyCap?: number; quietHours?: { start: number; end: number } } = {};
  const mode = optionValue(ctx.rest, "--mode");
  if (mode !== undefined) {
    if (mode !== "observe" && mode !== "auto") fail("--mode 只能是 observe 或 auto");
    patch.mode = mode;
  }
  const cap = optionValue(ctx.rest, "--cap");
  if (cap !== undefined) {
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 0) fail("--cap 需要一个非负整数");
    patch.dailyCap = n;
  }
  const quiet = optionValue(ctx.rest, "--quiet");
  if (quiet !== undefined) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(quiet);
    const start = m === null ? NaN : Number(m[1]);
    const end = m === null ? NaN : Number(m[2]);
    if (m === null || start > 23 || end > 23 || start === end) fail("--quiet 形如 23-8（起止小时，可跨午夜）");
    patch.quietHours = { start, end };
  }
  if (patch.mode !== undefined || patch.dailyCap !== undefined || patch.quietHours !== undefined) {
    const workspace = await openWritable(ctx);
    try {
      await workspace.setRhythm(patch);
    } finally {
      await workspace.close();
    }
  }

  const { mastery, rhythm: r, interest } = await readState(ctx);
  console.log(`主动触达: ${r.mode === "observe" ? "observe（不真推；按 auto 的规则推演，每一步都记在下面）" : "auto（会真推）"}`);
  console.log(
    `发到: ${r.homeThreadKey === undefined ? "还没确定——学生在通道里发来第一条消息后自动记住" : r.homeThreadKey}`,
  );
  console.log(`免打扰 ${r.quietHours.start}–${r.quietHours.end} 点 · 每天上限 ${r.dailyCap} 次 · 连续没理会后退避 ${r.backoffHours} 小时\n`);

  console.log("运行指标（observe → auto 验收参考）:");
  for (const line of formatRhythmMetrics(rhythmMetrics(mastery, r), interest)) console.log(line);
  console.log();

  /** 本地时间：每日上限、免打扰都按本地时钟算，日志也按本地时钟看 */
  const localTime = (iso: string): string => {
    const d = new Date(iso);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  if (r.observed.length > 0) {
    console.log("影子决策（observe 模式：按 auto 的规则推演「推不推、推哪道」，最新在前）:");
    for (const o of [...r.observed].reverse().slice(0, 10)) {
      console.log(`  ${localTime(o.at)}  ${o.atomId.replace("ka/", "")}  ${o.reason}`);
    }
    console.log();
  }
  if (r.pushes.length > 0) {
    console.log("主动触达记录（最新在前）:");
    const label = { answered: "已回答", ignored: "没理会", stopped: "主动放弃", undelivered: "没送到" } as const;
    for (const p of [...r.pushes].reverse().slice(0, 10)) {
      console.log(`  ${localTime(p.at)}  ${p.atomId.replace("ka/", "")}  ${p.outcome === undefined ? "等回答" : label[p.outcome]}`);
    }
    console.log();
  }
  if (r.mode === "observe") console.log("确认影子决策合理后：learnloop rhythm --mode auto");
}
