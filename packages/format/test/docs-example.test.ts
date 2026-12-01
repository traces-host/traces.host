import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseTrace } from "../src/index.js";

/**
 * docs/FORMAT.md opens with an example trace. Keep it valid and internally consistent, so the
 * public docs never show something the schema would reject.
 */
async function docExample(): Promise<unknown> {
  const md = await readFile(new URL("../../../docs/FORMAT.md", import.meta.url), "utf8");
  const block = /```json\n([\s\S]*?)```/.exec(md);
  if (!block) throw new Error("docs/FORMAT.md has no ```json example");
  return JSON.parse(block[1]!);
}

describe("docs/FORMAT.md example", () => {
  it("is a valid traces.host/v1 trace", async () => {
    const r = parseTrace(await docExample());
    expect(r.ok ? [] : r.issues).toEqual([]);
  });

  it("links every tool result and subagent to a tool call in the trace", async () => {
    const r = parseTrace(await docExample());
    if (!r.ok) throw new Error(r.issues.join("\n"));
    const callIds = new Set(
      r.trace.messages.flatMap((m) =>
        m.role === "assistant"
          ? m.content.flatMap((p) => (p.type === "tool_call" ? [p.id] : []))
          : [],
      ),
    );
    for (const m of r.trace.messages) {
      if (m.role === "tool") expect(callIds).toContain(m.tool_call_id);
    }
    for (const s of r.trace.subagents) {
      if (s.parent_tool_call_id !== null) expect(callIds).toContain(s.parent_tool_call_id);
    }
    const toolNames = new Set(r.trace.tools.map((t) => t.name));
    for (const m of r.trace.messages) {
      if (m.role !== "assistant") continue;
      for (const p of m.content) if (p.type === "tool_call") expect(toolNames).toContain(p.name);
    }
  });
});
