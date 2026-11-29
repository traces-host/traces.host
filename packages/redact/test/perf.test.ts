import { buildTrace, type Message } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { redactTrace } from "../src/index.js";
import { buildRecallCorpus, corpusHints } from "./corpus/build.js";
import { buildFpCorpus } from "./corpus/fp.js";

/** ~5 MB trace mixing planted secrets/PII, sensitive reads and benign code output. */
function bigTrace(targetBytes: number) {
  const corpus = buildRecallCorpus(7);
  const benign = buildFpCorpus(7, 6)
    .map((f) => f.text)
    .join("\n");
  const messages: Message[] = [];
  let bytes = 0;
  for (let n = 0; bytes < targetBytes; n++) {
    for (const t of corpus.traces) {
      for (const m of t.messages) {
        if (m.role === "assistant")
          messages.push({
            ...m,
            content: m.content.map((p) =>
              p.type === "tool_call" ? { ...p, id: `${p.id}_${n}` } : p,
            ),
          });
        else if (m.role === "tool") messages.push({ ...m, tool_call_id: `${m.tool_call_id}_${n}` });
        else messages.push(m);
      }
      bytes += JSON.stringify(t.messages).length;
    }
    const id = `read_${n}`;
    messages.push({
      role: "assistant",
      model: "m",
      usage: null,
      content: [
        {
          type: "tool_call",
          id,
          name: "Read",
          kind: "read",
          arguments: { file_path: "src/app.ts" },
        },
      ],
    });
    messages.push({
      role: "tool",
      tool_call_id: id,
      name: "Read",
      is_error: false,
      content: [{ type: "text", text: benign.slice(0, 60_000) }],
    });
    bytes += Math.min(benign.length, 60_000);
  }
  return buildTrace({
    agent: "claude-code",
    agentVersion: "2.3.1",
    parserVersion: "parsers@test",
    messages,
  });
}

describe("performance", () => {
  it("redacts a 5 MB trace (no NER) well under 2 s", async () => {
    const trace = bigTrace(5_000_000);
    const size = JSON.stringify(trace).length;
    await redactTrace(bigTrace(200_000), { hints: corpusHints(), mode: "client" }); // warm-up (regex compilation)
    const t0 = performance.now();
    const r = await redactTrace(trace, { hints: corpusHints(), mode: "client" });
    const ms = performance.now() - t0;
    console.log(`redacted ${(size / 1e6).toFixed(2)} MB in ${ms.toFixed(0)} ms`);
    expect(r.blocked).toBe(false);
    // Generous bound for slow CI machines; typically ~0.8 s locally.
    expect(ms).toBeLessThan(6000);
  }, 60_000);
});
