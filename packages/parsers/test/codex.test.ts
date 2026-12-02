import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CODEX_TOOL_KINDS, classifyCodexUserText, codexUsage } from "../src/adapters/codex.js";
import {
  adapters,
  type ParseResult,
  parseSession,
  type SessionRef,
  summarizeSession,
} from "../src/index.js";
import { toolKind } from "../src/util/tools.js";
import { allText, discover, expectGolden, expectValid, stageFixture, texts } from "./helpers.js";

const P = "019a0000-0000-7000-8000-00000000000a";
const C = "019a0000-0000-7000-8000-00000000000c";
const G = "019a0000-0000-7000-8000-00000000000d";
const A = "0199ffff-0000-7000-8000-000000000001";

describe("codex adapter", () => {
  let root: string;
  let tmp: string;
  let refs: SessionRef[];
  let result: ParseResult;

  beforeAll(async () => {
    ({ root, tmp } = await stageFixture("codex", "codex-home"));
    refs = await discover({ home: tmp, env: { CODEX_HOME: root }, agents: ["codex"] });
    result = await parseSession(refs.find((r) => r.sessionId === P)!);
  });

  it("discovers sessions and archived sessions, hiding subagent rollouts", () => {
    expect(refs.map((r) => r.sessionId).sort()).toEqual([A, P]);
    const ref = refs.find((r) => r.sessionId === P)!;
    expect(ref.projectPath).toBe("/workspace/app");
    // The newest segment of the paginated thread is the session's path.
    expect(ref.path).toMatch(/_019a0000-0000-7000-8000-00000000000b\.jsonl$/);
  });

  it("produces a valid trace matching the golden file", async () => {
    expectValid(result.trace);
    expect(result.projectRoot).toBe("/workspace/app");
    expect(result.trace.source.agent_version).toBe("0.170.0");
    await expectGolden(result.trace, "codex");
  });

  it("drops developer/harness messages and the vendor prompt", () => {
    const all = allText(result.trace.messages);
    for (const banned of [
      "VENDOR",
      "AGENTS.md",
      "environment_context",
      "permissions",
      "turn_aborted",
      "ROLLED BACK",
    ])
      expect(all).not.toContain(banned);
    const users = result.trace.messages.filter((m) => m.role === "user");
    expect(users.map((m) => texts(m)[0])).toEqual([
      "Fix the failing date test",
      "Now refactor the parser",
      "Update the changelog instead",
    ]);
    expect(users[0]!.content[1]).toEqual({ type: "image", omitted: true, mime: "image/jpeg" });
  });

  it("builds tool calls from response items and pairs outputs by call_id", () => {
    const calls = result.trace.messages.flatMap((m) =>
      m.role === "assistant" ? m.content.filter((p) => p.type === "tool_call") : [],
    );
    expect(calls.map((c) => (c.type === "tool_call" ? [c.id, c.name, c.kind] : null))).toEqual([
      ["call_1", "exec_command", "shell"],
      ["call_2", "apply_patch", "edit"],
      ["call_3", "collaboration.spawn_agent", "subagent"],
    ]);
    expect(calls[0]).toMatchObject({ arguments: { cmd: "pnpm test", workdir: "/workspace/app" } });
    expect(calls[1]).toMatchObject({
      arguments: { input: expect.stringContaining("*** Update File: src/date.ts") },
    });
    const tools = result.trace.messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => (m.role === "tool" ? m.tool_call_id : null))).toEqual([
      "call_1",
      "call_2",
      "call_3",
    ]);
    expect(result.trace.stats.languages).toEqual(["typescript"]);
  });

  it("keeps reasoning summaries only and normalizes usage (input excludes cached)", () => {
    const first = result.trace.messages.find((m) => m.role === "assistant");
    if (first?.role !== "assistant") throw new Error("no assistant");
    expect(first.content[0]).toEqual({
      type: "reasoning",
      form: "summary",
      text: "**Inspecting tests**\n\nRun the suite first.",
    });
    expect(first.model).toBe("gpt-5-codex");
    expect(first.usage).toEqual({
      input_tokens: 200,
      output_tokens: 50,
      cache_read_tokens: 800,
      cache_write_tokens: 0,
      reasoning_tokens: 20,
      cost_usd: null,
      estimated_cost_usd: null,
    });
    expect(allText(result.trace.messages)).not.toContain("ENCRYPTED");
  });

  it("emits model change, interruption and compaction events", () => {
    const events = result.trace.messages.filter((m) => m.role === "event");
    expect(events.map((m) => (m.role === "event" ? [m.event, texts(m)[0]] : null))).toEqual([
      ["model_change", "gpt-5.1-codex"],
      ["interrupted", "Turn aborted"],
      ["compaction", "Summary: fixed date test; refactor was interrupted."],
    ]);
  });

  it("nests subagent rollouts (zstd child linked via spawn_agent; guardian unlinked)", () => {
    expect(result.trace.subagents.map((s) => [s.id, s.parent_tool_call_id, s.agent_type])).toEqual([
      [C, "call_3", "verifier"],
      [G, null, "guardian"],
    ]);
    const child = result.trace.subagents[0]!;
    expect(child.models).toEqual(["gpt-5-codex-mini"]);
    expect(texts(child.messages[0])).toEqual(["Run the full test suite"]);
    // Duplicate token_count emissions are counted once.
    const usage = child.messages.flatMap((m) => (m.role === "assistant" ? [m.usage] : []));
    expect(usage.map((u) => [u?.input_tokens, u?.cache_read_tokens, u?.output_tokens])).toEqual([
      [300, 0, 10],
      [100, 300, 10],
    ]);
  });

  it("reports unknown records and malformed lines", () => {
    expect(result.warnings).toContain("unknown-record: codex type 'mystery_record'");
    expect(result.warnings.some((w) => w.startsWith("malformed-line"))).toBe(true);
  });

  it("parses an archived legacy session using token_count totals", async () => {
    const r = await parseSession(refs.find((x) => x.sessionId === A)!);
    expectValid(r.trace);
    expect(r.trace.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(r.trace.usage).toMatchObject({
      input_tokens: 150,
      cache_read_tokens: 50,
      output_tokens: 10,
    });
  });

  it("summarizes", async () => {
    const s = await summarizeSession(refs.find((r) => r.sessionId === A)!);
    expect(s).toMatchObject({ title: "What does main.go do?", model: "gpt-5", messageCount: 2 });
  });

  it("parses without discovery extras and tolerates a truncated zstd file", async () => {
    const ref = refs.find((r) => r.sessionId === P)!;
    const r = await adapters.codex.parse({ ...ref, extra: undefined });
    expect(r.trace.subagents).toHaveLength(2);
    const zst = join(
      root,
      "sessions",
      "2026",
      "11",
      "20",
      `rollout-2026-11-20T10-00-10-${C}.jsonl.zst`,
    );
    const bytes = await readFile(zst);
    await writeFile(zst, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const r2 = await adapters.codex.parse(ref);
    expectValid(r2.trace);
    expect(r2.warnings.some((w) => w.startsWith("partial-file"))).toBe(true);
    expect(r2.trace.messages.length).toBe(result.trace.messages.length);
  });
});

describe("codex agent version", () => {
  it("keeps cli_version only when it looks like a version", async () => {
    const { root, tmp } = await stageFixture("codex", "codex-home");
    const file = join(root, "archived_sessions", `rollout-2026-10-01T09-00-00-${A}.jsonl`);
    const parseWith = async (version: string) => {
      const raw = await readFile(file, "utf8");
      await writeFile(file, raw.replace(/"cli_version":"[^"]*"/, `"cli_version":"${version}"`));
      const found = await discover({ home: tmp, env: { CODEX_HOME: root }, agents: ["codex"] });
      return (await parseSession(found.find((r) => r.sessionId === A)!)).trace.source.agent_version;
    };
    expect(await parseWith("0.161.0-alpha.2")).toBe("0.161.0-alpha.2");
    expect(await parseWith("0.161.0 built by jdoe on jdoe-laptop.corp")).toBeNull();
    expect(await parseWith(`1.2.3-${"x".repeat(40)}`)).toBeNull();
  });
});

describe("codex working directories", () => {
  it("lists turn_context directories other than the session's as extra roots", async () => {
    const { root, tmp } = await stageFixture("codex", "codex-home");
    const file = join(root, "archived_sessions", `rollout-2026-10-01T09-00-00-${A}.jsonl`);
    const raw = await readFile(file, "utf8");
    const turn = raw.split("\n")[1]!;
    await writeFile(
      file,
      raw.replace(turn, `${turn}\n${turn.replace("/workspace/old", "/srv/clientco/app")}`),
    );
    const found = await discover({ home: tmp, env: { CODEX_HOME: root }, agents: ["codex"] });
    const r = await parseSession(found.find((x) => x.sessionId === A)!);
    expect(r.projectRoot).toBe("/workspace/old");
    expect(r.extraRoots).toEqual(["/srv/clientco/app"]);
  });

  it("has no extra roots when every record names the session directory", async () => {
    const { root, tmp } = await stageFixture("codex", "codex-home");
    const found = await discover({ home: tmp, env: { CODEX_HOME: root }, agents: ["codex"] });
    expect((await parseSession(found.find((x) => x.sessionId === P)!)).extraRoots).toEqual([]);
  });
});

describe("codex helpers", () => {
  it("classifies harness context", () => {
    expect(
      classifyCodexUserText("<environment_context>\n<cwd>/x</cwd>\n</environment_context>"),
    ).toBeNull();
    expect(
      classifyCodexUserText("# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>..</INSTRUCTIONS>"),
    ).toBeNull();
    expect(
      classifyCodexUserText(
        "<realtime_delegation><input>Open the app</input><transcript_delta>x</transcript_delta></realtime_delegation>",
      ),
    ).toBe("Open the app");
    expect(classifyCodexUserText("<image name=[Image #1]>")).toBeNull();
    expect(classifyCodexUserText("fix <b>this</b>")).toBe("fix <b>this</b>");
  });

  it("normalizes usage", () => {
    expect(
      codexUsage({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 }),
    ).toMatchObject({
      input_tokens: 6,
      cache_read_tokens: 4,
      output_tokens: 3,
      reasoning_tokens: null,
    });
  });

  it("maps tool kinds", () => {
    expect(toolKind("exec", CODEX_TOOL_KINDS)).toBe("shell");
    expect(toolKind("update_plan", CODEX_TOOL_KINDS)).toBe("todo");
    expect(toolKind("request_user_input", CODEX_TOOL_KINDS)).toBe("ask_user");
    expect(toolKind("mcp__node_repl__js", CODEX_TOOL_KINDS)).toBe("mcp");
  });
});
