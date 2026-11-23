/** learnloop import-done [--manifest <file>]：历史进度批量导入为 done 证据。 */

import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { fail, openWritable, optionValue, type CliContext } from "../shared.ts";

export async function importDoneCommand(ctx: CliContext): Promise<void> {
  const manifestPath = ctx.rest.includes("--manifest")
    ? (optionValue(ctx.rest, "--manifest") ?? fail("--manifest 需要一个文件参数"))
    : "imports.yaml";
  let rows: { slug?: unknown; at?: unknown; note?: unknown }[] = [];
  try {
    const parsed = parse(await readFile(manifestPath, "utf8"));
    if (!Array.isArray(parsed)) fail(`manifest 必须是列表: ${manifestPath}`);
    rows = parsed;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    fail(`manifest 不存在: ${manifestPath}`);
  }

  const workspace = await openWritable(ctx);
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
      const atom = ctx.graph.atoms.get(atomId);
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
}
