/** 外部写脚本 scripts/record-check.mts 的门禁与三态测试：
 *  默认 observe 不落库；--mode auto 才写库；unavailable 只记 UnjudgedDoc 不污染证据链。 */

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, createSession } from "@earendil-works/pi-durable";
import { parseAtom } from "@learnloop/core";
import { Workspace } from "@learnloop/durable";
import { executeRecordCheck, parseRecordCheckArgs } from "../scripts/record-check.mts";

const atom = parseAtom({
  id: "ka/ext-a",
  title: "外部校验原子",
  kind: "concept",
  tags: ["ml"],
  check: { type: "feynman", prompt: "讲清核心原理" },
});

describe("scripts/record-check.mts", () => {
  it("默认 mode=observe，支持解析 pass/fail/unavailable、--mode、--reason、--db 与多词 note", () => {
    const obs = parseRecordCheckArgs(["ext-a", "pass", "口述", "完整"]);
    expect(obs).toMatchObject({ slug: "ext-a", verdict: "pass", note: "口述 完整", mode: "observe", reason: "faulted" });

    const unj = parseRecordCheckArgs([
      "ext-a",
      "unavailable",
      "LLM",
      "502",
      "--mode",
      "auto",
      "--reason",
      "model_error",
      "--db",
      "/tmp/test.sqlite",
    ]);
    expect(unj).toMatchObject({
      slug: "ext-a",
      verdict: "unavailable",
      note: "LLM 502",
      mode: "auto",
      reason: "model_error",
      db: "/tmp/test.sqlite",
    });

    expect(() => parseRecordCheckArgs(["ext-a", "maybe"])).toThrow(/用法/);
    expect(() => parseRecordCheckArgs(["ext-a", "pass", "--mode", "yolo"])).toThrow(/--mode/);
    expect(() => parseRecordCheckArgs(["ext-a", "unavailable", "--reason", "bad"])).toThrow(/--reason/);
  });

  it("observe 模式只输出推演日志、绝不打开或写入工作区", async () => {
    let opened = false;
    const args = parseRecordCheckArgs(["ext-a", "pass", "很棒"]);
    const msg = await executeRecordCheck(args, atom, async () => {
      opened = true;
      throw new Error("should not open");
    });
    expect(opened).toBe(false);
    expect(msg).toContain("[observe]");
    expect(msg).toContain("未写库");
  });

  it("auto 模式：pass 落证据；unavailable 记 UnjudgedDoc 且不破坏原有连胜计数", async () => {
    const ws = await Workspace.open(createSession(new MemoryStorage()), BACKGROUND_CONTEXT);
    // 借一个不真关的代理让 executeRecordCheck 结束后还能继续断言
    const nonClosing = {
      ...ws,
      mastery: () => ws.mastery(),
      unjudged: () => ws.unjudged(),
      rhythm: () => ws.rhythm(),
      setRhythm: ws.setRhythm.bind(ws),
      interest: () => ws.interest(),
      recordInterestSignal: ws.recordInterestSignal.bind(ws),
      resolveInterest: ws.resolveInterest.bind(ws),
      setTutorSession: ws.setTutorSession.bind(ws),
      recordEvidence: ws.recordEvidence.bind(ws),
      recordUnjudged: ws.recordUnjudged.bind(ws),
      removeEvidence: ws.removeEvidence.bind(ws),
      setState: ws.setState.bind(ws),
      newConversation: ws.newConversation.bind(ws),
      appendEntry: ws.appendEntry.bind(ws),
      close: async () => {},
    };

    const out1 = await executeRecordCheck(parseRecordCheckArgs(["ext-a", "pass", "第一次", "--mode", "auto"]), atom, async () => nonClosing);
    expect(out1).toContain("已记录 ka/ext-a pass");
    expect((await ws.mastery())["ka/ext-a"]?.evidence).toHaveLength(1);

    const out2 = await executeRecordCheck(
      parseRecordCheckArgs(["ext-a", "unavailable", "网关超时", "--mode", "auto", "--reason", "model_error"]),
      atom,
      async () => nonClosing,
    );
    expect(out2).toContain("已登记未判定 ka/ext-a");
    expect((await ws.mastery())["ka/ext-a"]?.evidence).toHaveLength(1);
    expect((await ws.unjudged())["ka/ext-a"]).toMatchObject([{ check: "feynman", reason: "model_error", detail: "网关超时" }]);

    await ws.close();
  });
});
