import { cp, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { OPENCODE_TOOL_KINDS, opencodeUsage } from "../src/adapters/opencode.js";
import { type ParseResult, parseSession, type SessionRef, summarizeSession } from "../src/index.js";
import { toolKind } from "../src/util/tools.js";
import {
  allText,
  discover,
  expectGolden,
  expectValid,
  FIXTURES,
  tempDir,
  texts,
} from "./helpers.js";

// DDL mirrors OpenCode's drizzle schema (session/message/part plus the newer, still-empty
// session_message table). Foreign keys to `project` are omitted; SQLite does not enforce them by default.
const DDL = `
CREATE TABLE session (
  id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, slug text NOT NULL,
  directory text NOT NULL, path text, title text NOT NULL, version text NOT NULL, share_url text,
  summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, metadata text,
  cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
  tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
  tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text,
  time_created integer NOT NULL, time_updated integer NOT NULL, time_compacting integer, time_archived integer
);
CREATE INDEX session_parent_idx ON session (parent_id);
CREATE TABLE message (
  id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
CREATE TABLE part (
  id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL,
  time_updated integer NOT NULL, data text NOT NULL,
  FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE
);
CREATE INDEX part_message_id_id_idx ON part (message_id, id);
CREATE INDEX part_session_idx ON part (session_id);
CREATE TABLE session_message (
  id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
);
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
`;

type Row = Record<string, string | number | null>;

async function buildDb(path: string, opts: { withV2Rows: boolean }): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const fixture = JSON.parse(
    await readFile(join(FIXTURES, "opencode", "db.json"), "utf8"),
  ) as Record<string, Row[]>;
  const db = new DatabaseSync(path);
  db.exec(DDL);
  for (const table of ["session", "message", "part", "session_message"]) {
    if (table === "session_message" && !opts.withV2Rows) continue;
    for (const row of fixture[table] ?? []) {
      const r: Row = { time_updated: row.time_created ?? 0, ...row };
      const cols = Object.keys(r);
      db.prepare(
        `insert into ${table} (${cols.join(",")}) values (${cols.map(() => "?").join(",")})`,
      ).run(...cols.map((c) => r[c] ?? null));
    }
  }
  db.close();
}

describe("opencode adapter", () => {
  let tmp: string;
  let refs: SessionRef[];
  let result: ParseResult;

  beforeAll(async () => {
    tmp = await tempDir();
    const dataDir = join(tmp, "xdg", "opencode");
    await mkdir(dataDir, { recursive: true });
    await cp(join(FIXTURES, "opencode", "legacy", "storage"), join(dataDir, "storage"), {
      recursive: true,
    });
    await buildDb(join(dataDir, "opencode.db"), { withV2Rows: true });
    refs = await discover({
      home: tmp,
      env: { XDG_DATA_HOME: join(tmp, "xdg") },
      agents: ["opencode"],
    });
    result = await parseSession(refs.find((r) => r.sessionId === "ses_main")!);
  });

  it("discovers SQLite and legacy sessions via XDG_DATA_HOME, hiding child sessions", () => {
    expect(refs.map((r) => r.sessionId).sort()).toEqual(["ses_legacy", "ses_main", "ses_other"]);
    expect(refs.find((r) => r.sessionId === "ses_main")?.projectPath).toBe("/workspace/oc");
  });

  it("discovers a database given by OPENCODE_DB", async () => {
    const db = join(tmp, "custom.db");
    await buildDb(db, { withV2Rows: false });
    const r = await discover({ home: tmp, env: { OPENCODE_DB: db }, agents: ["opencode"] });
    expect(r.map((x) => x.sessionId).sort()).toEqual(["ses_main", "ses_other"]);
    const parsed = await parseSession(r.find((x) => x.sessionId === "ses_main")!);
    expect(parsed.warnings.some((w) => w.startsWith("opencode-schema-v2"))).toBe(false);
  });

  it("produces a valid trace matching the golden file", async () => {
    expectValid(result.trace);
    expect(result.sessionKey).toBe("opencode:ses_main");
    expect(result.projectRoot).toBe("/workspace/oc");
    expect(result.trace.source.agent_version).toBe("1.19.6");
    expect(result.trace.title).toBe("Signup validation");
    await expectGolden(result.trace, "opencode");
  });

  it("drops reverted and synthetic content", () => {
    const all = allText(result.trace.messages);
    for (const banned of ["REVERTED", "SYNTHETIC CONTEXT"]) expect(all).not.toContain(banned);
    const users = result.trace.messages.filter((m) => m.role === "user");
    expect(users.map((m) => texts(m)[0])).toEqual([
      "Add input validation to the signup form",
      "Also handle an empty email",
    ]);
  });

  it("splits multi-step assistant messages and attributes usage per step", () => {
    const seq = result.trace.messages.map((m) =>
      m.role === "tool" ? `tool:${m.tool_call_id}` : m.role,
    );
    expect(seq.slice(0, 9)).toEqual([
      "user",
      "assistant",
      "tool:call_r1",
      "tool:call_t1",
      "assistant",
      "tool:call_e1",
      "assistant",
      "tool:call_b1",
      "assistant",
    ]);
    const usage = result.trace.messages.flatMap((m) =>
      m.role === "assistant" && m.usage ? [m.usage] : [],
    );
    // msg_002 is a single step (message tokens; output includes reasoning).
    expect(usage[0]).toMatchObject({
      input_tokens: 50,
      output_tokens: 40,
      reasoning_tokens: 10,
      cache_read_tokens: 500,
      cache_write_tokens: 20,
    });
    const msg3 = usage.slice(1, 4).reduce((a, u) => a + (u.input_tokens ?? 0), 0);
    expect(msg3).toBe(90);
  });

  it("pairs tool results, flags errors and maps kinds", () => {
    const bash = result.trace.messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_b1",
    );
    expect(bash?.role === "tool" && bash.is_error).toBe(true);
    const kinds = Object.fromEntries(result.trace.tools.map((t) => [t.name, t.kind]));
    expect(kinds).toMatchObject({ read: "read", task: "subagent", edit: "edit", bash: "shell" });
  });

  it("emits compaction and interruption events", () => {
    const events = result.trace.messages.filter((m) => m.role === "event");
    expect(events.map((m) => (m.role === "event" ? [m.event, texts(m)[0]] : null))).toEqual([
      ["compaction", "Summary: added validation to Signup.tsx."],
      ["interrupted", "The operation was aborted."],
    ]);
  });

  it("nests the child session under the task tool call", () => {
    expect(result.trace.subagents.map((s) => [s.id, s.parent_tool_call_id, s.agent_type])).toEqual([
      ["ses_child", "call_t1", "explore"],
    ]);
    const sub = result.trace.subagents[0]!;
    expect(sub.models).toEqual(["claude-haiku-4-5"]);
    expect(texts(sub.messages[0])).toEqual(["Find the signup form"]);
  });

  it("warns about v2 tables and unknown parts", () => {
    expect(result.warnings.some((w) => w.startsWith("opencode-schema-v2"))).toBe(true);
    expect(
      result.warnings.some((w) => w.startsWith("unknown-content") && w.includes("mystery-part")),
    ).toBe(true);
  });

  it("summarizes", async () => {
    const s = await summarizeSession(refs.find((r) => r.sessionId === "ses_main")!);
    expect(s).toMatchObject({ title: "Signup validation", model: "claude-sonnet-4-5" });
  });

  it("parses legacy JSON storage sessions", async () => {
    const r = await parseSession(refs.find((x) => x.sessionId === "ses_legacy")!);
    expectValid(r.trace);
    expect(r.projectRoot).toBe("/workspace/legacy");
    expect(r.trace.messages.map((m) => m.role)).toContain("assistant");
  });

  it("normalizes usage and maps tool kinds", () => {
    expect(
      opencodeUsage({ input: 5, output: 3, reasoning: 2, cache: { read: 7, write: 1 } }, 0.5),
    ).toEqual({
      input_tokens: 5,
      output_tokens: 5,
      cache_read_tokens: 7,
      cache_write_tokens: 1,
      reasoning_tokens: 2,
      cost_usd: 0.5,
      estimated_cost_usd: null,
    });
    expect(toolKind("webfetch", OPENCODE_TOOL_KINDS)).toBe("web");
    expect(toolKind("todowrite", OPENCODE_TOOL_KINDS)).toBe("todo");
  });
});
