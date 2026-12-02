import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CLAUDE_TOOL_KINDS, classifyClaudeUserText } from "../src/adapters/claude-code.js";
import {
  adapters,
  type ParseResult,
  parseSession,
  type SessionRef,
  summarizeSession,
} from "../src/index.js";
import { toolKind } from "../src/util/tools.js";
import { allText, discover, expectGolden, expectValid, stageFixture, texts } from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";

describe("claude-code adapter", () => {
  let root: string;
  let tmp: string;
  let refs: SessionRef[];
  let result: ParseResult;

  beforeAll(async () => {
    ({ root, tmp } = await stageFixture("claude-code", "claude"));
    refs = await discover({ home: tmp, env: { CLAUDE_CONFIG_DIR: root }, agents: ["claude-code"] });
    result = await parseSession(refs.find((r) => r.sessionId === SID)!);
  });

  it("discovers sessions under CLAUDE_CONFIG_DIR with cwd from the header", () => {
    expect(refs.map((r) => r.sessionId).sort()).toEqual([
      SID,
      "22222222-2222-4222-8222-222222222222",
    ]);
    const ref = refs.find((r) => r.sessionId === SID)!;
    expect(ref.projectPath).toBe("/workspace/demo");
    expect(ref.agent).toBe("claude-code");
  });

  it("finds nothing without the override (home has no ~/.claude)", async () => {
    expect(await discover({ home: tmp, env: {}, agents: ["claude-code"] })).toEqual([]);
  });

  it("produces a valid canonical trace matching the golden file", async () => {
    expectValid(result.trace);
    expect(result.sessionKey).toBe(`claude-code:${SID}`);
    expect(result.projectRoot).toBe("/workspace/demo");
    await expectGolden(result.trace, "claude-code");
  });

  it("selects the active branch and drops internal/synthetic records", () => {
    const all = allText(result.trace.messages);
    for (const banned of [
      "ABANDONED",
      "SYSTEM PROMPT",
      "No response requested",
      "local-command",
      "deferred_tools",
    ]) {
      expect(all).not.toContain(banned);
    }
    const users = result.trace.messages.filter((m) => m.role === "user");
    expect(users.map((m) => texts(m)[0])).toEqual([
      "Fix the flaky retry test in src/http.ts\nIt fails about 1 in 10 runs.",
      "Use an Explore agent to find other retry callers",
      "/review src/http.ts",
      "Here is a screenshot of the failure",
      "Also add a regression test",
    ]);
    expect(users[3]!.content[1]).toEqual({ type: "image", omitted: true, mime: "image/png" });
  });

  it("merges streamed lines by message.id and counts usage once", () => {
    const first = result.trace.messages.find((m) => m.role === "assistant");
    expect(first?.role).toBe("assistant");
    if (first?.role !== "assistant") return;
    expect(first.content.map((p) => p.type)).toEqual([
      "reasoning",
      "text",
      "tool_call",
      "tool_call",
    ]);
    expect(first.content[0]).toEqual({
      type: "reasoning",
      form: "summary",
      text: "The retry loop probably races with the timer.",
    });
    expect(first.usage).toEqual({
      input_tokens: 10,
      output_tokens: 80,
      cache_read_tokens: 100,
      cache_write_tokens: 20,
      reasoning_tokens: 12,
      cost_usd: null,
      estimated_cost_usd: null,
    });
    // Totals: 4 top-level messages + 2 subagent messages, each counted once.
    expect(result.trace.usage).toEqual({
      input_tokens: 245,
      output_tokens: 200,
      cache_read_tokens: 1300,
      cache_write_tokens: 30,
      reasoning_tokens: 12,
      cost_usd: null,
      estimated_cost_usd: null,
    });
  });

  it("pairs tool results (including sibling-branch parallel results) and maps kinds", () => {
    const tools = result.trace.messages.filter((m) => m.role === "tool");
    expect(
      tools.map((m) => (m.role === "tool" ? [m.tool_call_id, m.name, m.is_error] : null)),
    ).toEqual([
      ["toolu_1", "Bash", true],
      ["toolu_2", "Read", false],
      ["toolu_3", "Agent", false],
      ["toolu_4", "Edit", false],
    ]);
    expect(result.trace.tools).toEqual([
      { name: "Bash", kind: "shell" },
      { name: "Read", kind: "read" },
      { name: "Agent", kind: "subagent" },
      { name: "Edit", kind: "edit" },
      { name: "Grep", kind: "search" },
    ]);
    // Large output is pulled in from <session>/tool-results/.
    expect(texts(tools[2])).toEqual(["src/a.ts:12: retry()\nsrc/b.ts:40: retry()\n"]);
  });

  it("emits compaction and interruption events", () => {
    const events = result.trace.messages.filter((m) => m.role === "event");
    expect(events.map((m) => (m.role === "event" ? m.event : null))).toEqual([
      "compaction",
      "interrupted",
    ]);
    expect(texts(events[0])[0]).toMatch(/^This session is being continued/);
  });

  it("nests the subagent under the spawning tool call", () => {
    expect(result.trace.subagents).toHaveLength(1);
    const sub = result.trace.subagents[0]!;
    expect(sub).toMatchObject({
      id: "abc123",
      parent_tool_call_id: "toolu_3",
      agent_type: "Explore",
      models: ["claude-haiku-4-5"],
    });
    expect(sub.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(sub.usage?.input_tokens).toBe(220);
  });

  it("records time offsets, duration, day-precision start and title", () => {
    expect(result.trace.messages[0]!.t).toBe(0);
    expect(result.trace.stats.duration_ms).toBe(80_000);
    expect(result.trace.started_at).toBe("2026-11-20");
    expect(result.trace.title).toBe("Fix flaky retry");
    expect(result.trace.source).toEqual({
      agent: "claude-code",
      agent_version: "2.1.0",
      parser_version: "parsers@0.1.0",
    });
  });

  it("reports unknown records and malformed lines as warnings", () => {
    expect(result.warnings).toContain("unknown-record: claude-code type 'mystery-record'");
    expect(result.warnings.some((w) => w.startsWith("malformed-line"))).toBe(true);
  });

  it("summarizes cheaply", async () => {
    const s = await summarizeSession(refs.find((r) => r.sessionId === SID)!);
    expect(s.title).toBe("Fix flaky retry");
    expect(s.model).toBe("claude-opus-4-5");
    expect(s.startedAt).toBe("2026-11-20T10:00:00.000Z");
    expect(s.totalTokens).toBeGreaterThan(0);
  });

  it("lists every other working directory, subagents included, as extra roots", async () => {
    expect(result.extraRoots).toEqual([]);
    const staged = await stageFixture("claude-code", "claude");
    const dir = join(staged.root, "projects", "-workspace-demo");
    const main = join(dir, `${SID}.jsonl`);
    const lines = (await readFile(main, "utf8")).split("\n");
    // The session moves into a worktree halfway through (and back, which adds nothing).
    const moved = lines.map((l, i) =>
      i >= 20 && i < 30
        ? l.replaceAll('"cwd":"/workspace/demo"', '"cwd":"/Users/x/.t3/worktrees/demo/t3-1/"')
        : l,
    );
    await writeFile(main, moved.join("\n"));
    const subFile = join(dir, SID, "subagents", "agent-abc123.jsonl");
    await writeFile(
      subFile,
      (await readFile(subFile, "utf8")).replaceAll(
        '"cwd":"/workspace/demo"',
        '"cwd":"/srv/clientco/demo"',
      ),
    );
    const ref = (
      await discover({
        home: staged.tmp,
        env: { CLAUDE_CONFIG_DIR: staged.root },
        agents: ["claude-code"],
      })
    ).find((r) => r.sessionId === SID)!;
    const r = await parseSession(ref);
    expect(r.projectRoot).toBe("/workspace/demo");
    expect(r.extraRoots).toEqual(["/Users/x/.t3/worktrees/demo/t3-1", "/srv/clientco/demo"]);
  });

  it("tolerates a file that is still being written", async () => {
    const ref = refs.find((r) => r.sessionId === SID)!;
    const copy = join(root, "projects", "-workspace-demo", "partial.jsonl");
    await writeFile(copy, await readFile(ref.path, "utf8"));
    await appendFile(
      copy,
      '{"parentUuid":"e1","type":"assistant","message":{"id":"msg_5","content":[{"type":"te',
    );
    const r = await adapters["claude-code"].parse({ ...ref, path: copy, sessionId: "partial" });
    expectValid(r.trace);
    expect(r.warnings.some((w) => w.startsWith("partial-line"))).toBe(true);
  });
});

describe("claude-code helpers", () => {
  it("classifies harness text vs user prompts", () => {
    expect(classifyClaudeUserText("<system-reminder>x</system-reminder>")).toBeNull();
    expect(classifyClaudeUserText("[Request interrupted by user for tool use]")?.kind).toBe(
      "event",
    );
    expect(classifyClaudeUserText("<bash-input>ls</bash-input>")).toEqual({
      kind: "user",
      text: "! ls",
    });
    expect(classifyClaudeUserText("hello")).toEqual({ kind: "user", text: "hello" });
  });

  it("maps tool kinds", () => {
    const cases: [string, string][] = [
      ["Bash", "shell"],
      ["Read", "read"],
      ["Write", "write"],
      ["MultiEdit", "edit"],
      ["Glob", "search"],
      ["WebFetch", "web"],
      ["Task", "subagent"],
      ["TodoWrite", "todo"],
      ["AskUserQuestion", "ask_user"],
      ["mcp__github__create_issue", "mcp"],
      ["ExitPlanMode", "other"],
    ];
    for (const [name, kind] of cases) expect(toolKind(name, CLAUDE_TOOL_KINDS)).toBe(kind);
  });
});
