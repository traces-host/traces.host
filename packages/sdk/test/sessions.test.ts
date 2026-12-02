import { join } from "node:path";
import type { SessionRef } from "@traces-host/parsers";
import { describe, expect, it } from "vitest";
import { DisplayRedactor } from "../src/core/display.js";
import { discover, resolveSession, SummaryCache } from "../src/core/sessions.js";
import { StateStore } from "../src/core/state.js";
import { fuzzyScore } from "../src/util/fuzzy.js";
import { mapPool } from "../src/util/pool.js";
import { stageFixture, TEST_HINTS, tempDir } from "./helpers.js";

function ref(
  agent: SessionRef["agent"],
  sessionId: string,
  path = `/x/${sessionId}.jsonl`,
): SessionRef {
  return { agent, sessionId, path, projectPath: null, mtimeMs: 0, sizeBytes: 0 };
}

describe("resolveSession", () => {
  const refs = [
    ref("claude-code", "11111111-aaaa-4111-8111-111111111111"),
    ref("claude-code", "11112222-bbbb-4222-8222-222222222222"),
    ref("codex", "019a0000-0000-7000-8000-000000000001"),
    ref("pi", "019a0000-0000-7000-8000-000000000001", "/x/pi.jsonl"),
    ref("opencode", "ses_abc", "/db/opencode.db"),
    ref("opencode", "ses_def", "/db/opencode.db"),
  ];
  const realpath = async (p: string) =>
    ["/x/pi.jsonl", "/db/opencode.db", "/x/11111111-aaaa-4111-8111-111111111111.jsonl"].includes(p)
      ? p
      : null;

  it("accepts exact ids, unique prefixes and agent:id", async () => {
    expect((await resolveSession("11111111-aaaa-4111-8111-111111111111", refs)).sessionId).toMatch(
      /^11111111/,
    );
    expect((await resolveSession("11112", refs)).sessionId).toMatch(/^11112222/);
    expect((await resolveSession("pi:019a0000", refs)).agent).toBe("pi");
    expect((await resolveSession("ses_abc", refs)).sessionId).toBe("ses_abc");
    expect((await resolveSession("SES_ABC", refs)).sessionId).toBe("ses_abc");
  });

  it("rejects ambiguous, short and unknown identifiers", async () => {
    await expect(resolveSession("1111", refs)).rejects.toThrow(/ambiguous \(2 sessions\)/);
    await expect(resolveSession("019a0000-0000-7000-8000-000000000001", refs)).rejects.toThrow(
      /several agents/,
    );
    await expect(resolveSession("11", refs)).rejects.toThrow(/too short/);
    await expect(resolveSession("ffffffff", refs)).rejects.toThrow(/No session matches/);
  });

  it("resolves session file paths", async () => {
    expect((await resolveSession("/x/pi.jsonl", refs, { realpath })).agent).toBe("pi");
    expect(
      (
        await resolveSession("../x/11111111-aaaa-4111-8111-111111111111.jsonl", refs, {
          realpath,
          cwd: "/y",
        })
      ).agent,
    ).toBe("claude-code");
    await expect(resolveSession("/db/opencode.db", refs, { realpath })).rejects.toThrow(
      /holds 2 sessions/,
    );
  });

  it("resolves real fixture files discovered through CLAUDE_CONFIG_DIR", async () => {
    const { tmp, root } = await stageFixture("claude-code", "claude");
    const found = await discover({
      home: tmp,
      env: { CLAUDE_CONFIG_DIR: root },
      agents: ["claude-code"],
    });
    expect(found.length).toBeGreaterThan(0);
    const file = join(
      root,
      "projects",
      "-workspace-demo",
      "11111111-1111-4111-8111-111111111111.jsonl",
    );
    expect((await resolveSession(file, found)).sessionId).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect((await resolveSession("2222", found)).sessionId).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
  });
});

describe("DisplayRedactor", () => {
  const d = new DisplayRedactor({ ...TEST_HINTS, deny: ["Acme Corp"] });
  it("masks identity hints, deny terms, paths and secrets for on-screen display", () => {
    const out = d.text(
      "fix /Users/jdoe/code/falcon/a.ts for Acme Corp, ping Jane Doe, key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "/Users/jdoe/code/falcon",
    );
    expect(out).not.toMatch(/jdoe|Acme|Jane Doe|sk-ant/);
    expect(out).toContain("/workspace/project");
    expect(d.text("see /Users/jdoe/notes.txt")).toBe("see ~/notes.txt");
  });

  it("redacts project names in the project column", () => {
    expect(d.project("/Users/jdoe")).toBe("~");
    expect(d.project("/Users/jdoe/Acme Corp")).toBe("[CUSTOM]");
    expect(d.project("/Users/jdoe/code/falcon")).toBe("falcon");
    expect(d.project(null)).toBe("");
  });
});

describe("SummaryCache", () => {
  it("caches display summaries by path, mtime and size and invalidates on change", async () => {
    const path = join(await tempDir(), "summaries.json");
    const d = new DisplayRedactor(TEST_HINTS);
    const r = {
      ...ref("claude-code", "s1"),
      projectPath: "/Users/jdoe/proj",
      mtimeMs: 10,
      sizeBytes: 5,
    };
    let calls = 0;
    const summarize = async () => {
      calls++;
      return {
        ref: r,
        title: "hello from jdoe",
        startedAt: null,
        updatedAt: null,
        messageCount: 3,
        model: "m",
        totalTokens: 9,
      };
    };
    const c1 = new SummaryCache(path, d);
    expect((await c1.summarize(r, summarize)).title).toBe("hello from [USERNAME]");
    await c1.summarize(r, summarize);
    await c1.flush();
    expect(calls).toBe(1);
    const c2 = new SummaryCache(path, d);
    expect((await c2.summarize(r, summarize)).messageCount).toBe(3);
    expect(calls).toBe(1);
    await c2.summarize({ ...r, mtimeMs: 11 }, summarize);
    expect(calls).toBe(2);
    // A different redactor (e.g. new deny terms) invalidates the cache.
    const c3 = new SummaryCache(path, new DisplayRedactor({ ...TEST_HINTS, deny: ["hello"] }));
    expect((await c3.summarize(r, summarize)).title).not.toContain("hello");
    expect(calls).toBe(3);
  });
});

describe("StateStore", () => {
  it("serializes concurrent updates without losing writes", async () => {
    const s = new StateStore(join(await tempDir(), "state", "uploads.json"));
    await mapPool(
      Array.from({ length: 20 }, (_, i) => i),
      5,
      (i) => s.recordUpload(`k${i}`, { traceId: `t${i}`, contentSha256: "c", uploadedAt: "now" }),
    );
    const fresh = new StateStore(s.path);
    expect(Object.keys((await fresh.read()).uploads)).toHaveLength(20);
  });
});

describe("fuzzyScore", () => {
  it("matches subsequences and prefers contiguous matches", () => {
    expect(fuzzyScore("rtry", "fix retry logic")).not.toBeNull();
    expect(fuzzyScore("xyz", "fix retry logic")).toBeNull();
    expect(fuzzyScore("retry", "fix retry logic")!).toBeGreaterThan(
      fuzzyScore("rtry", "fix retry logic")!,
    );
  });
});
