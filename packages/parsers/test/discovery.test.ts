import { cp, mkdir, readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { SessionBundle } from "../src/adapters/traces-code-convert.js";
import {
  adapters,
  detectAgents,
  discoverSessions,
  PARSER_VERSION,
  type SessionRef,
} from "../src/index.js";
import { FIXTURES, tempDir } from "./helpers.js";
import { openTracesCodeDb, writeSession } from "./traces-code-db.js";

/**
 * Lays out every agent's fixture under a fake home directory at the agents' default locations
 * (no env overrides), so discovery is exercised end to end.
 */
async function fakeHome(): Promise<string> {
  const home = await tempDir("parsers-home-");
  await cp(join(FIXTURES, "claude-code", "projects"), join(home, ".claude", "projects"), {
    recursive: true,
  });
  await cp(join(FIXTURES, "codex", "sessions"), join(home, ".codex", "sessions"), {
    recursive: true,
  });
  await cp(join(FIXTURES, "pi", "sessions"), join(home, ".pi", "agent", "sessions"), {
    recursive: true,
  });
  await cp(join(FIXTURES, "gemini-cli", "tmp"), join(home, ".gemini", "tmp"), { recursive: true });
  await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
  await cp(
    join(FIXTURES, "opencode", "legacy", "storage"),
    join(home, ".local", "share", "opencode", "storage"),
    { recursive: true },
  );
  await mkdir(join(home, ".local", "share", "traces-code"), { recursive: true });
  const db = await openTracesCodeDb(join(home, ".local", "share", "traces-code", "opencode.db"));
  const bundle = JSON.parse(
    await readFile(join(FIXTURES, "traces-code", "revert.bundle.json"), "utf8"),
  ) as SessionBundle;
  writeSession(db, bundle.root);
  db.close();
  return home;
}

describe("discoverSessions", () => {
  let home: string;
  let refs: SessionRef[];

  beforeAll(async () => {
    home = await fakeHome();
    // Give each agent's main session a distinct mtime so the global order is known.
    const stamps: [string, number][] = [
      [
        join(
          home,
          ".pi",
          "agent",
          "sessions",
          "--workspace-pi--",
          "2026-11-20T10-00-00-000Z_019a1111-2222-7333-8444-555555555555.jsonl",
        ),
        5,
      ],
      [
        join(
          home,
          ".claude",
          "projects",
          "-workspace-demo",
          "11111111-1111-4111-8111-111111111111.jsonl",
        ),
        4,
      ],
      [
        join(home, ".gemini", "tmp", "a1b2c3", "chats", "session-2026-11-20T11-00-5e550000.jsonl"),
        3,
      ],
    ];
    for (const [p, h] of stamps) {
      const d = new Date(Date.UTC(2026, 10, 27, h));
      await utimes(p, d, d);
    }
    refs = await discoverSessions({ home, env: {} });
  });

  it("finds sessions for every agent at default locations", () => {
    const agents = new Set(refs.map((r) => r.agent));
    expect([...agents].sort()).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "pi",
      "traces-code",
    ]);
  });

  it("sorts newest first across agents", () => {
    for (let i = 1; i < refs.length; i++)
      expect(refs[i - 1]!.mtimeMs).toBeGreaterThanOrEqual(refs[i]!.mtimeMs);
    const order = refs
      .filter(
        (r) =>
          ["pi", "claude-code", "gemini-cli"].includes(r.agent) &&
          r.mtimeMs < Date.UTC(2026, 10, 28),
      )
      .map((r) => r.agent);
    expect(order.slice(0, 3)).toEqual(["pi", "claude-code", "gemini-cli"]);
  });

  it("returns unique session keys, never subagent/child sessions", () => {
    const keys = refs.map((r) => `${r.agent}:${r.sessionId}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("codex:019a0000-0000-7000-8000-00000000000c");
    expect(keys).not.toContain("gemini-cli:5e550000-aaaa-4bbb-8ccc-0000000000c1");
    expect(keys.some((k) => k.startsWith("claude-code:agent-"))).toBe(false);
  });

  it("filters by agent", async () => {
    const only = await discoverSessions({ home, env: {}, agents: ["pi"] });
    expect(only.map((r) => r.agent)).toEqual(["pi"]);
  });

  it("tolerates a home with no agent data", async () => {
    expect(await discoverSessions({ home: await tempDir(), env: {} })).toEqual([]);
  });
});

describe("detectAgents", () => {
  it("reports which agent directories exist", async () => {
    const home = await fakeHome();
    const empty = await tempDir();
    const found = await detectAgents({ home, env: {} });
    expect(found.map((a) => [a.agent, a.found])).toEqual([
      ["claude-code", true],
      ["codex", true],
      ["pi", true],
      ["opencode", true],
      ["gemini-cli", true],
      ["traces-code", true],
    ]);
    expect(found.find((a) => a.agent === "codex")?.path).toBe(join(home, ".codex", "sessions"));
    const none = await detectAgents({ home: empty, env: {}, agents: ["codex", "gemini-cli"] });
    expect(none).toEqual([
      { agent: "codex", path: join(empty, ".codex", "sessions"), found: false },
      { agent: "gemini-cli", path: join(empty, ".gemini", "tmp"), found: false },
    ]);
  });
});

describe("public surface", () => {
  it("exposes the parser version and one adapter per agent", () => {
    expect(PARSER_VERSION).toMatch(/^parsers@\d+\.\d+\.\d+$/);
    expect(Object.entries(adapters).map(([k, a]) => [k, a.agent])).toEqual([
      ["claude-code", "claude-code"],
      ["codex", "codex"],
      ["pi", "pi"],
      ["opencode", "opencode"],
      ["gemini-cli", "gemini-cli"],
      ["traces-code", "traces-code"],
    ]);
  });
});
