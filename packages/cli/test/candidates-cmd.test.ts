import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { parseAtom, type Atom } from "@learnloop/core";
import type { WorkspaceClient } from "@learnloop/durable";
import { runCandidatesCli } from "../src/commands/candidates.ts";
import { runIngestCli } from "../src/commands/ingest.ts";
import { runNonInteractiveCheck } from "../src/commands/study.ts";

const liveAtom = parseAtom({
  id: "ka/ml-00-01-linear-algebra",
  title: "线性代数基础",
  kind: "concept",
  deps: [],
  tags: ["ml"],
  estimateMin: 90,
  check: { type: "feynman", prompt: "讲清矩阵乘法" },
});

const derivAtom: Atom = parseAtom({
  id: "ka/softmax-derivation",
  title: "Softmax 交叉熵梯度推导",
  kind: "derivation",
  deps: ["ka/ml-00-01-linear-algebra"],
  tags: ["ml"],
  estimateMin: 30,
  check: { type: "derivation", prompt: "推出 dL/dz_j = p_j - y_j" },
});

function fakeWorkspace(): {
  ws: WorkspaceClient;
  evidences: { atomId: string; passed: boolean }[];
  unjudged: { atomId: string; reason: string; detail: string }[];
} {
  const evidences: { atomId: string; passed: boolean }[] = [];
  const unjudged: { atomId: string; reason: string; detail: string }[] = [];
  const ws = {
    mastery: async () => ({}),
    unjudged: async () => ({}),
    rhythm: async () => ({ mode: "observe", dailyCap: 2, quietStart: 23, quietEnd: 8, shadow: [] }),
    recordEvidence: async (atomId: string, _check: string, passed: boolean) => {
      evidences.push({ atomId, passed });
    },
    recordUnjudged: async (atomId: string, _check: string, reason: string, detail: string) => {
      unjudged.push({ atomId, reason, detail });
    },
    close: async () => {},
  } as unknown as WorkspaceClient;
  return { ws, evidences, unjudged };
}

describe("CLI M11: candidates / ingest / check --image & --answer-file", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "learnloop-cli-m11-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("candidates list / show / check / promote(--dry-run, --to-rows, 落盘)", async () => {
    const root = makeTmp();
    const atomsDir = join(root, "atoms");
    const candDir = join(atomsDir, ".candidates");
    mkdirSync(candDir, { recursive: true });

    const emptyList = await runCandidatesCli(["list"], { atomsDir, liveAtoms: [liveAtom] });
    expect(emptyList.ok).toBe(true);
    expect(emptyList.output).toContain("暂无候选文件");

    writeFileSync(
      join(candDir, "2026-11-28-paper.yaml"),
      stringify({
        version: 1,
        source: "paper.pdf",
        generatedAt: "2026-11-28T00:00:00Z",
        atoms: [
          {
            id: "ka/flash-attn",
            title: "FlashAttention 分块 IO 感知",
            kind: "algorithm",
            deps: ["ka/ml-00-01-linear-algebra"],
            tags: ["ml", "systems"],
            estimateMin: 45,
            check: { type: "feynman", prompt: "讲清 tiling + online softmax 如何减少 HBM 读写" },
          },
        ],
      }),
      "utf8",
    );

    const listed = await runCandidatesCli(["list"], { atomsDir, liveAtoms: [liveAtom] });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("2026-11-28-paper.yaml");

    const shown = await runCandidatesCli(["show", "2026-11-28-paper.yaml"], { atomsDir, liveAtoms: [liveAtom] });
    expect(shown.ok).toBe(true);
    expect(shown.output).toContain("ka/flash-attn");

    const checked = await runCandidatesCli(["check", "2026-11-28-paper.yaml"], { atomsDir, liveAtoms: [liveAtom] });
    expect(checked.ok).toBe(true);
    expect(checked.output).toContain("校验通过");
    expect(checked.output).toContain("ka/ml-00-01-linear-algebra");

    const toRows = await runCandidatesCli(["promote", "2026-11-28-paper.yaml", "--to-rows"], {
      atomsDir,
      liveAtoms: [liveAtom],
    });
    expect(toRows.ok).toBe(true);
    expect(toRows.output).toContain('slug: "flash-attn"');

    const promoted = await runCandidatesCli(["promote", "2026-11-28-paper.yaml"], {
      atomsDir,
      liveAtoms: [liveAtom],
    });
    expect(promoted.ok).toBe(true);
    expect(readFileSync(join(atomsDir, "flash-attn.yaml"), "utf8")).toContain("id: ka/flash-attn");
  });

  it("ingest CLI 支持本地文件与 URL，并将既有原子图目录传入拆解", async () => {
    const root = makeTmp();
    const atomsDir = join(root, "atoms");
    mkdirSync(atomsDir, { recursive: true });
    const noteFile = join(root, "notes.md");
    writeFileSync(noteFile, "# KV Cache\n\nAvoid recomputing K/V during autoregressive decoding.", "utf8");

    let seenSystem = "";
    const docRes = await runIngestCli([noteFile], {
      atomsDir,
      existingAtoms: [liveAtom],
      deps: {
        readUrl: async () => "",
        parseDoc: async (p) => ({ filename: "notes.md", text: readFileSync(p, "utf8") }),
        complete: async (msgs) => {
          seenSystem = msgs[0]?.content ?? "";
          return JSON.stringify([
            {
              id: "ka/kv-cache",
              title: "KV Cache 推理加速",
              kind: "concept",
              deps: ["ka/ml-00-01-linear-algebra"],
              tags: ["ml"],
              estimateMin: 30,
              check: { type: "feynman", prompt: "讲清 KV Cache 的显存占用与计算节省" },
            },
          ]);
        },
        now: new Date("2026-11-28T00:00:00Z"),
      },
    });
    expect(docRes.ok).toBe(true);
    if (docRes.ok) {
      expect(docRes.report.accepted).toBe(1);
      expect(docRes.report.path).toContain("2026-11-28-notes.yaml");
    }
    expect(seenSystem).toContain("ka/ml-00-01-linear-algebra");

    const missing = await runIngestCli([join(root, "nope.pdf")], {
      atomsDir,
      existingAtoms: [liveAtom],
      deps: {
        readUrl: async () => "",
        parseDoc: async () => ({ filename: "", text: "" }),
        complete: async () => "[]",
      },
    });
    expect(missing.ok).toBe(false);
  });

  it("check --image: OCR 成功时送入判分；OCR 失败或空文本落 unavailable 且绝不写假证据", async () => {
    const { ws, evidences, unjudged } = fakeWorkspace();
    let judgedAnswer = "";
    const ok = await runNonInteractiveCheck(
      derivAtom,
      ws,
      { kind: "image", path: "/tmp/deriv.png" },
      {
        readBytes: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        readText: async () => "",
        ocr: async () => ({ text: "dL/dz_j = p_j - y_j", raw: "raw", engine: "ocr" }),
        checkAnswer: async (ans) => {
          judgedAnswer = ans;
          return "pass";
        },
        log: () => {},
      },
    );
    expect(ok).toEqual({ ok: true, verdict: "pass" });
    expect(judgedAnswer).toBe("dL/dz_j = p_j - y_j");

    // OCR 故障 → unavailable(faulted)，不写 evidence
    const failed = await runNonInteractiveCheck(
      derivAtom,
      ws,
      { kind: "image", path: "/tmp/blurry.png" },
      {
        readBytes: async () => new Uint8Array([1, 2]),
        readText: async () => "",
        ocr: async () => {
          throw new Error("OCR 503");
        },
        checkAnswer: async () => {
          throw new Error("should not judge");
        },
        log: () => {},
      },
    );
    expect(failed).toEqual({ ok: true, verdict: "unavailable" });
    expect(evidences).toEqual([]);
    expect(unjudged).toHaveLength(1);
    expect(unjudged[0]?.reason).toBe("faulted");

    // --answer-file 空文件 → unavailable(nothing_to_answer)
    const emptyFile = await runNonInteractiveCheck(
      derivAtom,
      ws,
      { kind: "answer-file", path: "/tmp/empty.txt" },
      {
        readBytes: async () => new Uint8Array(),
        readText: async () => "   \n ",
        checkAnswer: async () => {
          throw new Error("should not judge");
        },
        log: () => {},
      },
    );
    expect(emptyFile).toEqual({ ok: true, verdict: "unavailable" });
    expect(unjudged[1]?.reason).toBe("nothing_to_answer");
  });
});
