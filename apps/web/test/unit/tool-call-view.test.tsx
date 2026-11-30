import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Message, ToolCallPart, ToolKind, ToolMessage, Trace } from "@traces-host/format";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RowView } from "@/components/trace/message-parts";
import { type ToolsMode, ViewerPrefsContext } from "@/components/trace/shared";
import { ToolCallView } from "@/components/trace/tools/tool-call";
import { buildRows } from "@/lib/trace-rows";

const call = (name: string, kind: ToolKind, args: Record<string, unknown>): ToolCallPart => ({
  type: "tool_call",
  id: "c1",
  name,
  kind,
  arguments: args,
});

const result = (text: string, is_error = false, t: number | null = null): ToolMessage => ({
  role: "tool",
  tool_call_id: "c1",
  name: "x",
  is_error,
  content: [{ type: "text", text }],
  t,
});

const render = (node: ReactNode, tools: ToolsMode = "default") =>
  renderToStaticMarkup(
    <ViewerPrefsContext.Provider value={{ tools, expandReasoning: false, version: 0 }}>
      {node}
    </ViewerPrefsContext.Provider>,
  );

/** Visible text: tags stripped, entities decoded (enough for these assertions). */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

describe("ToolCallView", () => {
  it("renders edits as a diff with stats in the header", () => {
    const html = render(
      <ToolCallView
        call={call("Edit", "edit", {
          file_path: "src/http.ts",
          old_string: "const a = 1;\nconst b = 2;",
          new_string: "const a = 1;\nconst b = 3;",
        })}
        result={result("The file src/http.ts has been updated successfully.")}
      />,
    );
    expect(html).toContain("diff-del");
    expect(html).toContain("diff-add");
    expect(text(html)).toContain("Edited");
    expect(text(html)).toContain("+1");
    expect(text(html)).toContain("−1");
    // Success boilerplate is a one-line note, not an output block.
    expect(html).not.toContain(">output<");
    expect(text(html)).toContain("has been updated successfully");
  });

  it("renders numbered reads with a gutter and without the number prefixes", () => {
    const html = render(
      <ToolCallView
        call={call("Read", "read", { file_path: "/w/src/http.ts" })}
        result={result("    41→export async function retry() {\n    42→  return 1;\n    43→}")}
      />,
    );
    expect(html).toContain("code-ln");
    expect(html).toContain('data-ln="41"');
    expect(html).not.toContain("→");
    expect(text(html)).toContain("L41–43");
  });

  it("collapses long output behind a 'Show all' button", () => {
    const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const html = render(
      <ToolCallView call={call("Bash", "shell", { command: "seq 100" })} result={result(long)} />,
    );
    expect(text(html)).toContain("Show all 100 lines");
    expect(text(html)).toContain("line 15");
    expect(text(html)).not.toContain("line 16");
    expect(text(html)).not.toContain("line 99");
  });

  it("shows exit codes and strips agent headers from shell output", () => {
    const html = render(
      <ToolCallView
        call={call("exec_command", "shell", { cmd: "pnpm test", workdir: "/workspace/app" })}
        result={result("Exit code: 1\nWall time: 3 seconds\nOutput:\nFAIL src/date.test.ts")}
      />,
    );
    expect(text(html)).toContain("Exit 1");
    expect(text(html)).toContain("FAIL src/date.test.ts");
    expect(text(html)).not.toContain("Wall time:");
    expect(text(html)).toContain("/workspace/app");
  });

  it("renders todo lists as an open checklist by default", () => {
    const html = render(
      <ToolCallView
        call={call("TodoWrite", "todo", {
          todos: [
            { content: "Write tests", status: "completed" },
            { content: "Fix bug", status: "in_progress" },
          ],
        })}
        result={result("Todos have been modified successfully.")}
      />,
    );
    expect(html).toMatch(/<details[^>]*open=""/);
    expect(html).toContain("line-through");
    expect(text(html)).toContain("Done: ");
    expect(text(html)).toContain("1/2 done");
    // Success boilerplate from the tool is hidden.
    expect(text(html)).not.toContain("modified successfully");
  });

  it("respects the viewer's collapse-all mode", () => {
    const html = render(
      <ToolCallView
        call={call("TodoWrite", "todo", { todos: [{ content: "A", status: "pending" }] })}
      />,
      "collapsed",
    );
    expect(html).not.toMatch(/<details[^>]*open=""/);
  });

  it("renders questions and the user's answer", () => {
    const html = render(
      <ToolCallView
        call={call("AskUserQuestion", "ask_user", {
          questions: [
            {
              header: "DB",
              question: "Which database?",
              options: [{ label: "Postgres", description: "Relational" }],
            },
          ],
        })}
        result={result('User has answered: "Which database?"="Postgres"')}
      />,
    );
    expect(text(html)).toContain("Which database?");
    expect(text(html)).toContain("Postgres — Relational");
    expect(text(html)).toContain("Answer");
  });

  it("renders MCP calls with server tag and argument table, and pretty-prints JSON output", () => {
    const html = render(
      <ToolCallView
        call={call("mcp__github__create_issue", "mcp", { title: "Bug", labels: ["a", "b"] })}
        result={result('{"number":12,"url":"https://github.com/x/y/issues/12"}')}
      />,
    );
    expect(text(html)).toContain("create_issue");
    expect(text(html)).toContain("github");
    expect(html).toContain("<dt");
    expect(text(html)).toContain('"number": 12');
  });

  it("shows the duration when the result arrives a second or more later", () => {
    const html = render(
      <ToolCallView
        call={call("Bash", "shell", { command: "sleep 3" })}
        result={result("", false, 5_000)}
        startedAt={2_000}
      />,
    );
    expect(text(html)).toContain("3s");
  });

  it("never renders javascript: links from web tool arguments", () => {
    const html = render(
      <ToolCallView call={call("WebFetch", "web", { url: "javascript:alert(1)" })} />,
    );
    expect(html).not.toContain('href="javascript');
  });
});

describe("buildRows continued flag", () => {
  const asst = (model: string | null): Message => ({
    role: "assistant",
    model,
    usage: null,
    content: [{ type: "text", text: "x" }],
    t: null,
  });
  const user: Message = { role: "user", content: [{ type: "text", text: "hi" }], t: null };

  it("marks back-to-back assistant messages of the same turn and model", () => {
    const { rows } = buildRows([user, asst("m"), asst("m"), asst("other"), user, asst("other")]);
    expect(rows.map((r) => (r.kind === "assistant" ? r.continued : r.kind))).toEqual([
      "user",
      false,
      true,
      false,
      "user",
      false,
    ]);
  });

  it("hides the header (visually) on continued messages", () => {
    const { rows } = buildRows([user, asst("m"), asst("m")]);
    const html = render(<RowView row={rows[2]!} />);
    expect(html).toContain("sr-only");
  });
});

describe("fixture traces", () => {
  const root = fileURLToPath(new URL("../../../../fixtures/", import.meta.url));
  const agents = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());

  it.each(agents.map((d) => d.name))("%s renders every row without throwing", (agent) => {
    let trace: Trace;
    try {
      trace = JSON.parse(readFileSync(`${root}${agent}/expected.trace.json`, "utf8")) as Trace;
    } catch {
      return; // fixture dir without an expected trace
    }
    const { rows } = buildRows(trace.messages, trace.subagents);
    expect(rows.length).toBeGreaterThan(0);
    for (const mode of ["default", "expanded"] as const) {
      const html = render(
        rows.map((r) => <RowView key={r.key} row={r} />),
        mode,
      );
      expect(html.length).toBeGreaterThan(0);
    }
  });
});
