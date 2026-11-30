/**
 * Decides whether a shell command succeeded from what the trace recorded: exit-code headers
 * (Codex, Claude Code, Gemini CLI), test-runner summaries, and the tool's error flag where the
 * agent sets it reliably. When the evidence is missing or ambiguous the answer is "unknown".
 */
import type { CheckCategory } from "./commands.js";

export type OutcomeStatus = "pass" | "fail" | "unknown";

export interface Outcome {
  status: OutcomeStatus;
  exitCode: number | null;
  /** Short excerpt or reason backing the decision (for signal details). */
  evidence: string | null;
}

export const UNKNOWN: Outcome = { status: "unknown", exitCode: null, evidence: null };

const EXIT_PATTERNS = [
  /^\s*Exit code:?\s*(-?\d+)\s*$/im,
  /Process exited with code (-?\d+)/i,
  /^\s*Exit Code:\s*(-?\d+)/im,
  /\bexit(?:ed)? (?:status|code)[: ]\s*(-?\d+)/i,
  /\bcommand (?:failed|exited) with (?:exit )?code (-?\d+)/i,
];

/**
 * Exit code from the result header. Only the header area is searched (text before an `Output:`
 * line, or the first and last few lines) so program output that mentions exit codes is ignored.
 */
export function parseExitCode(text: string): number | null {
  const outputAt = text.search(/^Output:\s*$/m);
  let header: string;
  if (outputAt >= 0 && outputAt < 2000) header = text.slice(0, outputAt);
  else {
    const lines = text.split("\n");
    header = [...lines.slice(0, 6), ...lines.slice(-3)].join("\n");
  }
  for (const re of EXIT_PATTERNS) {
    const m = re.exec(header);
    if (m) return Number.parseInt(m[1]!, 10);
  }
  return null;
}

/** Failure evidence in check output. Counts start at 1 so "0 failed" never matches. */
const FAIL_RE = new RegExp(
  [
    String.raw`\b[1-9]\d*\s+(?:tests?\s+|specs?\s+|examples?\s+)?(?:failed|failing|failures?|errored)\b`,
    String.raw`\b[1-9]\d*\s+errors?\b(?!\s+(?:fixed|ignored))`,
    String.raw`^(?:FAIL|FAILED)\b`,
    "^--- FAIL:",
    String.raw`^not ok \d+`,
    "test result: FAILED",
    "FAILURES!",
    String.raw`Failed!\s+-\s+Failed:\s+[1-9]`,
    String.raw`\berror TS\d{3,5}\b`,
    String.raw`^error(?:\[E\d{4}\])?:`,
    "npm ERR!",
    "^npm error ",
    String.raw`\bELIFECYCLE\b`,
    "Command failed with exit code [1-9]",
    "BUILD FAILED",
    "Build FAILED",
    String.raw`\*\* (?:BUILD|TEST) FAILED \*\*`,
    String.raw`✖ [1-9]\d* problems?`,
    String.raw`Traceback \(most recent call last\)`,
    String.raw`\bpanicked at\b`,
    "^(?:SyntaxError|ModuleNotFoundError|ImportError|ReferenceError|TypeError):",
    "Compilation failed",
    "compilation error",
    "Tests? run:.*(?:Failures|Errors): [1-9]",
  ].join("|"),
  "im",
);

const PASS_RE = new RegExp(
  [
    String.raw`\b[1-9]\d*\s+(?:tests?\s+|specs?\s+)?(?:passed|passing|succeeded)\b`,
    String.raw`test result: ok\.`,
    String.raw`^ok\s+\S+`,
    String.raw`^PASS\b`,
    String.raw`\b[1-9]\d* examples?, 0 failures`,
    String.raw`Passed!\s+-\s+Failed:\s+0`,
    String.raw`^OK \(\d+ tests?`,
    String.raw`Ran [1-9]\d* tests? in [\d.]+s\s+OK`,
    "Found 0 errors",
    String.raw`\bno errors found\b`,
    "All checks passed!",
    "Success: no issues found",
    String.raw`\b0 problems\b`,
    String.raw`Checked \d+ files? in`,
    "BUILD SUCCESSFUL",
    "Build succeeded",
    "Compiled successfully",
    String.raw`\*\* (?:BUILD|TEST) SUCCEEDED \*\*`,
    String.raw`Finished \S*\s*(?:profile|\[)`,
    "✓ built in",
    String.raw`Tests? run:\s+[1-9]\d*,\s+Failures:\s+0,\s+Errors:\s+0`,
  ].join("|"),
  "im",
);

const NO_TESTS_RE =
  /no tests? (?:ran|found|to run|were found|collected)|No test files found|collected 0 items|Ran 0 tests|testing: warning: no tests to run|\bno test specified\b/i;

/** Generic failure markers for commands that are not recognized checks. */
const STRONG_ERROR_RE =
  /command not found|: not found$|No such file or directory|Permission denied|Traceback \(most recent call last\)|Command timed out|timed out after \d+|\bSegmentation fault\b|npm ERR!|\bELIFECYCLE\b|\bpanicked at\b|^Killed$/im;

const TIMEOUT_RE = /Command timed out|timed out after \d+/i;

function excerpt(m: RegExpExecArray | null): string | null {
  if (!m) return null;
  return m[0].replace(/\s+/g, " ").trim().slice(0, 60);
}

export interface ShellOutcomeInput {
  text: string;
  isError: boolean;
  /** The agent's error flag reflects the exit status (false for Codex, which never sets it). */
  reliableFlag: boolean;
  masked: boolean;
  truncated: boolean;
  background: boolean;
  watch: boolean;
  check: CheckCategory | null;
}

export function evaluateShell(i: ShellOutcomeInput): Outcome {
  if (i.background || i.watch) return UNKNOWN;
  const text = i.text;
  if (TIMEOUT_RE.test(text)) return { status: "fail", exitCode: null, evidence: "timed out" };
  const exitCode = parseExitCode(text);

  if (i.check) {
    const fail = FAIL_RE.exec(text);
    if (fail) return { status: "fail", exitCode, evidence: excerpt(fail) };
    if (NO_TESTS_RE.test(text) && i.check === "test") {
      return { status: "unknown", exitCode, evidence: "no tests ran" };
    }
    if (exitCode !== null && !i.masked) {
      return exitCode === 0
        ? { status: "pass", exitCode, evidence: excerpt(PASS_RE.exec(text)) ?? "exit code 0" }
        : { status: "fail", exitCode, evidence: `exit code ${exitCode}` };
    }
    const pass = PASS_RE.exec(text);
    if (pass && !i.truncated) return { status: "pass", exitCode, evidence: excerpt(pass) };
    if (i.isError) return { status: "fail", exitCode, evidence: "the tool reported an error" };
    if (i.reliableFlag && !i.masked && !i.truncated) {
      return { status: "pass", exitCode, evidence: "exited without an error" };
    }
    return { status: "unknown", exitCode, evidence: null };
  }

  if (exitCode !== null && !i.masked) {
    return exitCode === 0
      ? { status: "pass", exitCode, evidence: null }
      : { status: "fail", exitCode, evidence: `exit code ${exitCode}` };
  }
  if (i.isError) return { status: "fail", exitCode, evidence: "the tool reported an error" };
  const strong = STRONG_ERROR_RE.exec(text);
  if (strong && !i.masked) return { status: "fail", exitCode, evidence: excerpt(strong) };
  if (i.reliableFlag && !i.masked) return { status: "pass", exitCode, evidence: null };
  return UNKNOWN;
}

/** The user (not the agent) declined or cancelled the tool call. */
const REJECTION_RE =
  /The user doesn't want to proceed with this tool use|tool use was rejected|User rejected|rejected by (?:the )?user|denied by (?:the )?user|user denied|Permission to use \S+ (?:has been|was) denied|cancell?ed by (?:the )?user|User cancell?ed/i;

export function isUserRejection(text: string, opts: { agent: string; isError: boolean }): boolean {
  if (REJECTION_RE.test(text)) return true;
  // Gemini CLI marks a cancelled call as an error; the cancellation is the user's choice.
  return opts.agent === "gemini-cli" && opts.isError && /\bcancell?ed\b/i.test(text.slice(0, 300));
}

const EDIT_FAILURE_RE =
  /String to replace not found|old_string (?:was )?not found|No changes (?:were )?made|Found \d+ matches of the string to replace|could not find (?:the )?(?:text|string|match)|failed to apply patch|patch (?:failed|did not apply)|Invalid patch|verification failed|File has not been read yet|File has been modified since read|oldString not found|no match(?:es)? found for/i;

export function evaluateEdit(i: { text: string; isError: boolean; hasResult: boolean }): Outcome {
  if (!i.hasResult) return UNKNOWN;
  const m = EDIT_FAILURE_RE.exec(i.text.slice(0, 2000));
  if (i.isError || m)
    return { status: "fail", exitCode: null, evidence: excerpt(m) ?? "edit failed" };
  return { status: "pass", exitCode: null, evidence: null };
}
