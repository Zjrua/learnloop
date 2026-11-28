/** learnloop settle [slug]：把 done 原子沉淀为教材；无 slug = 全部 done。
 *  只读库里的掌握状态、只写本地 content/，走只读快照，绝不触碰真库写路径。 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { settleAtom } from "@learnloop/agent";
import { fail, loadLlm, positional, readState, type CliContext } from "../shared.ts";

export async function settleCommand(ctx: CliContext): Promise<void> {
  const llm = await loadLlm("settle");
  if (!existsSync(ctx.db)) fail(`durable db 不存在: ${ctx.db}（先完成一次 check）`);
  const { mastery } = await readState(ctx);
  // 与 CLI settle 同一约定：atoms 目录同级 content/
  const contentDir = join(ctx.atomsDir, "..", "content");
  const slug = positional(ctx.rest);
  const targets =
    slug !== undefined
      ? [ctx.graph.atoms.get(slug.startsWith("ka/") ? slug : `ka/${slug}`)].filter(
          (a): a is NonNullable<typeof a> => a !== undefined,
        )
      : [...ctx.graph.atoms.values()].filter((a) => mastery[a.id]?.state === "done");
  if (targets.length === 0) fail("没有可沉淀的 done 原子（或指定的 slug 不存在）");
  const reader = { mastery: async () => mastery };
  for (const atom of targets) {
    const r = await settleAtom(atom, reader, llm, contentDir);
    console.log(r.written ? `✍️  ${r.path}` : `⏭️  ${atom.id} 未 done，跳过`);
  }
}
