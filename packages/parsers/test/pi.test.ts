import { beforeAll, describe, expect, it } from "vitest";
import { PI_TOOL_KINDS } from "../src/adapters/pi.js";
import { type ParseResult, parseSession, type SessionRef, summarizeSession } from "../src/index.js";
import { toolKind } from "../src/util/tools.js";
import { allText, discover, expectGolden, expectValid, stageFixture, texts } from "./helpers.js";

const SID = "019a1111-2222-7333-8444-555555555555";

describe("pi adapter", () => {
  let tmp: string;
  let root: string;
  let refs: SessionRef[];
  let result: ParseResult;

  beforeAll(async () => {
    ({ root, tmp } = await stageFixture("pi", "pi-agent"));
    refs = await discover({ home: tmp, env: { PI_CODING_AGENT_DIR: root }, agents: ["pi"] });
    result = await parseSession(refs[0]!);
  });

  it("discovers sessions under PI_CODING_AGENT_DIR", () => {
    expect(refs.map((r) => [r.sessionId, r.projectPath])).toEqual([[SID, "/workspace/pi"]]);
  });

  it("produces a valid trace matching the golden file", async () => {
    expectValid(result.trace);
    expect(result.sessionKey).toBe(`pi:${SID}`);
    expect(result.projectRoot).toBe("/workspace/pi");
    expect(result.extraRoots).toEqual([]);
    await expectGolden(result.trace, "pi");
  });

  it("follows the active branch and applies context edits", () => {
    const all = allText(result.trace.messages);
    for (const banned of [
      "ABANDONED",
      "VENDOR PROMPT",
      "extension context",
      "temporary note",
      "LONG ORIGINAL OUTPUT",
    ])
      expect(all).not.toContain(banned);
    const tools = result.trace.messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => (m.role === "tool" ? [m.tool_call_id, texts(m)[0]] : null))).toEqual([
      ["tc1", "utils.py\nmain.py"],
      ["tc2", "edited output"],
    ]);
  });

  it("keeps raw thinking, drops redacted thinking and maps tool kinds", () => {
    const assistants = result.trace.messages.filter((m) => m.role === "assistant");
    expect(assistants[0]!.content[0]).toEqual({
      type: "reasoning",
      form: "raw",
      text: "I should list the files first.",
    });
    expect(assistants[1]!.content.some((p) => p.type === "reasoning")).toBe(false);
    expect(result.trace.tools).toEqual([
      { name: "bash", kind: "shell" },
      { name: "write", kind: "write" },
    ]);
  });

  it("emits branch-summary, mode, model and compaction events", () => {
    const events = result.trace.messages.filter((m) => m.role === "event");
    expect(events.map((m) => (m.role === "event" ? [m.event, texts(m)[0]] : null))).toEqual([
      ["info", "Branch summary: Tried a monolithic rewrite first."],
      ["mode_change", "thinking level: high"],
      ["model_change", "openai/gpt-5"],
      ["compaction", "Refactored utils into a package."],
    ]);
  });

  it("counts usage from messages, compaction and usage entries", () => {
    expect(result.trace.usage?.cache_read_tokens).toBe(1800);
    expect(result.trace.usage?.cost_usd).toBeCloseTo(0.0683, 6);
    expect([...result.trace.models].sort()).toEqual(["claude-sonnet-4-5", "gpt-5"]);
  });

  it("uses the session_info name as the title", () => {
    expect(result.trace.title).toBe("Utils refactor");
    expect(result.trace.started_at).toBe("2026-11-20");
    expect(result.trace.source.agent_version).toBeNull();
  });

  it("reports unknown entries and malformed lines", () => {
    expect(result.warnings).toContain("unknown-record: pi type 'mystery'");
    expect(result.warnings.some((w) => w.startsWith("malformed-line"))).toBe(true);
  });

  it("summarizes", async () => {
    const s = await summarizeSession(refs[0]!);
    expect(s).toMatchObject({
      title: "Utils refactor",
      model: "gpt-5",
      startedAt: "2026-11-20T10:00:00.000Z",
    });
  });

  it("maps tool kinds", () => {
    expect(toolKind("read", PI_TOOL_KINDS)).toBe("read");
    expect(toolKind("edit", PI_TOOL_KINDS)).toBe("edit");
    expect(toolKind("grep", PI_TOOL_KINDS)).toBe("search");
  });
});
