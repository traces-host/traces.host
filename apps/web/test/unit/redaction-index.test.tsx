import type { Message, Subagent } from "@traces-host/format";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { diffReveal } from "@/components/trace/tools/diff-view";
import { ToolCallView } from "@/components/trace/tools/tool-call";
import { type DiffLine, foldContext } from "@/lib/diff";
import { hasPlaceholderOf, placeholderCategories } from "@/lib/placeholders";
import {
  buildRedactionIndex,
  containsPlaceholder,
  nextRedactionTarget,
  type RedactionStops,
  redactionPosition,
  redactionStops,
} from "@/lib/redaction-index";
import { buildRows } from "@/lib/trace-rows";

const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
  t: null,
});

const assistant = (
  text: string,
  calls: { id: string; args: Record<string, unknown> }[] = [],
): Message => ({
  role: "assistant",
  model: "m",
  usage: null,
  t: null,
  content: [
    { type: "text", text },
    ...calls.map((c) => ({
      type: "tool_call" as const,
      id: c.id,
      name: "Bash",
      kind: "shell" as const,
      arguments: c.args,
    })),
  ],
});

const tool = (id: string, text: string): Message => ({
  role: "tool",
  tool_call_id: id,
  name: "Bash",
  is_error: false,
  content: [{ type: "text", text }],
  t: null,
});

const subagent = (parent: string, messages: Message[]): Subagent => ({
  id: `sub-${parent}`,
  parent_tool_call_id: parent,
  agent_type: null,
  models: [],
  usage: null,
  messages,
  subagents: [],
});

describe("placeholder categories", () => {
  it("lists categories in order, including file-content details", () => {
    expect(
      placeholderCategories(
        "a [REDACTED_EMAIL_1] b [REDACTED_HOME_PATH_2] [REDACTED_FILE_CONTENT: .env]",
      ),
    ).toEqual(["EMAIL", "HOME_PATH", "FILE_CONTENT"]);
    expect(placeholderCategories("nothing here")).toEqual([]);
  });

  it("matches a category or any placeholder", () => {
    const text = "key [REDACTED_SECRET_AWS_ACCESS_KEY_1]";
    expect(hasPlaceholderOf(text, null)).toBe(true);
    expect(hasPlaceholderOf(text, "SECRET_AWS_ACCESS_KEY")).toBe(true);
    expect(hasPlaceholderOf(text, "EMAIL")).toBe(false);
    expect(hasPlaceholderOf("plain", null)).toBe(false);
  });
});

describe("buildRedactionIndex", () => {
  it("counts placeholders per row, including tool arguments, results and subagents", () => {
    const messages: Message[] = [
      user("hi [REDACTED_EMAIL_1]"),
      assistant("no redactions"),
      assistant("running", [{ id: "c1", args: { command: "cat /Users/[REDACTED_USERNAME_1]/x" } }]),
      tool("c1", "[REDACTED_EMAIL_1] and [REDACTED_EMAIL_2]"),
      assistant("spawn", [{ id: "c2", args: { prompt: "go" } }]),
      user("bye"),
    ];
    const subs = [subagent("c2", [user("nested [REDACTED_PHONE_1]")])];
    const { rows } = buildRows(messages, subs);
    const index = buildRedactionIndex(rows);

    expect(index.total).toBe(5);
    expect(index.entries.map((e) => [e.row, e.total])).toEqual([
      [0, 1],
      [2, 3],
      [3, 1],
    ]);
    expect(index.entries[1]!.counts.get("EMAIL")).toBe(2);
    expect(index.entries[1]!.counts.get("USERNAME")).toBe(1);
    expect(index.categories).toEqual([
      { category: "EMAIL", count: 3 },
      { category: "PHONE", count: 1 },
      { category: "USERNAME", count: 1 },
    ]);
  });

  it("is empty for a trace without placeholders", () => {
    const { rows } = buildRows([user("a"), assistant("b")]);
    expect(buildRedactionIndex(rows)).toEqual({ entries: [], total: 0, categories: [] });
  });

  it("finds placeholders deep inside nested values", () => {
    expect(containsPlaceholder({ a: [{ b: "x [REDACTED_IP_1]" }] }, "IP")).toBe(true);
    expect(containsPlaceholder({ a: [{ b: "x [REDACTED_IP_1]" }] }, "EMAIL")).toBe(false);
    expect(containsPlaceholder(undefined, null)).toBe(false);
  });
});

describe("redactionStops", () => {
  const { rows } = buildRows([
    user("[REDACTED_EMAIL_1] [REDACTED_IP_1]"),
    assistant("[REDACTED_IP_2]"),
    user("[REDACTED_EMAIL_2] [REDACTED_EMAIL_3]"),
  ]);
  const index = buildRedactionIndex(rows);

  it("stops at every row with redactions when unfiltered", () => {
    expect(redactionStops(index, null)).toEqual({
      rows: [0, 1, 2],
      counts: [2, 1, 2],
      starts: [0, 2, 3],
      total: 5,
    });
  });

  it("skips rows without the filtered category", () => {
    expect(redactionStops(index, "EMAIL")).toEqual({
      rows: [0, 2],
      counts: [1, 2],
      starts: [0, 1],
      total: 3,
    });
    expect(redactionStops(index, "PHONE").total).toBe(0);
  });
});

describe("nextRedactionTarget", () => {
  const stops: RedactionStops = {
    rows: [2, 5, 9],
    counts: [2, 1, 3],
    starts: [0, 2, 3],
    total: 6,
  };

  it("starts from the first row on screen", () => {
    expect(nextRedactionTarget(stops, null, 1, 0)).toEqual({ stop: 0, chip: 0 });
    expect(nextRedactionTarget(stops, null, 1, 3)).toEqual({ stop: 1, chip: 0 });
    expect(nextRedactionTarget(stops, null, 1, 5)).toEqual({ stop: 1, chip: 0 });
    // Past the last stop: wrap to the first.
    expect(nextRedactionTarget(stops, null, 1, 10)).toEqual({ stop: 0, chip: 0 });
  });

  it("goes backwards from the row before the first one on screen", () => {
    expect(nextRedactionTarget(stops, null, -1, 9)).toEqual({ stop: 1, chip: "last" });
    expect(nextRedactionTarget(stops, null, -1, 20)).toEqual({ stop: 2, chip: "last" });
    // Before the first stop: wrap to the last.
    expect(nextRedactionTarget(stops, null, -1, 2)).toEqual({ stop: 2, chip: "last" });
  });

  it("steps through the chips of a stop before moving on", () => {
    expect(nextRedactionTarget(stops, { stop: 0, chip: 0, chips: 2 }, 1)).toEqual({
      stop: 0,
      chip: 1,
    });
    expect(nextRedactionTarget(stops, { stop: 0, chip: 1, chips: 2 }, 1)).toEqual({
      stop: 1,
      chip: 0,
    });
    expect(nextRedactionTarget(stops, { stop: 2, chip: 1, chips: 3 }, -1)).toEqual({
      stop: 2,
      chip: 0,
    });
    expect(nextRedactionTarget(stops, { stop: 2, chip: 0, chips: 3 }, -1)).toEqual({
      stop: 1,
      chip: "last",
    });
  });

  it("wraps around at both ends", () => {
    expect(nextRedactionTarget(stops, { stop: 2, chip: 2, chips: 3 }, 1)).toEqual({
      stop: 0,
      chip: 0,
    });
    expect(nextRedactionTarget(stops, { stop: 0, chip: 0, chips: 2 }, -1)).toEqual({
      stop: 2,
      chip: "last",
    });
  });

  it("moves on from a stop whose chips weren't found on the page", () => {
    expect(nextRedactionTarget(stops, { stop: 1, chip: 0, chips: 0 }, 1)).toEqual({
      stop: 2,
      chip: 0,
    });
    expect(nextRedactionTarget(stops, { stop: 1, chip: 0, chips: 0 }, -1)).toEqual({
      stop: 0,
      chip: "last",
    });
  });

  it("returns null when there is nothing to visit", () => {
    const empty: RedactionStops = { rows: [], counts: [], starts: [], total: 0 };
    expect(nextRedactionTarget(empty, null, 1)).toBeNull();
  });
});

describe("redactionPosition", () => {
  const stops: RedactionStops = { rows: [2, 5], counts: [2, 3], starts: [0, 2], total: 5 };

  it("adds the chip number to the redactions before the stop", () => {
    expect(redactionPosition(stops, { stop: 0, chip: 0, chips: 2 })).toBe(1);
    expect(redactionPosition(stops, { stop: 1, chip: 2, chips: 3 })).toBe(5);
  });

  it("clamps when the page shows more chips than the data holds", () => {
    expect(redactionPosition(stops, { stop: 0, chip: 4, chips: 5 })).toBe(2);
  });
});

describe("diffReveal", () => {
  const line = (type: DiffLine["type"], text: string): DiffLine => ({
    type,
    text,
    oldNo: null,
    newNo: null,
  });

  it("opens the folds that hide a matching placeholder", () => {
    const lines = [
      line("add", "start"),
      ...Array.from({ length: 10 }, (_, i) =>
        line("context", i === 5 ? "x [REDACTED_EMAIL_1]" : `c${i}`),
      ),
      line("del", "end"),
    ];
    const folded = foldContext(lines);
    const foldIndex = folded.findIndex((l) => l.type === "fold");
    expect(foldIndex).toBeGreaterThan(-1);
    expect(diffReveal(folded, new Set(), "EMAIL").folds.has(foldIndex)).toBe(true);
    expect(diffReveal(folded, new Set(), "IP").folds.size).toBe(0);
  });

  it("shows all rows when a match is past the preview", () => {
    const lines = Array.from({ length: 100 }, (_, i) =>
      line("add", i === 80 ? "[REDACTED_IP_1]" : `l${i}`),
    );
    const folded = foldContext(lines);
    expect(diffReveal(folded, new Set(), "IP").showAll).toBe(true);
    expect(diffReveal(folded, new Set(), null).showAll).toBe(true);
    const early = lines.map((l, i) => (i === 80 ? line("add", "plain") : l));
    early[3] = line("add", "[REDACTED_IP_1]");
    expect(diffReveal(foldContext(early), new Set(), "IP").showAll).toBe(false);
  });
});

describe("tool header redactions", () => {
  it("marks the header summary so navigation skips the duplicate", () => {
    const html = renderToStaticMarkup(
      <ToolCallView
        call={{
          type: "tool_call",
          id: "c1",
          name: "Read",
          kind: "read",
          arguments: { file_path: "/Users/[REDACTED_USERNAME_1]/a.ts" },
        }}
      />,
    );
    const start = html.indexOf('data-redaction-nav="skip"');
    expect(start).toBeGreaterThan(-1);
    expect(html.slice(start, html.indexOf("</summary>"))).toContain('data-redaction="USERNAME"');
  });
});
