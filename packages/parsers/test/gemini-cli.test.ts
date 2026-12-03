import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GEMINI_TOOL_KINDS, geminiUsage, replayGemini } from "../src/adapters/gemini-cli.js";
import { type ParseResult, parseSession, type SessionRef, summarizeSession } from "../src/index.js";
import { toolKind } from "../src/util/tools.js";
import { Warnings } from "../src/util/warnings.js";
import { allText, discover, expectGolden, expectValid, stageFixture, texts } from "./helpers.js";

const MAIN = "5e550000-aaaa-4bbb-8ccc-000000000001";
const CHILD = "5e550000-aaaa-4bbb-8ccc-0000000000c1";
const LEGACY = "5e550000-aaaa-4bbb-8ccc-0000000000ff";

describe("gemini-cli adapter", () => {
  let tmp: string;
  let refs: SessionRef[];
  let result: ParseResult;

  beforeAll(async () => {
    ({ tmp } = await stageFixture("gemini-cli", "gemini-home/.gemini"));
    refs = await discover({
      home: tmp,
      env: { GEMINI_CLI_HOME: `${tmp}/gemini-home` },
      agents: ["gemini-cli"],
    });
    result = await parseSession(refs.find((r) => r.sessionId === MAIN)!);
  });

  it("discovers JSONL and legacy JSON sessions under GEMINI_CLI_HOME, hiding subagents", () => {
    expect(refs.map((r) => r.sessionId).sort()).toEqual([MAIN, LEGACY]);
    expect(refs.every((r) => r.projectPath === "/workspace/gem")).toBe(true);
  });

  it("finds nothing without the override", async () => {
    expect(await discover({ home: tmp, env: {}, agents: ["gemini-cli"] })).toEqual([]);
  });

  it("produces a valid trace matching the golden file", async () => {
    expectValid(result.trace);
    expect(result.sessionKey).toBe(`gemini-cli:${MAIN}`);
    expect(result.projectRoot).toBe("/workspace/gem");
    await expectGolden(result.trace, "gemini-cli");
  });

  it("replays upserts, patches, rewinds and removals", () => {
    const all = allText(result.trace.messages);
    for (const banned of ["DRAFT ANSWER", "REWOUND", "TEMP WARNING", "FILE BODY"])
      expect(all).not.toContain(banned);
    const users = result.trace.messages.filter((m) => m.role === "user");
    // displayContent (what the user typed) wins over the expanded prompt.
    expect(users.map((m) => texts(m)[0])).toEqual(["Explain @src/server.ts", "Add a /ready route"]);
  });

  it("applies $patch tool results and flags failed calls", () => {
    const tools = result.trace.messages.filter((m) => m.role === "tool");
    expect(
      tools.map((m) => (m.role === "tool" ? [m.tool_call_id, m.name, m.is_error] : null)),
    ).toEqual([
      ["read_file-1", "read_file", false],
      ["agent-1", "codebase_investigator", false],
      ["shell-1", "run_shell_command", true],
    ]);
    expect(texts(tools[0])).toEqual(["export const app = express();"]);
    expect(Object.fromEntries(result.trace.tools.map((t) => [t.name, t.kind]))).toEqual({
      read_file: "read",
      codebase_investigator: "subagent",
      run_shell_command: "shell",
    });
  });

  it("keeps thoughts as reasoning summaries and normalizes usage", () => {
    const first = result.trace.messages.find((m) => m.role === "assistant");
    if (first?.role !== "assistant") throw new Error("no assistant");
    expect(first.content[0]).toMatchObject({ type: "reasoning", form: "summary" });
    expect(first.usage).toEqual({
      input_tokens: 405,
      output_tokens: 70,
      cache_read_tokens: 600,
      cache_write_tokens: null,
      reasoning_tokens: 30,
      cost_usd: null,
      estimated_cost_usd: null,
    });
  });

  it("emits info events", () => {
    const events = result.trace.messages.filter((m) => m.role === "event");
    expect(events.map((m) => (m.role === "event" ? [m.event, texts(m)[0]] : null))).toEqual([
      ["info", "Switched to fallback model gemini-2.5-flash"],
    ]);
  });

  it("nests the subagent chat under the agent tool call", () => {
    expect(result.trace.subagents.map((s) => [s.id, s.parent_tool_call_id])).toEqual([
      [CHILD, "agent-1"],
    ]);
    expect(result.trace.subagents[0]!.models).toEqual(["gemini-2.5-flash"]);
  });

  it("reports malformed lines and unknown records", () => {
    expect(result.warnings.some((w) => w.startsWith("malformed-line"))).toBe(true);
    expect(result.warnings.some((w) => w.startsWith("unknown-record"))).toBe(true);
  });

  it("parses legacy single-JSON sessions", async () => {
    const r = await parseSession(refs.find((x) => x.sessionId === LEGACY)!);
    expectValid(r.trace);
    expect(r.trace.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(r.trace.models).toEqual(["gemini-2.5-pro"]);
  });

  it("lists the workspace's other directories as extra roots", async () => {
    expect(result.extraRoots).toEqual([]);
    const staged = await stageFixture("gemini-cli", "gemini-home/.gemini");
    const file = join(
      staged.root,
      "tmp",
      "a1b2c3",
      "chats",
      "session-2026-11-20T11-00-5e550000.jsonl",
    );
    const lines = (await readFile(file, "utf8")).split("\n");
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    header.directories = ["/workspace/gem", "/Users/x/clientco/api/", "/srv/shared", 7];
    lines[0] = JSON.stringify(header);
    await writeFile(file, lines.join("\n"));
    const ref = (
      await discover({
        home: staged.tmp,
        env: { GEMINI_CLI_HOME: `${staged.tmp}/gemini-home` },
        agents: ["gemini-cli"],
      })
    ).find((r) => r.sessionId === MAIN)!;
    const r = await parseSession(ref);
    expect(r.projectRoot).toBe("/workspace/gem");
    expect(r.extraRoots).toEqual(["/Users/x/clientco/api", "/srv/shared"]);
  });

  it("summarizes", async () => {
    const s = await summarizeSession(refs.find((r) => r.sessionId === MAIN)!);
    expect(s).toMatchObject({
      title: "Explain @src/server.ts",
      startedAt: "2026-11-20T11:00:00.000Z",
    });
  });
});

describe("gemini-cli helpers", () => {
  it("rewinds to an unknown id by clearing history", () => {
    const w = new Warnings();
    const state = replayGemini(
      [
        { sessionId: "s" },
        { id: "a", type: "user", content: "one" },
        { id: "b", type: "user", content: "two" },
        { $patch: { orderIds: ["a"] } },
        { $rewindTo: "zzz" },
        { id: "c", type: "user", content: "three" },
      ],
      w,
    );
    expect(state.messages.map((m) => m.id)).toEqual(["c"]);
  });

  it("moves listed ids last on orderIds", () => {
    const state = replayGemini(
      [
        { id: "a", type: "user", content: "one" },
        { id: "b", type: "user", content: "two" },
        { id: "c", type: "user", content: "three" },
        { $patch: { orderIds: ["a"] } },
      ],
      new Warnings(),
    );
    expect(state.messages.map((m) => m.id)).toEqual(["b", "c", "a"]);
  });

  it("normalizes usage and maps kinds", () => {
    expect(geminiUsage({ input: 100, cached: 40, output: 10, thoughts: 5, tool: 3 })).toMatchObject(
      { input_tokens: 63, cache_read_tokens: 40, output_tokens: 15, reasoning_tokens: 5 },
    );
    expect(toolKind("replace", GEMINI_TOOL_KINDS)).toBe("edit");
    expect(toolKind("google_web_search", GEMINI_TOOL_KINDS)).toBe("web");
    expect(toolKind("write_todos", GEMINI_TOOL_KINDS)).toBe("todo");
  });
});
