import { readFileSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConvertResult, SessionBundle } from "../src/adapters/traces-code-convert.js";
import {
  detectAgents,
  discoverSessions,
  parseSession,
  type SessionRef,
  summarizeSession,
} from "../src/index.js";
import { expectValid, FIXTURES, tempDir } from "./helpers.js";
import { openTracesCodeDb, writeSession } from "./traces-code-db.js";

type Rec = Record<string, unknown>;

/** The export-shaped fixtures and their golden traces (see traces-code-convert.test.ts). */
const load = <T>(name: string) =>
  JSON.parse(readFileSync(join(FIXTURES, "traces-code", name), "utf8")) as T;
const basic = load<SessionBundle>("basic.bundle.json");
const revert = load<SessionBundle>("revert.bundle.json");
const basicGolden = load<ConvertResult>("basic.expected.json");
const revertGolden = load<ConvertResult>("revert.expected.json");

const BASIC = "ses_7f00aa01root";
const REVERT = "ses_7f00bb01root";
const LATER = 1_800_000_000_000;

/** Messages V2's export leaves out: a step still streaming, a running compaction and shell command. */
const unsettled: Rec[] = [
  {
    id: "msg_live_1",
    type: "assistant",
    agent: "build",
    model: { id: "tc-sonnet", providerID: "traces" },
    content: [{ type: "text", text: "Still streaming this step" }],
    time: { created: 1764547500000 },
  },
  {
    id: "msg_live_2",
    type: "compaction",
    status: "running",
    reason: "manual",
    time: { created: 1764547500001 },
  },
  {
    id: "msg_live_3",
    type: "shell",
    status: "running",
    command: "pnpm dev",
    time: { created: 1764547500002 },
  },
];

const env = (home: string, extra: Record<string, string> = {}) => ({
  home,
  env: { XDG_DATA_HOME: join(home, "xdg"), ...extra },
  agents: ["traces-code" as const],
});

describe("traces-code adapter", () => {
  let home: string;
  let dbPath: string;
  let refs: SessionRef[];
  const byId = (id: string) => refs.find((r) => r.sessionId === id)!;

  beforeAll(async () => {
    home = await tempDir();
    const dataDir = join(home, "xdg", "traces-code");
    await mkdir(dataDir, { recursive: true });
    dbPath = join(dataDir, "opencode.db");
    const db = await openTracesCodeDb(dbPath);
    // Assistant content in every storage shape upstream reads: part rows, legacy inline content,
    // and part rows followed by leftover inline content.
    const shapes = ["parts", "inline", "split"] as const;
    writeSession(
      db,
      { ...basic.root, messages: [...basic.root.messages, ...unsettled] },
      { content: (_, i) => shapes[i % 3]! },
    );
    for (const d of basic.descendants) writeSession(db, d);
    writeSession(db, revert.root, {
      version: revert.agentVersion ?? undefined,
      directory: "/srv/work/widgets/packages/ui",
      subpath: "packages/ui",
    });
    writeSession(db, {
      info: { id: "ses_empty", title: "Nothing yet", time: { created: LATER } },
      messages: [],
    });
    db.close();
    refs = await discoverSessions(env(home));
  });

  it("lists each root session once, rolling its subagents in", () => {
    // The orphan's parent isn't in the database, so it is listed on its own (like the OpenCode
    // adapter); the empty session has nothing to upload.
    expect(refs.map((r) => r.sessionId).sort()).toEqual([BASIC, "ses_7f00aa04orphan", REVERT]);
    expect(byId(BASIC)).toMatchObject({
      agent: "traces-code",
      path: dbPath,
      projectPath: "/home/dev/projects/demo",
      extra: { db: dbPath },
    });
    expect(byId(REVERT).projectPath).toBe("/srv/work/widgets/packages/ui");
    // A subagent's latest message (here the grandchild's) counts as a change to the root.
    const times = [basic.root, ...basic.descendants.slice(0, 2)].flatMap((s) => [
      Number((s.info.time as Rec).updated ?? (s.info.time as Rec).created),
      ...s.messages.map((m) => Number((m.time as Rec).created)),
    ]);
    expect(byId(BASIC).mtimeMs).toBe(
      Math.max(...times, ...unsettled.map((m) => Number((m.time as Rec).created))),
    );
    expect(byId(BASIC).sizeBytes).toBeGreaterThan(byId("ses_7f00aa04orphan").sizeBytes);
  });

  it("parses a root and its subagents into the trace V2's export converts to", async () => {
    const result = await parseSession(byId(BASIC));
    expectValid(result.trace);
    expect(result.trace).toEqual(basicGolden.trace);
    expect(result.projectRoot).toBe("/home/dev/projects/demo");
    expect(result.sessionKey).toBe(`traces-code:${BASIC}`);
    expect(result.warnings).toEqual([]);
    expect(JSON.stringify(result.trace)).not.toContain("Still streaming");
    expect(JSON.stringify(result.trace)).not.toContain("pnpm dev");
  });

  it("hides a staged revert and finds the project root above the session's subpath", async () => {
    const result = await parseSession(byId(REVERT));
    expect(result.trace).toEqual(revertGolden.trace);
    expect(result.projectRoot).toBe("/srv/work/widgets");
  });

  it("summarizes from the session rows", async () => {
    const sum = (s: SessionBundle["root"]) => {
      const t = s.info.tokens as Rec | undefined;
      const cache = (t?.cache ?? {}) as Rec;
      return [t?.input, t?.output, t?.reasoning, cache.read, cache.write].reduce<number>(
        (a, b) => a + Number(b ?? 0),
        0,
      );
    };
    const settled = basic.root.messages.filter(
      (m) => m.type === "user" || (m.type === "assistant" && (m.time as Rec).completed),
    );
    expect(await summarizeSession(byId(BASIC))).toEqual({
      ref: byId(BASIC),
      title: "Fix the flaky date parser test",
      startedAt: new Date(1764547200000).toISOString(),
      updatedAt: new Date(byId(BASIC).mtimeMs).toISOString(),
      messageCount: settled.length,
      model: "tc-sonnet",
      totalTokens: [basic.root, ...basic.descendants.slice(0, 2)].reduce((a, s) => a + sum(s), 0),
    });
    // A placeholder title falls back to the first prompt.
    expect(await summarizeSession(byId(REVERT))).toMatchObject({
      title: "Summarize https://example.com/changelog for me.",
      model: null,
    });
  });

  it("reads only Traces Code's own data directory and its channel databases", async () => {
    const other = await tempDir();
    const opencode = join(other, "xdg", "opencode");
    const tracesCode = join(other, "xdg", "traces-code");
    await mkdir(opencode, { recursive: true });
    await mkdir(tracesCode, { recursive: true });
    const write = async (path: string, id: string) => {
      const db = await openTracesCodeDb(path);
      writeSession(db, {
        info: { id, time: { created: 1 } },
        messages: [{ id: `msg_${id}`, type: "user", text: "hi", time: { created: 1 } }],
      });
      db.close();
    };
    // OpenCode's database, also named by OPENCODE_DB, which only the OpenCode adapter follows.
    await write(join(opencode, "opencode.db"), "ses_opencode");
    await write(join(tracesCode, "opencode-local.db"), "ses_local");
    const found = await discoverSessions(
      env(other, { OPENCODE_DB: join(opencode, "opencode.db") }),
    );
    expect(found.map((r) => [r.sessionId, r.path])).toEqual([
      ["ses_local", join(tracesCode, "opencode-local.db")],
    ]);
    expect(await detectAgents(env(other))).toEqual([
      { agent: "traces-code", path: tracesCode, found: true },
    ]);
    expect(await detectAgents(env(home))).toEqual([
      { agent: "traces-code", path: dbPath, found: true },
    ]);
  });

  describe("while the agent has the database open", () => {
    let writer: DatabaseSync;

    beforeAll(async () => {
      // A live agent: WAL mode, commits not yet checkpointed into the main file.
      writer = await openTracesCodeDb(dbPath);
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer
        .prepare(
          "insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, 'user', 99, ?, ?, ?)",
        )
        .run(
          "msg_grand_live",
          "ses_7f00aa03grand",
          LATER,
          LATER,
          JSON.stringify({ text: "One more thing from the subagent", time: { created: LATER } }),
        );
    });

    afterAll(() => writer?.close());

    it("reads its uncheckpointed commits, so a running session lists and parses current", async () => {
      expect((await stat(`${dbPath}-wal`)).size).toBeGreaterThan(0);
      const live = (await discoverSessions(env(home))).find((r) => r.sessionId === BASIC)!;
      expect(live.mtimeMs).toBe(LATER);
      expect(live.sizeBytes).toBeGreaterThan(byId(BASIC).sizeBytes);
      const { trace } = await parseSession(live);
      expect(JSON.stringify(trace.subagents)).toContain("One more thing from the subagent");
    });
  });
});
