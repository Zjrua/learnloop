/** learnloop history <slug>：单个原子的证据链与复习调度。 */

import { atomBySlug, fail, positional, readState, type CliContext } from "../shared.ts";
import { historyLines } from "../view.ts";

export async function historyCommand(ctx: CliContext): Promise<void> {
  const slug = positional(ctx.rest);
  if (slug === undefined) fail("用法: learnloop history <atom-slug>（如 history lc0053）");
  const atom = atomBySlug(ctx.graph, slug);
  const state = await readState(ctx);
  console.log(historyLines(atom, state.mastery[atom.id]).join("\n"));
}
