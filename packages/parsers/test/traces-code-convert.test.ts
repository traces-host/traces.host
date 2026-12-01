import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTrace } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import {
  convertSession,
  isPlaceholderTitle,
  type SessionBundle,
  TRACES_CODE_TOOL_KINDS,
  v2ToolArguments,
  v2Usage,
} from "../src/adapters/traces-code-convert.js";
import { toolKind } from "../src/util/tools.js";
import { FIXTURES as ROOT } from "./helpers.js";

/** Sessions in V2's export shape, with golden traces (fixtures/traces-code). */
const FIXTURES = join(ROOT, "traces-code");

function load(name: string): SessionBundle {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.bundle.json`), "utf8")) as SessionBundle;
}

/** Golden files are regenerated with UPDATE_GOLDEN=1 (review the diff before committing). */
function golden(name: string, value: unknown): void {
  const path = join(FIXTURES, `${name}.expected.json`);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN) writeFileSync(path, text);
  // Compared as data so formatter changes to the JSON file don't matter.
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(path, "utf8")));
}

describe("convertSession goldens", () => {
  for (const name of ["basic", "revert"]) {
    it(`${name}: matches the golden trace and validates as traces.host/v1`, () => {
      const result = convertSession(load(name));
      const parsed = parseTrace(result.trace);
      if (!parsed.ok) throw new Error(parsed.issues.join("\n"));
      golden(name, result);
    });
  }
});

describe("convertSession mapping", () => {
  const { trace, projectRoot } = convertSession(load("basic"));

  it("records the agent, versions, title, day and project root", () => {
    expect(trace.source).toEqual({
      agent: "traces-code",
      agent_version: "0.1.0",
      parser_version: "parsers@0.1.0",
    });
    expect(trace.title).toBe("Fix the flaky date parser test");
    expect(trace.started_at).toBe("2025-12-01");
    expect(projectRoot).toBe("/home/dev/projects/demo");
  });

  it("drops harness content (system, synthetic, skill) and keeps user-authored text", () => {
    const json = JSON.stringify(trace);
    expect(json).not.toContain("system-update");
    expect(json).not.toContain("background-result");
    expect(json).not.toContain("Testing skill");
    expect(json).not.toContain("You are a subagent spawned");
    const users = trace.messages.filter((m) => m.role === "user");
    expect(users.map((u) => u.content)).toEqual([
      [
        { type: "text", text: "The date parser test fails on CI. Can you fix it?" },
        { type: "image", omitted: true, mime: "image/png" },
        { type: "text", text: "[attached file: ci-log.txt]" },
      ],
      [{ type: "text", text: "! pnpm test" }],
      [{ type: "text", text: "Great. Also handle leap years." }],
      [{ type: "text", text: "Continue with leap years." }],
    ]);
    expect(trace.stats.turns).toBe(4);
  });

  it("normalizes usage per assistant message (reasoning folded into output)", () => {
    const first = trace.messages.find((m) => m.role === "assistant");
    expect(first?.role === "assistant" && first.usage).toEqual({
      input_tokens: 1200,
      output_tokens: 120,
      cache_read_tokens: 3000,
      cache_write_tokens: 500,
      reasoning_tokens: 40,
      cost_usd: 0.0123,
      estimated_cost_usd: null,
    });
  });

  it("adds compaction and empty-step usage to the session total", () => {
    // Sum of every assistant message, subagents, the compaction and the content-less error step.
    expect(trace.usage.input_tokens).toBe(
      1200 + 900 + 300 + 200 + 100 + 500 + 2400 + 10 + (250 + 150),
    );
    expect(trace.usage.cost_usd).toBe(0.0633);
  });

  it("maps tool kinds and results, keeping unsettled calls without a result", () => {
    expect(trace.tools).toEqual([
      { name: "read", kind: "read" },
      { name: "grep", kind: "search" },
      { name: "edit", kind: "edit" },
      { name: "shell", kind: "shell" },
      { name: "subagent", kind: "subagent" },
      { name: "todowrite", kind: "todo" },
      { name: "question", kind: "ask_user" },
      { name: "calendar_lookup_holidays", kind: "other" },
      { name: "glob", kind: "search" },
    ]);
    const results = trace.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(results).not.toContain("call_read_2");
    expect(results).not.toContain("call_mcp_1");
    const shell = trace.messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_shell_1",
    );
    expect(shell?.role === "tool" && shell.is_error).toBe(true);
    const declined = trace.messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_shell_2",
    );
    expect(declined?.role === "tool" && declined.content).toEqual([
      { type: "text", text: "The user declined this tool call" },
    ]);
  });

  it("emits interrupted/error/model/compaction events without duplicates", () => {
    const events = trace.messages
      .filter((m) => m.role === "event")
      .map((m) => (m.role === "event" ? [m.event, m.content[0]] : null));
    expect(events).toEqual([
      ["interrupted", { type: "text", text: "Step interrupted" }],
      ["model_change", { type: "text", text: "Switched model to tc-opus" }],
      [
        "compaction",
        {
          type: "compaction",
          text: "The user asked to fix a flaky date parser test; invalid dates now return null.",
        },
      ],
      ["error", { type: "text", text: "Upstream overloaded" }],
    ]);
  });

  it("nests subagents by the subagent tool call's metadata.sessionID", () => {
    expect(trace.subagents).toHaveLength(1);
    const child = trace.subagents[0]!;
    expect(child.id).toBe("ses_7f00aa02child");
    expect(child.parent_tool_call_id).toBe("call_sub_1");
    expect(child.agent_type).toBe("explore");
    expect(child.models).toEqual(["tc-haiku"]);
    expect(child.messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Find other callers of parseDate." }],
    });
    // A grandchild without a linking call still nests, unlinked.
    expect(child.subagents.map((s) => [s.id, s.parent_tool_call_id, s.agent_type])).toEqual([
      ["ses_7f00aa03grand", null, "general"],
    ]);
    expect(JSON.stringify(trace)).not.toContain("Orphan child");
  });

  it("rebases message times to offsets from the session start", () => {
    expect(trace.messages[0]?.t).toBe(1000);
    expect(trace.stats.duration_ms).toBe(1764547441000 - 1764547201000);
  });
});

describe("revert fixture", () => {
  const { trace, projectRoot } = convertSession(load("revert"));

  it("hides the reverted message and everything after it", () => {
    expect(JSON.stringify(trace)).not.toContain("reverted");
  });

  it("falls back to the first prompt line when the title is a placeholder", () => {
    expect(trace.title).toBe("Summarize https://example.com/changelog for me.");
    expect(projectRoot).toBe("/srv/work/widgets");
  });

  it("omits images (user files and tool output) and labels other files", () => {
    const tool = trace.messages.find((m) => m.role === "tool" && m.name === "webfetch");
    expect(tool?.role === "tool" && tool.content).toEqual([
      { type: "text", text: "# Changelog\n- 2.0: new widgets" },
      { type: "image", omitted: true, mime: "image/png" },
      { type: "text", text: "[file: report.pdf]" },
    ]);
    expect(trace.messages[1]).toMatchObject({
      role: "user",
      content: [{ type: "text" }, { type: "image", omitted: true, mime: "image/jpeg" }],
    });
  });

  it("emits a mode change for an agent switch and an error for a failed compaction", () => {
    const events = trace.messages.filter((m) => m.role === "event");
    expect(events.map((e) => (e.role === "event" ? e.event : null))).toEqual([
      "mode_change",
      "error",
    ]);
  });
});

describe("helpers", () => {
  it("recognizes OpenCode's placeholder titles", () => {
    expect(isPlaceholderTitle(undefined)).toBe(true);
    expect(isPlaceholderTitle("  ")).toBe(true);
    expect(isPlaceholderTitle("New session - 2026-01-01T00:00:00.000Z")).toBe(true);
    expect(isPlaceholderTitle("Child session - 2026-01-01T00:00:00.000Z")).toBe(true);
    expect(isPlaceholderTitle("New session")).toBe(true);
    expect(isPlaceholderTitle("New session handling in the TUI")).toBe(false);
  });

  it("maps V2 and legacy tool names", () => {
    const kind = (name: string) => toolKind(name, TRACES_CODE_TOOL_KINDS);
    expect(kind("shell")).toBe("shell");
    expect(kind("bash")).toBe("shell");
    expect(kind("patch")).toBe("edit");
    expect(kind("webfetch")).toBe("web");
    expect(kind("subagent")).toBe("subagent");
    expect(kind("opencode_read_mcp_resource")).toBe("mcp");
    expect(kind("mcp__github__search")).toBe("mcp");
    expect(kind("generate_image")).toBe("other");
  });

  it("parses tool arguments from objects, JSON strings and partial input", () => {
    expect(v2ToolArguments({ a: 1 })).toEqual({ a: 1 });
    expect(v2ToolArguments('{"a":1}')).toEqual({ a: 1 });
    expect(v2ToolArguments('{"a":')).toEqual({ input: '{"a":' });
    expect(v2ToolArguments("")).toEqual({});
    expect(v2ToolArguments(undefined)).toEqual({});
  });

  it("keeps usage null when V2 reports nothing", () => {
    expect(v2Usage(undefined, undefined)).toBeNull();
    expect(v2Usage(undefined, 0.5)?.cost_usd).toBe(0.5);
  });
});
