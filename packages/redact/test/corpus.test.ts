import { buildTrace } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { emptyHints, type RedactResult, redactTrace, scanText } from "../src/index.js";
import { allText, buildRecallCorpus, corpusHints } from "./corpus/build.js";
import { buildFpCorpus, type FpItem } from "./corpus/fp.js";
import { IDENTITY } from "./corpus/plants.js";
import { mask } from "./corpus/random.js";

describe("recall corpus", async () => {
  const corpus = buildRecallCorpus();
  const hints = corpusHints();
  const results: RedactResult[] = [];
  for (const t of corpus.traces) results.push(await redactTrace(t, { hints, mode: "client" }));
  const output = results.map((r) => allText(r.trace)).join("\n");
  const outputLower = output.toLowerCase();

  const recall = (group: string) => {
    const plants = corpus.plants.filter((p) => p.group === group);
    const misses: string[] = [];
    for (const p of plants) {
      const leaked = p.values.filter((v) =>
        group === "hint" ? outputLower.includes(v.toLowerCase()) : output.includes(v),
      );
      if (leaked.length) misses.push(`${p.kind} ${leaked.map(mask).join(",")}`);
    }
    return { total: plants.length, misses, rate: 1 - misses.length / plants.length };
  };

  it("plants at least 500 values across every category", () => {
    expect(corpus.plants.length + corpus.files.length).toBeGreaterThanOrEqual(500);
    expect(
      new Set(corpus.plants.filter((p) => p.group === "secret").map((p) => p.kind)).size,
    ).toBeGreaterThanOrEqual(50);
  });

  it("redacts 100% of planted secrets", () => {
    const r = recall("secret");
    console.log(`secret recall: ${r.total - r.misses.length}/${r.total}`, r.misses.slice(0, 20));
    expect(r.misses).toEqual([]);
  });

  it("suppresses 100% of sensitive file / command output", () => {
    const misses = corpus.files.filter((f) => output.includes(f.marker)).map((f) => f.kind);
    console.log(`file suppression: ${corpus.files.length - misses.length}/${corpus.files.length}`);
    expect(misses).toEqual([]);
    expect(
      results.some((r) =>
        r.report.riskFlags.some((f) => f.code === "read_sensitive_file" && f.severity === "high"),
      ),
    ).toBe(true);
  });

  it("redacts >= 98% of structured PII", () => {
    const r = recall("pii");
    console.log(
      `pii recall: ${r.total - r.misses.length}/${r.total} (${(r.rate * 100).toFixed(1)}%)`,
      r.misses.slice(0, 20),
    );
    expect(r.rate).toBeGreaterThanOrEqual(0.98);
  });

  it("matches identity hints in every encoding", () => {
    const r = recall("hint");
    console.log(`hint recall: ${r.total - r.misses.length}/${r.total}`, r.misses);
    expect(r.misses).toEqual([]);
    for (const v of [IDENTITY.username, "doakes", "jamies-macbook", IDENTITY.gitOwner, "kestrel"])
      expect(outputLower.includes(v)).toBe(false);
  });

  it("never blocks after its own redaction and only emits well-formed placeholders", () => {
    expect(results.filter((r) => r.blocked).map((r) => r.report.verification.findings)).toEqual([]);
    const bad = output.match(/\[REDACTED_(?![A-Z0-9_]+(?:: [^\]\n]{1,80})?\])/g);
    expect(bad).toBeNull();
  });
});

/**
 * Categories the pipeline applied to an item's tool call: its arguments (keys and numbers
 * included), tool name, model and result.
 */
async function pipelineFindings(it: FpItem): Promise<string[]> {
  const name = it.toolName ?? (it.result !== undefined ? "Bash" : "Task");
  const t = buildTrace({
    agent: "claude-code",
    agentVersion: "2.3.1",
    parserVersion: "parsers@test",
    title: "fp",
    messages: [
      {
        role: "assistant",
        model: it.model ?? "claude-opus-4-5",
        usage: null,
        content: [
          {
            type: "tool_call",
            id: "c1",
            name,
            kind: it.toolName ? "mcp" : it.result !== undefined ? "shell" : "other",
            arguments: it.args ?? {},
          },
        ],
      },
      ...(it.result !== undefined
        ? [
            {
              role: "tool" as const,
              tool_call_id: "c1",
              name,
              is_error: false,
              content: [{ type: "text" as const, text: it.result }],
            },
          ]
        : []),
    ],
  });
  const r = await redactTrace(t, { hints: emptyHints(), mode: "client" });
  if (JSON.stringify(r.trace.messages) === JSON.stringify(t.messages)) return [];
  return Object.keys(r.report.counts);
}

describe("false-positive corpus", () => {
  it("keeps benign high-entropy / structured content intact", async () => {
    const items = buildFpCorpus();
    const offenders = new Map<string, number>();
    let fp = 0;
    for (const it of items) {
      const findings = scanText(it.text)
        .filter((f) => !(it.allow ?? []).includes(f.category))
        .map((f) => f.rule);
      if (it.args || it.toolName || it.model || it.result !== undefined)
        for (const c of await pipelineFindings(it))
          if (!(it.allow ?? []).includes(c)) findings.push(`call:${c}`);
      if (findings.length) {
        fp++;
        for (const f of findings)
          offenders.set(`${it.name}: ${f}`, (offenders.get(`${it.name}: ${f}`) ?? 0) + 1);
      }
    }
    const rate = fp / items.length;
    console.log(`false-positive rate: ${fp}/${items.length} (${(rate * 100).toFixed(2)}%)`, [
      ...offenders.entries(),
    ]);
    expect(rate).toBeLessThanOrEqual(0.02);
  });
});
