import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  maxSessionBytes,
  parseSession,
  SESSION_BYTES_CEILING,
  SessionTooLargeError,
  summarizeSession,
} from "../src/index.js";
import { readSessionText } from "../src/util/fs.js";
import { inflate, readMaybeZstd } from "../src/util/zstd.js";
import { discover, expectValid, stageFixture, tempDir } from "./helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A limit of `bytes` through TRACES_MAX_SESSION_MB. */
function limitTo(bytes: number) {
  vi.stubEnv("TRACES_MAX_SESSION_MB", String(bytes / (1024 * 1024)));
}

describe("session size limit", () => {
  it("defaults to Node's maximum string length and never exceeds it", () => {
    expect(SESSION_BYTES_CEILING).toBeGreaterThan(256 * 1024 * 1024);
    expect(maxSessionBytes({})).toBe(SESSION_BYTES_CEILING);
    for (const bad of ["", "  ", "abc", "0", "-5", "Infinity", "NaN"])
      expect(maxSessionBytes({ TRACES_MAX_SESSION_MB: bad }), bad).toBe(SESSION_BYTES_CEILING);
    expect(maxSessionBytes({ TRACES_MAX_SESSION_MB: "100" })).toBe(100 * 1024 * 1024);
    expect(maxSessionBytes({ TRACES_MAX_SESSION_MB: "0.5" })).toBe(512 * 1024);
    expect(maxSessionBytes({ TRACES_MAX_SESSION_MB: "100000" })).toBe(SESSION_BYTES_CEILING);
  });

  it("readSessionText refuses files above the limit with a clear error", async () => {
    const dir = await tempDir();
    const p = join(dir, "s.jsonl");
    await writeFile(p, "x".repeat(2000));
    expect(await readSessionText(p, 2000)).toHaveLength(2000);
    const err = await readSessionText(p, 1999).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTooLargeError);
    expect(err).toMatchObject({ path: p, sizeBytes: 2000, limitBytes: 1999 });
    expect((err as Error).message).toMatch(/Raise TRACES_MAX_SESSION_MB/);
    const atCeiling = new SessionTooLargeError(p, SESSION_BYTES_CEILING + 1, SESSION_BYTES_CEILING);
    expect(atCeiling.message).toMatch(/most Node\.js can hold/);
  });

  it("inflate stops at its output limit and says so", () => {
    const text = `${'{"type":"x","payload":"é"}\n'.repeat(400)}`;
    const zst = zstdCompressSync(Buffer.from(text));
    expect(inflate(zst, { maxBytes: 1_000_000 })).toEqual({ text, complete: true });
    const cut = inflate(zst, { maxBytes: 101 });
    expect(cut.complete).toBe(false);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(101 + 2);
    expect(text.startsWith(cut.text.replace(/�$/, ""))).toBe(true);
  });

  it("readMaybeZstd applies the limit to plain and compressed files", async () => {
    const dir = await tempDir();
    const plain = join(dir, "a.jsonl");
    const zst = join(dir, "a.jsonl.zst");
    await writeFile(plain, "y".repeat(500));
    await writeFile(zst, zstdCompressSync(Buffer.from("y".repeat(500))));
    await expect(readMaybeZstd(plain, 100)).rejects.toBeInstanceOf(SessionTooLargeError);
    expect(await readMaybeZstd(zst, 100)).toEqual({
      text: "y".repeat(100),
      complete: false,
      truncated: true,
    });
    expect(await readMaybeZstd(zst, 500)).toEqual({ text: "y".repeat(500), complete: true });
  });

  it("claude-code, pi and gemini-cli refuse sessions above TRACES_MAX_SESSION_MB", async () => {
    const claude = await stageFixture("claude-code", "claude");
    const pi = await stageFixture("pi", "pi-agent");
    const gemini = await stageFixture("gemini-cli", "gemini-home/.gemini");
    const refs = [
      ...(await discover({
        home: claude.tmp,
        env: { CLAUDE_CONFIG_DIR: claude.root },
        agents: ["claude-code"],
      })),
      ...(await discover({ home: pi.tmp, env: { PI_CODING_AGENT_DIR: pi.root }, agents: ["pi"] })),
      ...(await discover({
        home: gemini.tmp,
        env: { GEMINI_CLI_HOME: `${gemini.tmp}/gemini-home` },
        agents: ["gemini-cli"],
      })),
    ];
    for (const agent of ["claude-code", "pi", "gemini-cli"])
      expect(
        refs.some((r) => r.agent === agent),
        agent,
      ).toBe(true);
    for (const ref of refs) expectValid((await parseSession(ref)).trace);
    limitTo(64);
    for (const ref of refs) {
      const err = await parseSession(ref).catch((e: unknown) => e);
      expect(err, ref.agent).toBeInstanceOf(SessionTooLargeError);
    }
  });

  it("opencode caps its legacy JSON storage files", async () => {
    const { tmp, root } = await stageFixture("opencode/legacy/storage", "xdg/opencode/storage");
    const env = { XDG_DATA_HOME: join(tmp, "xdg") };
    const listed = () => discover({ home: tmp, env, agents: ["opencode"] });
    const ref = (await listed()).find((r) => r.sessionId === "ses_legacy")!;
    expectValid((await parseSession(ref)).trace);
    const limit = 2000;
    // A part file above the limit fails the parse with the clear error.
    await appendFile(join(root, "part", "msg_l2", "prt_l2a.json"), " ".repeat(limit));
    limitTo(limit);
    const err = await parseSession(ref).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTooLargeError);
    expect((err as SessionTooLargeError).path).toContain("prt_l2a.json");
    // A session metadata file above it is skipped while listing, not read whole.
    await appendFile(join(root, "session", "prj_legacy", "ses_legacy.json"), " ".repeat(limit));
    expect((await listed()).some((r) => r.sessionId === "ses_legacy")).toBe(false);
  });

  it("gemini-cli reads .project_root through the cap", async () => {
    const { tmp, root } = await stageFixture("gemini-cli", "gemini-home/.gemini");
    const env = { GEMINI_CLI_HOME: `${tmp}/gemini-home` };
    const listed = () => discover({ home: tmp, env, agents: ["gemini-cli"] });
    expect((await listed()).every((r) => r.projectPath === "/workspace/gem")).toBe(true);
    await appendFile(join(root, "tmp", "a1b2c3", ".project_root"), " ".repeat(4000));
    limitTo(2000);
    const refs = await listed();
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((r) => r.projectPath === null)).toBe(true);
  });

  it("claude-code caps subagent transcripts and persisted tool outputs too", async () => {
    const SID = "11111111-1111-4111-8111-111111111111";
    const stage = async () => {
      const { tmp, root } = await stageFixture("claude-code", "claude");
      const refs = await discover({
        home: tmp,
        env: { CLAUDE_CONFIG_DIR: root },
        agents: ["claude-code"],
      });
      const ref = refs.find((r) => r.sessionId === SID)!;
      return { ref, dir: join(root, "projects", "-workspace-demo", SID) };
    };
    const limit = 20_000; // the main transcript is about 14 KB
    // A subagent transcript above the limit fails the parse with the same clear error.
    const sub = await stage();
    await appendFile(join(sub.dir, "subagents", "agent-abc123.jsonl"), `\n${" ".repeat(limit)}\n`);
    expect((await parseSession(sub.ref)).trace.subagents).toHaveLength(1);
    limitTo(limit);
    const err = await parseSession(sub.ref).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTooLargeError);
    expect((err as SessionTooLargeError).path).toContain("agent-abc123.jsonl");
    vi.unstubAllEnvs();
    // A persisted tool output above the limit keeps the preview from the transcript.
    const out = await stage();
    await writeFile(join(out.dir, "tool-results", "toolu_3.txt"), "z".repeat(limit + 1));
    expect(JSON.stringify((await parseSession(out.ref)).trace)).toContain("z".repeat(limit));
    limitTo(limit);
    const r = await parseSession(out.ref);
    expectValid(r.trace);
    expect(JSON.stringify(r.trace)).not.toContain("zzzz");
    expect(JSON.stringify(r.trace)).toContain("persisted-output");
    expect(r.warnings.some((w) => w.startsWith("tool-result-file-too-large"))).toBe(true);
  });

  it("claude-code skips a subagent metadata file above the limit with a warning", async () => {
    const SID = "11111111-1111-4111-8111-111111111111";
    const { tmp, root } = await stageFixture("claude-code", "claude");
    const refs = await discover({
      home: tmp,
      env: { CLAUDE_CONFIG_DIR: root },
      agents: ["claude-code"],
    });
    const ref = refs.find((r) => r.sessionId === SID)!;
    const meta = join(
      root,
      "projects",
      "-workspace-demo",
      SID,
      "subagents",
      "agent-abc123.meta.json",
    );
    const limit = 20_000; // the main transcript is about 14 KB, the subagent's about 2 KB
    // Trailing whitespace keeps it valid JSON, so only the size limit can skip it.
    await appendFile(meta, " ".repeat(limit));
    expect((await parseSession(ref)).trace.subagents[0]).toMatchObject({
      parent_tool_call_id: "toolu_3",
      agent_type: "Explore",
    });
    limitTo(limit);
    const r = await parseSession(ref);
    expectValid(r.trace);
    expect(r.trace.subagents).toHaveLength(1);
    expect(r.trace.subagents[0]).toMatchObject({ id: "abc123", agent_type: null });
    expect(r.warnings.some((w) => w.startsWith("subagent-meta-too-large"))).toBe(true);
  });

  it("claude-code and pi summaries (traces list) refuse sessions above the limit", async () => {
    const claude = await stageFixture("claude-code", "claude");
    const pi = await stageFixture("pi", "pi-agent");
    const refs = [
      ...(await discover({
        home: claude.tmp,
        env: { CLAUDE_CONFIG_DIR: claude.root },
        agents: ["claude-code"],
      })),
      ...(await discover({ home: pi.tmp, env: { PI_CODING_AGENT_DIR: pi.root }, agents: ["pi"] })),
    ];
    for (const agent of ["claude-code", "pi"])
      expect(
        refs.some((r) => r.agent === agent),
        agent,
      ).toBe(true);
    for (const ref of refs) expect((await summarizeSession(ref)).messageCount).toBeGreaterThan(0);
    limitTo(64);
    for (const ref of refs) {
      const err = await summarizeSession(ref).catch((e: unknown) => e);
      expect(err, ref.agent).toBeInstanceOf(SessionTooLargeError);
      expect((err as SessionTooLargeError).path).toBe(ref.path);
    }
  });

  it("codex reads a compressed rollout up to the limit and warns", async () => {
    const { tmp, root } = await stageFixture("codex", "codex-home");
    const archived = join(
      root,
      "archived_sessions",
      "rollout-2026-10-01T09-00-00-0199ffff-0000-7000-8000-000000000001.jsonl",
    );
    const text = await readFile(archived);
    await writeFile(`${archived}.zst`, zstdCompressSync(text));
    await rm(archived);
    const refs = await discover({ home: tmp, env: { CODEX_HOME: root }, agents: ["codex"] });
    const ref = refs.find((r) => r.path === `${archived}.zst`);
    expect(ref).toBeDefined();
    const full = await parseSession(ref!);
    expect(full.warnings.some((w) => w.startsWith("partial-file"))).toBe(false);
    limitTo(text.length - 1);
    const cut = await parseSession(ref!);
    expect(cut.warnings.some((w) => /session size limit/.test(w))).toBe(true);
  });
});
