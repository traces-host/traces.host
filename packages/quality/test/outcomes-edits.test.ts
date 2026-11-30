import type { ToolCallPart } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { tamperingIn } from "../src/edits.js";
import { editFromCall, isCodePath, isTestPath, parseCommand, parsePatch } from "../src/index.js";
import { evaluateShell, isUserRejection, parseExitCode } from "../src/outcomes.js";
import { cleanResultText } from "../src/text.js";

const base = {
  isError: false,
  reliableFlag: false,
  masked: false,
  truncated: false,
  background: false,
  watch: false,
  check: "test" as const,
};

describe("exit codes", () => {
  it("reads exit-code headers from Codex and Claude Code output", () => {
    expect(parseExitCode("Exit code: 1\nWall time: 2.1 seconds\nOutput:\nFAIL x")).toBe(1);
    expect(
      parseExitCode("Chunk ID: 1\nWall time: 3s\nProcess exited with code 0\nOutput:\nok"),
    ).toBe(0);
    expect(parseExitCode("Exit code 2\nsome error")).toBe(2);
  });

  it("ignores exit codes mentioned deep inside program output", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    lines[20] = "expected exit code 1 from child";
    expect(parseExitCode(lines.join("\n"))).toBeNull();
  });
});

describe("shell outcomes", () => {
  it("prefers runner summaries over everything else", () => {
    expect(evaluateShell({ ...base, text: "Tests  1 failed | 3 passed" }).status).toBe("fail");
    expect(evaluateShell({ ...base, text: "Tests: 0 failed, 5 passed" }).status).toBe("pass");
    expect(evaluateShell({ ...base, text: "Exit code: 0\nOutput:\n2 failed" }).status).toBe("fail");
    expect(evaluateShell({ ...base, text: "test result: ok. 10 passed" }).status).toBe("pass");
    expect(evaluateShell({ ...base, text: "--- FAIL: TestRetry (0.00s)" }).status).toBe("fail");
    expect(evaluateShell({ ...base, text: "ok  \tgithub.com/x/y\t0.2s" }).status).toBe("pass");
    expect(evaluateShell({ ...base, text: "src/a.ts(3,1): error TS2322: no" }).status).toBe("fail");
  });

  it("treats runs without tests as unknown", () => {
    expect(
      evaluateShell({ ...base, text: "No test files found, exiting with code 1" }).status,
    ).toBe("unknown");
    expect(evaluateShell({ ...base, text: "collected 0 items" }).status).toBe("unknown");
  });

  it("does not trust a pass summary in output whose tail was cut off", () => {
    expect(
      evaluateShell({ ...base, text: "PASS a.test.ts\n5 passed", truncated: true }).status,
    ).toBe("unknown");
    // Failure evidence is enough even when truncated.
    expect(evaluateShell({ ...base, text: "FAIL a.test.ts", truncated: true }).status).toBe("fail");
  });

  it("ignores exit codes of masked commands", () => {
    expect(evaluateShell({ ...base, masked: true, text: "Exit code: 0\nOutput:\n" }).status).toBe(
      "unknown",
    );
  });

  it("uses the error flag only where the agent sets it reliably", () => {
    expect(evaluateShell({ ...base, reliableFlag: true, text: "" }).status).toBe("pass");
    expect(evaluateShell({ ...base, reliableFlag: false, text: "" }).status).toBe("unknown");
    expect(evaluateShell({ ...base, reliableFlag: true, isError: true, text: "" }).status).toBe(
      "fail",
    );
    expect(evaluateShell({ ...base, reliableFlag: true, truncated: true, text: "" }).status).toBe(
      "unknown",
    );
  });

  it("handles timeouts, background and watch runs", () => {
    expect(evaluateShell({ ...base, text: "Command timed out after 2m" }).status).toBe("fail");
    expect(evaluateShell({ ...base, background: true, text: "5 passed" }).status).toBe("unknown");
    expect(evaluateShell({ ...base, watch: true, text: "5 passed" }).status).toBe("unknown");
  });

  it("only uses strong markers for commands that are not checks", () => {
    const cmd = { ...base, check: null };
    expect(evaluateShell({ ...cmd, text: "bash: foo: command not found" }).status).toBe("fail");
    expect(evaluateShell({ ...cmd, text: "1 error found in the logs" }).status).toBe("unknown");
  });

  it("strips ANSI colors and CRLF before matching", () => {
    const { text } = cleanResultText("\u001b[31mFAIL\u001b[39m src/a.test.ts\r\n");
    expect(text).toBe("FAIL src/a.test.ts\n");
    expect(evaluateShell({ ...base, text }).status).toBe("fail");
  });

  it("recognizes the truncation marker", () => {
    expect(cleanResultText("head\n…[truncated 1,234 bytes]").truncated).toBe(true);
    expect(cleanResultText("head").truncated).toBe(false);
  });
});

describe("user rejections", () => {
  it("detects declined and cancelled tool calls", () => {
    const o = { agent: "claude-code", isError: true };
    expect(
      isUserRejection(
        "The user doesn't want to proceed with this tool use. The tool use was rejected",
        o,
      ),
    ).toBe(true);
    expect(isUserRejection("Error: file not found", o)).toBe(false);
    expect(isUserRejection("Tool call cancelled", { agent: "gemini-cli", isError: true })).toBe(
      true,
    );
    expect(isUserRejection("Tool call cancelled", { agent: "gemini-cli", isError: false })).toBe(
      false,
    );
  });
});

const tc = (
  name: string,
  kind: ToolCallPart["kind"],
  args: Record<string, unknown>,
): ToolCallPart => ({
  type: "tool_call",
  id: "x",
  name,
  kind,
  arguments: args,
});

describe("edits", () => {
  it("parses Codex patch envelopes", () => {
    const p = parsePatch(
      "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n--- sql comment\n+new\n*** Delete File: src/b.test.ts\n*** End Patch",
    );
    expect(p?.files).toEqual([
      { path: "src/a.ts", op: "write" },
      { path: "src/b.test.ts", op: "delete" },
    ]);
    expect(p?.added).toBe("new");
    expect(p?.removed).toBe("old\n-- sql comment");
  });

  it("parses unified diffs", () => {
    const p = parsePatch(
      "--- a/src/x.py\n+++ b/src/x.py\n@@ -1 +1 @@\n-a\n+b\n--- a/old.py\n+++ /dev/null",
    );
    expect(p?.files).toEqual([
      { path: "src/x.py", op: "write" },
      { path: "old.py", op: "delete" },
    ]);
  });

  it("normalizes edit tools across agents", () => {
    expect(
      editFromCall(
        tc("Edit", "edit", { file_path: "a.ts", old_string: "x", new_string: "y" }),
        null,
      ),
    ).toMatchObject({ files: [{ path: "a.ts" }], added: "y", removed: "x" });
    expect(
      editFromCall(
        tc("MultiEdit", "edit", {
          file_path: "a.ts",
          edits: [
            { old_string: "1", new_string: "2" },
            { old_string: "3", new_string: "4" },
          ],
        }),
        null,
      ),
    ).toMatchObject({ added: "2\n4", removed: "1\n3" });
    expect(
      editFromCall(tc("edit", "edit", { filePath: "S.tsx", oldString: "a", newString: "b" }), null),
    ).toMatchObject({ files: [{ path: "S.tsx" }], added: "b" });
    expect(
      editFromCall(
        tc("apply_patch", "edit", {
          input: "*** Begin Patch\n*** Add File: n.go\n+package n\n*** End Patch",
        }),
        null,
      ),
    ).toMatchObject({ files: [{ path: "n.go", op: "write" }], added: "package n" });
    expect(
      editFromCall(tc("ide.write_file", "mcp", { path: "a.rs", content: "fn main(){}" }), null),
    ).toMatchObject({ lowConfidence: true });
    expect(editFromCall(tc("github.search", "mcp", { q: "x" }), null)).toBeNull();
    expect(editFromCall(tc("Read", "read", { file_path: "a.ts" }), null)).toBeNull();
  });

  it("finds edits made through the shell", () => {
    const cmd = parseCommand(
      "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: a.ts\n+x\n*** End Patch\nEOF",
    );
    const e = editFromCall(tc("shell", "shell", { command: cmd.raw }), cmd);
    expect(e?.files).toEqual([{ path: "a.ts", op: "write" }]);
    expect(e?.viaShell).toBe(true);
  });

  it("classifies code, test and generated paths", () => {
    expect(isCodePath("src/a.ts")).toBe(true);
    expect(isCodePath("")).toBe(true);
    expect(isCodePath("README.md")).toBe(false);
    expect(isCodePath("pnpm-lock.yaml")).toBe(false);
    expect(isCodePath("dist/index.js")).toBe(false);
    expect(isCodePath("config.yaml")).toBe(false);
    expect(isTestPath("src/a.test.ts")).toBe(true);
    expect(isTestPath("tests/test_http.py")).toBe(true);
    expect(isTestPath("pkg/retry_test.go")).toBe(true);
    expect(isTestPath("src/a.ts")).toBe(false);
  });

  it("detects newly introduced test skips only", () => {
    const mk = (path: string, added: string, removed = "") => ({
      files: [{ path, op: "write" as const }],
      added,
      removed,
      viaShell: false,
      lowConfidence: false,
    });
    expect(tamperingIn(mk("src/a.test.ts", "it.skip('retries', () => {"))).toContain("it.skip(");
    expect(tamperingIn(mk("tests/test_a.py", "@pytest.mark.skip(reason='flaky')"))).toContain(
      "skip",
    );
    expect(
      tamperingIn(mk("src/a.test.ts", "it.skip('retries', () => {", "it.skip('retries', () => {")),
    ).toBeNull();
    expect(tamperingIn(mk("src/a.ts", "it.skip('x')"))).toBeNull();
  });
});
