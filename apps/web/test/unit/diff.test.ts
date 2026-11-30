import { describe, expect, it } from "vitest";
import {
  type DiffLine,
  diffLines,
  diffStats,
  diffToText,
  foldContext,
  parseApplyPatch,
  parsePatch,
  parseUnifiedDiff,
  splitLines,
} from "@/lib/diff";

const sig = (lines: DiffLine[] | null) =>
  lines?.map((l) => `${{ context: " ", add: "+", del: "-", hunk: "@" }[l.type]}${l.text}`);

describe("splitLines", () => {
  it("ignores one trailing newline and handles CRLF", () => {
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\r\nb")).toEqual(["a", "b"]);
    expect(splitLines("")).toEqual([]);
    expect(splitLines("\n")).toEqual([""]);
  });
});

describe("diffLines", () => {
  it("marks a changed line as a deletion followed by an insertion", () => {
    expect(sig(diffLines("a\nb\nc", "a\nB\nc"))).toEqual([" a", "-b", "+B", " c"]);
  });

  it("handles pure insertions and deletions", () => {
    expect(sig(diffLines("", "x\ny"))).toEqual(["+x", "+y"]);
    expect(sig(diffLines("x\ny", ""))).toEqual(["-x", "-y"]);
    expect(sig(diffLines("a\nc", "a\nb\nc"))).toEqual([" a", "+b", " c"]);
  });

  it("returns only context for identical input", () => {
    expect(sig(diffLines("a\nb", "a\nb"))).toEqual([" a", " b"]);
  });

  it("groups deletions before insertions within one changed run", () => {
    const d = diffLines("keep\none\ntwo\nend", "keep\nuno\ndos\nend");
    expect(sig(d)).toEqual([" keep", "-one", "-two", "+uno", "+dos", " end"]);
  });

  it("finds a minimal script around moved and repeated lines", () => {
    const d = diffLines("a\nb\nc\na\nb\nb\na", "c\nb\na\nb\na\nc");
    expect(diffStats(d!)).toEqual({ added: 2, removed: 3 });
    // Applying the script reproduces both sides.
    expect(d!.filter((l) => l.type !== "add").map((l) => l.text)).toEqual(
      "a\nb\nc\na\nb\nb\na".split("\n"),
    );
    expect(d!.filter((l) => l.type !== "del").map((l) => l.text)).toEqual(
      "c\nb\na\nb\na\nc".split("\n"),
    );
  });

  it("gives up (null) past the edit cap instead of doing quadratic work", () => {
    const before = Array.from({ length: 50 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 50 }, (_, i) => `b${i}`).join("\n");
    expect(diffLines(before, after, 20)).toBeNull();
    expect(diffLines(before, after, 100)).not.toBeNull();
  });

  it("is fast on large mostly-equal inputs (common prefix/suffix are trimmed)", () => {
    const big = Array.from({ length: 50_000 }, (_, i) => `line ${i}`);
    const changed = [...big];
    changed[25_000] = "changed";
    const d = diffLines(big.join("\n"), changed.join("\n"));
    expect(diffStats(d!)).toEqual({ added: 1, removed: 1 });
  });
});

describe("parseApplyPatch", () => {
  it("parses the Codex fixture patch", () => {
    const files = parseApplyPatch(
      "*** Begin Patch\n*** Update File: src/date.ts\n@@\n-old\n+new\n*** End Patch\n",
    );
    expect(files).toHaveLength(1);
    expect(files![0]).toMatchObject({ op: "update", path: "src/date.ts", added: 1, removed: 1 });
    expect(sig(files![0]!.lines)).toEqual(["@", "-old", "+new"]);
  });

  it("parses add, delete and move sections and ignores a heredoc wrapper", () => {
    const text = [
      "apply_patch <<'EOF'",
      "*** Begin Patch",
      "*** Add File: docs/new.md",
      "+# Title",
      "+",
      "+Body",
      "*** Delete File: old.txt",
      "*** Update File: a.ts",
      "*** Move to: b.ts",
      "@@ function f() {",
      " keep",
      "-x",
      "+y",
      "*** End of File",
      "*** End Patch",
      "EOF",
    ].join("\n");
    const files = parseApplyPatch(text)!;
    expect(files.map((f) => [f.op, f.path, f.moveTo, f.added, f.removed])).toEqual([
      ["add", "docs/new.md", null, 3, 0],
      ["delete", "old.txt", null, 0, 0],
      ["update", "a.ts", "b.ts", 1, 1],
    ]);
    expect(sig(files[2]!.lines)).toEqual(["@function f() {", " keep", "-x", "+y"]);
  });

  it("returns null for text without file sections", () => {
    expect(parseApplyPatch("just some text")).toBeNull();
    expect(parseApplyPatch("*** Begin Patch\n*** End Patch")).toBeNull();
  });
});

describe("parseUnifiedDiff", () => {
  const gitDiff = [
    "diff --git a/src/x.sql b/src/x.sql",
    "index 1..2 100644",
    "--- a/src/x.sql",
    "+++ b/src/x.sql",
    "@@ -10,3 +10,3 @@ select",
    " a",
    "--- a comment that is being removed",
    "+-- a new comment",
    " b",
  ].join("\n");

  it("tracks line numbers and doesn't mistake a removed '-- ' line for a header", () => {
    const files = parseUnifiedDiff(gitDiff)!;
    expect(files).toHaveLength(1);
    const f = files[0]!;
    expect(f.path).toBe("src/x.sql");
    expect([f.added, f.removed]).toEqual([1, 1]);
    expect(f.lines.map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ["hunk", null, null],
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["context", 12, 12],
    ]);
    expect(f.lines[2]!.text).toBe("-- a comment that is being removed");
  });

  it("detects new and deleted files and multiple files without git headers", () => {
    const text = [
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
    ].join("\n");
    const files = parseUnifiedDiff(text)!;
    expect(files.map((f) => [f.op, f.path, f.added, f.removed])).toEqual([
      ["add", "new.txt", 2, 0],
      ["delete", "gone.txt", 0, 1],
    ]);
  });

  it("returns null when there are no hunks", () => {
    expect(parseUnifiedDiff("--- a\n+++ b\n")).toBeNull();
    expect(parsePatch("hello")).toBeNull();
  });
});

describe("foldContext", () => {
  const ctx = (n: number, p = "c") =>
    Array.from(
      { length: n },
      (_, i): DiffLine => ({
        type: "context",
        text: `${p}${i}`,
        oldNo: null,
        newNo: null,
      }),
    );
  const add: DiffLine = { type: "add", text: "new", oldNo: null, newNo: null };

  it("folds long unchanged runs, keeping 3 lines next to each change", () => {
    const out = foldContext([...ctx(10, "a"), add, ...ctx(12, "b"), add, ...ctx(10, "z")]);
    const shape = out.map((l) => (l.type === "fold" ? `fold:${l.count}` : l.type));
    expect(shape).toEqual([
      "fold:7",
      ...Array(3).fill("context"),
      "add",
      ...Array(3).fill("context"),
      "fold:6",
      ...Array(3).fill("context"),
      "add",
      ...Array(3).fill("context"),
      "fold:7",
    ]);
  });

  it("leaves short runs alone", () => {
    const out = foldContext([...ctx(5), add, ...ctx(6), add]);
    expect(out.some((l) => l.type === "fold")).toBe(false);
  });
});

describe("diffToText", () => {
  it("prefixes lines with their sign", () => {
    expect(diffToText(diffLines("a\nb", "a\nc")!)).toBe(" a\n-b\n+c");
  });
});
