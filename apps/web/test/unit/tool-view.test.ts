import type { ToolCallPart, ToolKind, ToolMessage } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import {
  describeToolCall,
  editModel,
  mcpName,
  parseNumberedLines,
  parseShellOutput,
  prettyJson,
  questionList,
  safeUrl,
  shellCommand,
  shortenPath,
  stripAnsi,
  todoList,
  unwrapToolError,
} from "@/lib/tool-view";

const call = (name: string, kind: ToolKind, args: Record<string, unknown>): ToolCallPart => ({
  type: "tool_call",
  id: "c1",
  name,
  kind,
  arguments: args,
});

const result = (text: string, is_error = false): ToolMessage => ({
  role: "tool",
  tool_call_id: "c1",
  name: "x",
  is_error,
  content: [{ type: "text", text }],
  t: null,
});

describe("shellCommand", () => {
  it("reads command / cmd strings", () => {
    expect(shellCommand({ command: "npm test" })).toBe("npm test");
    expect(shellCommand({ cmd: "pnpm test", workdir: "/w" })).toBe("pnpm test");
  });

  it("unwraps bash -lc argv and quotes other argv", () => {
    expect(shellCommand({ command: ["bash", "-lc", "ls -la && pwd"] })).toBe("ls -la && pwd");
    expect(shellCommand({ command: ["git", "commit", "-m", "fix it"] })).toBe(
      "git commit -m 'fix it'",
    );
  });

  it("uses a lone raw input (Codex freeform exec)", () => {
    expect(shellCommand({ input: "pnpm test --run" })).toBe("pnpm test --run");
    expect(shellCommand({ input: "x", other: 1 })).toBeNull();
  });
});

describe("parseShellOutput", () => {
  it("splits the Codex unified-exec header", () => {
    const out = parseShellOutput(
      "Chunk ID: ab12\nWall time: 1.25 seconds\nProcess exited with code 2\nOriginal token count: 4\nOutput:\nFAIL x\n",
    );
    expect(out).toEqual({ body: "FAIL x\n", exitCode: 2, wallTime: "1.3s" });
  });

  it("splits the older Codex 'Exit code:' header", () => {
    expect(parseShellOutput("Exit code: 0\nWall time: 0.2 seconds\nOutput:\nok")).toEqual({
      body: "ok",
      exitCode: 0,
      wallTime: "200ms",
    });
  });

  it("parses Codex JSON output", () => {
    expect(
      parseShellOutput(
        JSON.stringify({ output: "hi\n", metadata: { exit_code: 1, duration_seconds: 12 } }),
      ),
    ).toEqual({ body: "hi\n", exitCode: 1, wallTime: "12s" });
  });

  it("parses Claude Code 'Exit code N' failures", () => {
    expect(parseShellOutput("Exit code 1\nnpm ERR! missing script")).toEqual({
      body: "npm ERR! missing script",
      exitCode: 1,
      wallTime: null,
    });
  });

  it("parses Gemini's labelled output", () => {
    const text =
      "Command: npm test\nDirectory: (root)\nOutput: 3 failing\nmore\nError: (none)\nExit Code: 1\nSignal: (none)\nBackground PIDs: (none)";
    expect(parseShellOutput(text)).toEqual({
      body: "3 failing\nmore",
      exitCode: 1,
      wallTime: null,
    });
  });

  it("leaves ordinary output alone", () => {
    expect(parseShellOutput("42 passing")).toEqual({
      body: "42 passing",
      exitCode: null,
      wallTime: null,
    });
  });
});

describe("parseNumberedLines", () => {
  it("strips Claude Code arrow prefixes and keeps the start line", () => {
    expect(parseNumberedLines("    12→const a = 1;\n    13→\n    14→export { a };")).toEqual({
      startLine: 12,
      endLine: 14,
      code: "const a = 1;\n\nexport { a };",
      trailing: null,
    });
  });

  it("supports tab and Codex L-prefix formats", () => {
    expect(parseNumberedLines("1\tfoo\n2\t\tbar")?.code).toBe("foo\n\tbar");
    expect(parseNumberedLines("L5: x\nL6: y")).toMatchObject({ startLine: 5, code: "x\ny" });
  });

  it("keeps a short trailing note and rejects mostly-unnumbered text", () => {
    expect(parseNumberedLines("1→a\n2→b\n\n(file truncated)")?.trailing).toBe("(file truncated)");
    expect(parseNumberedLines("1→a\nfoo\nbar\nbaz")).toBeNull();
    expect(parseNumberedLines("export const x = 1;")).toBeNull();
  });

  it("stops at non-consecutive numbers", () => {
    expect(parseNumberedLines("1→a\n2→b\n9→c")).toBeNull();
  });
});

describe("small text helpers", () => {
  it("strips ANSI escapes and tool_use_error wrappers", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m ok")).toBe("red ok");
    expect(unwrapToolError("<tool_use_error>File not found</tool_use_error>")).toBe(
      "File not found",
    );
  });

  it("pretty-prints compact JSON only", () => {
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson('{\n  "a": 1\n}')).toBeNull();
    expect(prettyJson("not json")).toBeNull();
    expect(prettyJson("{broken")).toBeNull();
  });

  it("shortens long paths from the left", () => {
    expect(shortenPath("src/a.ts")).toBe("src/a.ts");
    const p = "/Users/someone/projects/very/deeply/nested/folder/structure/src/lib/diff.ts";
    const s = shortenPath(p, 30);
    expect(s.startsWith("…/")).toBe(true);
    expect(s.endsWith("src/lib/diff.ts")).toBe(true);
    expect(s.length).toBeLessThanOrEqual(30);
  });

  it("parses MCP tool names", () => {
    expect(mcpName("mcp__github__create_issue")).toEqual({
      server: "github",
      tool: "create_issue",
    });
    expect(mcpName("Read")).toBeNull();
  });

  it("allows only http(s) URLs", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("not a url")).toBeNull();
  });
});

describe("todoList", () => {
  it("normalizes Claude TodoWrite", () => {
    expect(
      todoList({
        todos: [
          { content: "Write tests", status: "completed", activeForm: "Writing tests" },
          { content: "Fix bug", status: "in_progress" },
          { content: "Ship", status: "pending" },
        ],
      }),
    ).toEqual({
      items: [
        { text: "Write tests", status: "completed" },
        { text: "Fix bug", status: "in_progress" },
        { text: "Ship", status: "pending" },
      ],
      note: null,
    });
  });

  it("normalizes Codex update_plan and Gemini write_todos", () => {
    expect(
      todoList({ explanation: "Plan", plan: [{ step: "Read code", status: "in-progress" }] }),
    ).toEqual({ items: [{ text: "Read code", status: "in_progress" }], note: "Plan" });
    expect(todoList({ todos: [{ description: "A", status: "cancelled" }] })?.items).toEqual([
      { text: "A", status: "cancelled" },
    ]);
  });

  it("returns null for unrelated arguments", () => {
    expect(todoList({ subject: "x" })).toBeNull();
    expect(todoList({ todos: [{ weird: 1 }] })).toBeNull();
  });
});

describe("questionList", () => {
  it("normalizes AskUserQuestion", () => {
    expect(
      questionList({
        questions: [
          {
            question: "Which DB?",
            header: "Database",
            multiSelect: false,
            options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }],
          },
        ],
      }),
    ).toEqual([
      {
        header: "Database",
        question: "Which DB?",
        multiSelect: false,
        options: [
          { label: "Postgres", description: "Relational" },
          { label: "SQLite", description: null },
        ],
      },
    ]);
  });

  it("accepts a single question with string options", () => {
    expect(questionList({ question: "Proceed?", options: ["yes", "no"] })?.[0]?.options).toEqual([
      { label: "yes", description: null },
      { label: "no", description: null },
    ]);
    expect(questionList({ foo: "bar" })).toBeNull();
  });
});

describe("editModel", () => {
  it("diffs old/new strings across agents' key names", () => {
    for (const args of [
      { file_path: "a.ts", old_string: "x\ny", new_string: "x\nz" },
      { filePath: "a.ts", oldString: "x\ny", newString: "x\nz" },
      { path: "a.ts", oldText: "x\ny", newText: "x\nz" },
    ]) {
      const m = editModel(call("Edit", "edit", args));
      expect(m).toMatchObject({ type: "diff", added: 1, removed: 1 });
      if (m?.type === "diff") expect(m.files[0]?.path).toBe("a.ts");
    }
  });

  it("joins MultiEdit edits with separators", () => {
    const m = editModel(
      call("MultiEdit", "edit", {
        file_path: "a.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d", replace_all: true },
        ],
      }),
    );
    expect(m?.type).toBe("diff");
    if (m?.type !== "diff") return;
    expect(m.files[0]!.lines!.map((l) => l.type)).toEqual(["del", "add", "hunk", "del", "add"]);
    expect(m.files[0]!.replaceAll).toBe(true);
    expect([m.added, m.removed]).toEqual([2, 2]);
  });

  it("parses patch arguments", () => {
    const m = editModel(
      call("apply_patch", "edit", {
        input: "*** Begin Patch\n*** Update File: src/date.ts\n@@\n-old\n+new\n*** End Patch\n",
      }),
    );
    expect(m).toMatchObject({ type: "diff", added: 1, removed: 1 });
  });

  it("models writes with a line count", () => {
    expect(editModel(call("Write", "write", { file_path: "a.py", content: "a\nb\n" }))).toEqual({
      type: "write",
      path: "a.py",
      content: "a\nb\n",
      lines: 2,
    });
    expect(editModel(call("write", "write", { path: "x/__init__.py", content: "" }))).toMatchObject(
      { type: "write", lines: 0 },
    );
  });
});

describe("describeToolCall", () => {
  it("describes shell calls with the description, exit code and raw name", () => {
    const d = describeToolCall(
      call("Bash", "shell", { command: "npm test -- retry", description: "Run retry tests" }),
      result("Exit code 1\n1 failing", true),
    );
    expect(d).toMatchObject({
      display: "shell",
      verb: "Ran",
      summary: "Run retry tests",
      summaryMono: false,
      exitCode: 1,
      showName: true,
    });
    expect(describeToolCall(call("exec_command", "shell", { cmd: "pnpm test" }))).toMatchObject({
      summary: "pnpm test",
      summaryMono: true,
    });
  });

  it("treats a shell apply_patch heredoc as an edit", () => {
    const d = describeToolCall(
      call("shell", "shell", {
        command: [
          "bash",
          "-lc",
          "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\nEOF",
        ],
      }),
    );
    expect(d).toMatchObject({ display: "edit", verb: "Edited", summary: "a.ts" });
    expect(d.edit).toMatchObject({ added: 1, removed: 1 });
  });

  it("describes reads with path and line range", () => {
    const d = describeToolCall(
      call("Read", "read", { file_path: "/w/src/http.ts" }),
      result("   10→a\n   11→b\n   12→c"),
    );
    expect(d).toMatchObject({ verb: "Read", summary: "/w/src/http.ts", range: "L10–12" });
    expect(
      describeToolCall(call("read_file", "read", { absolute_path: "/w/server.ts" })).summary,
    ).toBe("/w/server.ts");
  });

  it("describes searches as pattern + location", () => {
    expect(
      describeToolCall(call("Grep", "search", { pattern: "retry\\(", path: "src", glob: "*.ts" }))
        .summary,
    ).toBe("retry\\(  in src  (*.ts)");
    expect(describeToolCall(call("Glob", "search", { pattern: "**/Signup*" })).verb).toBe(
      "Found files",
    );
    expect(describeToolCall(call("LS", "search", { path: "/w" })).verb).toBe("Listed");
  });

  it("describes web, subagent, todo, ask_user and mcp calls", () => {
    expect(
      describeToolCall(call("WebFetch", "web", { url: "https://example.com/docs/", prompt: "x" })),
    ).toMatchObject({ verb: "Fetched", summary: "example.com/docs" });
    expect(describeToolCall(call("WebSearch", "web", { query: "vitest mocks" }))).toMatchObject({
      verb: "Searched web",
      summary: "vitest mocks",
      summaryMono: false,
    });
    expect(
      describeToolCall(
        call("Agent", "subagent", {
          subagent_type: "Explore",
          description: "Find retry callers",
          prompt: "…",
        }),
      ),
    ).toMatchObject({ verb: "Subagent", tag: "Explore", summary: "Find retry callers" });
    expect(
      describeToolCall(
        call("TodoWrite", "todo", {
          todos: [
            { content: "A", status: "completed" },
            { content: "B", status: "in_progress" },
          ],
        }),
      ),
    ).toMatchObject({ verb: "Updated todos", summary: "1/2 done · B", defaultOpen: true });
    expect(
      describeToolCall(call("AskUserQuestion", "ask_user", { questions: [{ question: "Q?" }] })),
    ).toMatchObject({ verb: "Asked user", summary: "Q?", defaultOpen: true });
    expect(
      describeToolCall(call("mcp__github__create_issue", "mcp", { title: "Bug" })),
    ).toMatchObject({ verb: "create_issue", tag: "github", summary: "Bug" });
  });

  it("falls back to the raw tool name for unknown tools", () => {
    expect(describeToolCall(call("frobnicate", "other", { target: "x" }))).toMatchObject({
      verb: "frobnicate",
      summary: "x",
      showName: false,
      defaultOpen: false,
    });
  });
});
