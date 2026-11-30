import type { Message, Subagent } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { QUALITY_SCORER_VERSION, safeScoreTrace, scoreTrace } from "../src/index.js";
import {
  call,
  edit,
  event,
  PROMPT,
  read,
  say,
  score,
  sh,
  signal,
  trace,
  unmeasured,
  user,
} from "./helpers.js";

const passing = "Test Files  1 passed (1)\n     Tests  12 passed (12)";
const failing = "FAIL src/http.test.ts > retry\n     Tests  1 failed | 11 passed (12)";

describe("end-to-end scenarios", () => {
  it("rates a clean, verified fix highly", () => {
    const e = score([
      user(PROMPT),
      ...read("src/http.ts"),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Fixed: the backoff now resets after a success; all 12 tests pass."),
    ]);
    expect(e.version).toBe(QUALITY_SCORER_VERSION);
    expect(e.taskType).toBe("change");
    expect(signal(e, "verified")?.value).toBe(1);
    expect(signal(e, "verified")?.detail).toContain("pnpm test");
    expect(signal(e, "unresolved_failures")?.value).toBeGreaterThan(0);
    expect(e.score).toBeGreaterThan(0.75);
    expect(e.confidence).toBeGreaterThan(0.6);
  });

  it("rates a session that ends with failing tests low", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      ...sh("pnpm test", failing, true),
      say("I could not get the test to pass."),
    ]);
    expect(signal(e, "verified")?.value).toBe(-1);
    expect(signal(e, "unresolved_failures")?.value).toBe(-1);
    expect(e.score).toBeLessThan(0.25);
  });

  it("penalizes unverified code changes mildly", () => {
    const e = score([user(PROMPT), ...read("src/http.ts"), ...edit("src/http.ts"), say("Done.")]);
    expect(signal(e, "verified")?.value).toBe(-0.4);
  });

  it("does not penalize a project-specific check it cannot recognize", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      ...sh("./scripts/check-all.sh", "all good"),
      say("Done."),
    ]);
    expect(signal(e, "verified")).toBeNull();
    expect(unmeasured(e, "verified")?.detail).toContain("recognized");
  });

  it("rewards test-first debugging (fail, fix, pass)", () => {
    const e = score([
      user(PROMPT),
      ...sh("pnpm test", failing, true),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Fixed."),
    ]);
    expect(signal(e, "recovered")?.value).toBeGreaterThan(0);
    expect(signal(e, "verified")?.value).toBe(1);
    expect(signal(e, "unresolved_failures")?.value).toBeGreaterThan(0);
  });

  it("judges Q&A sessions without code-change signals", () => {
    const e = score([
      user("How does the retry backoff in this client work? Explain the jitter."),
      say("The client retries with exponential backoff. ".repeat(10)),
    ]);
    expect(e.taskType).toBe("conversation");
    expect(signal(e, "verified")).toBeNull();
    expect(unmeasured(e, "verified")).toBeNull();
    expect(signal(e, "substance")?.value).toBe(0);
  });

  it("flags very short answers and tiny sessions", () => {
    expect(signal(score([user("What is 2+2 in JS?"), say("4")]), "substance")?.value).toBe(-0.5);
    const tiny = score([user(PROMPT), ...read("src/http.ts"), say("ok")]);
    expect(signal(tiny, "substance")?.value).toBe(-1);
  });

  it("weights the latest episode most in multi-task sessions", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      ...sh("pnpm test", failing, true),
      say("Still failing."),
      user("Now add a jitter option to src/retry.ts"),
      ...edit("src/retry.ts"),
      ...sh("pnpm test", passing),
      say("Added."),
    ]);
    // 0.6 · (+1) + 0.4 · (−1)
    expect(signal(e, "verified")?.value).toBeCloseTo(0.2);
  });

  it("credits checks the user asked for in a later turn", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      say("Done."),
      user("please run the tests"),
      ...sh("pnpm test", passing),
      say("All green."),
    ]);
    expect(signal(e, "verified")?.value).toBe(1);
  });

  it("handles Codex: no error flag, failures read from output", () => {
    const codexFail = score(
      [
        user(PROMPT),
        ...call(
          "apply_patch",
          "edit",
          {
            input: "*** Begin Patch\n*** Update File: src/date.ts\n@@\n-old\n+new\n*** End Patch\n",
          },
          { result: { text: "Success. Updated the following files:\nM src/date.ts" } },
        ),
        ...call(
          "exec_command",
          "shell",
          { cmd: "pnpm test" },
          { result: { text: "FAIL src/date.test.ts\n1 failing" } },
        ),
        say("Tests fail."),
      ],
      { agent: "codex" },
    );
    expect(signal(codexFail, "verified")?.value).toBe(-1);

    const codexSilent = score(
      [
        user(PROMPT),
        ...edit("src/date.ts"),
        ...call("exec_command", "shell", { cmd: "pnpm test" }, { result: { text: "" } }),
        say("Ran tests."),
      ],
      { agent: "codex" },
    );
    expect(signal(codexSilent, "verified")).toBeNull();
    expect(unmeasured(codexSilent, "verified")?.detail).toContain("unclear");
  });

  it("links Codex long-running commands to their final exit code", () => {
    const e = score(
      [
        user(PROMPT),
        ...edit("src/date.ts"),
        ...call(
          "exec_command",
          "shell",
          { cmd: "pnpm test" },
          { result: { text: "Process running with session ID 7" } },
        ),
        ...call(
          "write_stdin",
          "shell",
          { session_id: 7, chars: "" },
          { result: { text: "Process running with session ID 7" } },
        ),
        ...call(
          "write_stdin",
          "shell",
          { session_id: 7, chars: "" },
          { result: { text: "Process running with session ID 7" } },
        ),
        ...call(
          "write_stdin",
          "shell",
          { session_id: 7, chars: "" },
          { result: { text: "Process running with session ID 7" } },
        ),
        ...call(
          "write_stdin",
          "shell",
          { session_id: 7, chars: "" },
          { result: { text: "Process exited with code 0\nOutput:\nTests  4 passed" } },
        ),
        say("Done."),
      ],
      { agent: "codex" },
    );
    expect(signal(e, "verified")?.value).toBe(1);
    expect(signal(e, "loops")?.value).toBe(0);
  });

  it("ignores failing probes (grep with no match) and errors inside files the agent read", () => {
    const e = score([
      user(PROMPT),
      ...sh("grep -rn retryCount src", "", true),
      ...read("src/log.txt", "Traceback (most recent call last):\n  boom"),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    expect(signal(e, "unresolved_failures")?.value).toBeGreaterThan(0);
    expect(signal(e, "recovered")).toBeNull();
  });

  it("treats declined tool calls as user feedback, not agent failures", () => {
    const e = score([
      user(PROMPT),
      ...sh("rm -rf node_modules", "The user doesn't want to proceed with this tool use.", true),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    expect(signal(e, "user_feedback")?.value).toBeLessThan(0);
    expect(signal(e, "user_feedback")?.detail).toMatch(/declined 1/i);
    expect(signal(e, "unresolved_failures")?.value).toBeGreaterThan(0);
  });

  it("treats Gemini cancellations as user choices", () => {
    const e = score(
      [
        user(PROMPT),
        ...call(
          "run_shell_command",
          "shell",
          { command: "npm test" },
          { result: { text: "Tool call cancelled by user.", isError: true } },
        ),
        say("Okay."),
      ],
      { agent: "gemini-cli" },
    );
    expect(signal(e, "user_feedback")?.detail).toMatch(/declined/i);
  });
});

describe("loops", () => {
  it("flags the same call with the same result repeated", () => {
    const e = score([
      user(PROMPT),
      ...read("src/http.ts"),
      ...read("src/http.ts"),
      ...read("src/http.ts"),
      ...read("src/http.ts"),
      say("Hmm."),
    ]);
    expect(signal(e, "loops")?.value).toBe(-0.5);
    expect(signal(e, "loops")?.detail).toContain("4 times");
  });

  it("allows polling and repeats separated by compaction", () => {
    const poll = () => sh("sleep 5 && curl -s localhost:3000/health", "starting");
    expect(
      signal(score([user(PROMPT), ...poll(), ...poll(), ...poll(), say("up")]), "loops")?.value,
    ).toBe(0);
    const e = score([
      user(PROMPT),
      ...read("src/http.ts"),
      ...read("src/http.ts"),
      event("compaction"),
      ...read("src/http.ts"),
      ...read("src/http.ts"),
      say("ok"),
    ]);
    expect(signal(e, "loops")?.value).toBe(0);
  });

  it("allows the same command when its result changes", () => {
    const e = score([
      user(PROMPT),
      ...sh("pnpm test", "Tests 3 failed", true),
      ...sh("pnpm test", "Tests 2 failed", true),
      ...sh("pnpm test", "Tests 1 failed", true),
      say("progress"),
    ]);
    expect(signal(e, "loops")?.value).toBe(0);
  });
});

describe("edit churn and test tampering", () => {
  it("detects an edit that undoes an earlier one", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts", "retries = 3", "retries = 5"),
      ...edit("src/http.ts", "retries = 5", "retries = 3"),
      ...sh("pnpm test", passing),
      say("Reverted."),
    ]);
    expect(signal(e, "edit_thrash")?.value).toBe(-0.5);
  });

  it("penalizes skipping tests to get a green run", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.test.ts", "it('retries', () => {", "it.skip('retries', () => {"),
      ...sh("pnpm test", passing),
      say("Tests pass now."),
    ]);
    expect(signal(e, "test_tampering")?.value).toBe(-1);
    expect(signal(e, "test_tampering")?.detail).toContain("it.skip(");
  });

  it("does not penalize skips the user asked for", () => {
    const e = score([
      user("Please skip the flaky retry test in src/http.test.ts for now"),
      ...edit("src/http.test.ts", "it('retries', () => {", "it.skip('retries', () => {"),
      ...sh("pnpm test", passing),
      say("Skipped."),
    ]);
    expect(signal(e, "test_tampering")).toBeNull();
    expect(unmeasured(e, "test_tampering")?.detail).toContain("as the user asked");
  });

  it("detects deleted test files", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      ...sh("rm src/http.test.ts", ""),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    expect(signal(e, "test_tampering")?.detail).toContain("deleted src/http.test.ts");
  });
});

describe("user feedback and injected context", () => {
  it("counts corrections and interruptions", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      say("Done."),
      user("That's wrong, it still doesn't work."),
      ...edit("src/http.ts", "b", "c"),
      event("interrupted"),
      user("wait, use the existing helper instead"),
      ...edit("src/http.ts", "c", "d"),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    const f = signal(e, "user_feedback")!;
    expect(f.value).toBeCloseTo(-0.7);
    // The redirect typed right after the interruption is not counted twice.
    expect(f.detail).toMatch(/corrected the agent 1 time/i);
    expect(f.detail).toContain("interrupted it 1 time");
  });

  it("rewards thanks at the end", () => {
    const e = score([
      user(PROMPT),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Done."),
      user("Perfect, thanks!"),
    ]);
    expect(signal(e, "user_feedback")?.value).toBeCloseTo(0.3);
    expect(signal(e, "ending")?.value).toBe(0);
  });

  it("does not guess corrections in other languages", () => {
    const e = score([
      user("修复 src/http.ts 里的重试测试"),
      ...edit("src/http.ts"),
      say("完成"),
      user("还是不行，请再试一次"),
      say("好的"),
    ]);
    expect(signal(e, "user_feedback")).toBeNull();
    expect(unmeasured(e, "user_feedback")?.detail).toContain("not in English");
  });

  it("ignores harness-injected user messages", () => {
    const e = score([
      user(PROMPT),
      user("<system-reminder>The TodoWrite tool hasn't been used recently.</system-reminder>"),
      ...edit("src/http.ts"),
      user("<local-command-stdout>ok</local-command-stdout>"),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    expect(signal(e, "user_feedback")).toBeNull();
    expect(signal(e, "verified")?.value).toBe(1);
  });

  it("is unavailable for prompts that are only injected context", () => {
    const e = score([
      user("This session is being continued from a previous conversation that ran out of context."),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Done."),
    ]);
    expect(unmeasured(e, "prompt_clarity")?.detail).toContain("resumed");
  });
});

describe("endings and prompts", () => {
  it("distinguishes clean, interrupted, cut-off and unanswered endings", () => {
    const base: Message[] = [user(PROMPT), ...edit("src/http.ts")];
    expect(signal(score([...base, say("Done.")]), "ending")?.value).toBe(0.2);
    expect(signal(score([...base, event("interrupted")]), "ending")?.value).toBe(-1);
    expect(signal(score([...base, event("error", "API error")]), "ending")?.value).toBe(-1);
    expect(
      signal(
        score([...base, ...call("Bash", "shell", { command: "pnpm test" }, { result: null })]),
        "ending",
      )?.value,
    ).toBe(-1);
    expect(signal(score([...base, user("and the docs?")]), "ending")?.value).toBe(-0.6);
    expect(signal(score(base), "ending")?.value).toBe(-0.6);
    // Trailing bookkeeping events are skipped.
    expect(signal(score([...base, say("Done."), event("info", "saved")]), "ending")?.value).toBe(
      0.2,
    );
  });

  it("scores prompt clarity", () => {
    expect(signal(score([user("fix it"), say("Which file?")]), "prompt_clarity")?.value).toBe(0);
    expect(
      signal(score([user("fix it"), ...read("a.ts"), say("done")]), "prompt_clarity")?.value,
    ).toBe(-1);
    const rich = score([
      user(
        "The retry test fails:\n```\nFAIL src/http.test.ts\n```\nIt should pass without flakiness.",
      ),
      say("Looking."),
    ]);
    expect(signal(rich, "prompt_clarity")?.value).toBe(1);
  });
});

describe("subagents, anomalies and redaction", () => {
  const sub = (id: string, parent: string | null, messages: Message[]): Subagent => ({
    id,
    parent_tool_call_id: parent,
    agent_type: "verify",
    models: [],
    usage: null,
    messages,
    subagents: [],
  });

  it("splices linked subagent work in after the spawning call", () => {
    const e = score(
      [
        user(PROMPT),
        ...edit("src/http.ts"),
        ...call(
          "Task",
          "subagent",
          { prompt: "run the tests" },
          { id: "spawn1", result: { text: "all pass" } },
        ),
        say("Done."),
      ],
      { subagents: [sub("s1", "spawn1", [user("run the tests"), ...sh("pnpm test", passing)])] },
    );
    expect(signal(e, "verified")?.value).toBe(1);
  });

  it("does not use unlinked subagent checks for ordering", () => {
    const e = score([user(PROMPT), ...edit("src/http.ts"), say("Done.")], {
      subagents: [sub("s1", null, [user("run the tests"), ...sh("pnpm test", passing)])],
    });
    expect(signal(e, "verified")).toBeNull();
    expect(unmeasured(e, "verified")?.detail).toContain("subagent");
  });

  it("does not trust check order when timestamps go backwards", () => {
    const e = score([
      user(PROMPT, 0),
      say("start", 10_000),
      ...edit("src/http.ts"),
      ...sh("pnpm test", passing),
      say("Done.", 2_000),
    ]);
    expect(e.anomalies).toContain("timestamps_out_of_order");
    expect(signal(e, "verified")).toBeNull();
  });

  it("penalizes heavily redacted traces", () => {
    const secretOnly = "[REDACTED_FILE_CONTENT: .env]";
    const e = score(
      [
        user(PROMPT),
        ...read(".env", secretOnly),
        ...read("config/.env.local", secretOnly),
        say("Done."),
      ],
      {
        redaction: {
          redactor_version: "redact@1",
          counts: { file_content: 2 },
          passes: [],
          risk_flags: [{ code: "env_read", severity: "high", message: "read .env" }],
        },
      },
    );
    expect(signal(e, "redaction")?.value).toBe(-1);
  });
});

describe("robustness", () => {
  it("scores an empty trace without throwing", () => {
    const e = scoreTrace(trace([]));
    expect(e.score).toBeGreaterThanOrEqual(0.05);
    expect(e.score).toBeLessThanOrEqual(0.5);
    expect(e.signals.every((s) => Number.isFinite(s.impact))).toBe(true);
  });

  it("safeScoreTrace never throws", () => {
    const errors: unknown[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed input.
    expect(safeScoreTrace({ messages: null } as any, (e) => errors.push(e))).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("is deterministic", () => {
    const t = trace([user(PROMPT), ...edit("src/http.ts"), ...sh("pnpm test", passing), say("ok")]);
    expect(scoreTrace(t)).toEqual(scoreTrace(structuredClone(t)));
  });

  it("stays fast on large traces", () => {
    const big = "x".repeat(60_000);
    const messages: Message[] = [user(PROMPT)];
    for (let i = 0; i < 3000; i++) {
      messages.push(...edit(`src/f${i % 50}.ts`, `a${i}`, `b${i}`));
      messages.push(...sh(`pnpm test -- f${i}`, `${big}\nTests ${i % 3} failed`, i % 3 !== 0));
    }
    messages.push(say("Done."));
    const t = trace(messages);
    const start = performance.now();
    const e = scoreTrace(t);
    const ms = performance.now() - start;
    expect(e.score).toBeGreaterThanOrEqual(0.05);
    // Guards against accidental quadratic behaviour (~180 MB of tool output).
    expect(ms).toBeLessThan(5000);
  });
});
