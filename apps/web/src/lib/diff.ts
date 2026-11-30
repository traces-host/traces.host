/**
 * Line diffs for the trace viewer (pure, no DOM). Used to render edit tool calls as diffs:
 * old/new string replacements are diffed with Myers' algorithm, and patches the agent wrote
 * (Codex `apply_patch` envelopes, unified diffs) are parsed as-is.
 */

export type DiffLineType = "context" | "add" | "del" | "hunk";

export interface DiffLine {
  type: DiffLineType;
  /** Line text without the +/-/space prefix. For "hunk", the text after `@@` (may be empty). */
  text: string;
  /** 1-based line numbers when known (unified diffs only); null otherwise. */
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export interface PatchFile {
  op: "add" | "update" | "delete";
  path: string;
  /** Destination path when the patch also renames the file. */
  moveTo: string | null;
  lines: DiffLine[];
  added: number;
  removed: number;
}

/** Splits text into lines; a single trailing newline does not produce an extra empty line. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === "add") added++;
    else if (l.type === "del") removed++;
  }
  return { added, removed };
}

const line = (type: DiffLineType, text: string): DiffLine => ({
  type,
  text,
  oldNo: null,
  newNo: null,
});

/** Default cap on edit distance; past it the caller falls back to a before/after view. */
export const MAX_DIFF_EDITS = 800;

/**
 * Line diff of `before` → `after`. Returns null when the inputs differ by more than `maxEdits`
 * inserted + deleted lines (the cost of Myers' algorithm grows with the edit distance).
 * Line numbers are not set: edit snippets don't say where in the file they are.
 */
export function diffLines(
  before: string,
  after: string,
  maxEdits = MAX_DIFF_EDITS,
): DiffLine[] | null {
  const a = splitLines(before);
  const b = splitLines(after);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++;
  const middle = myers(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf), maxEdits);
  if (!middle) return null;
  return [
    ...a.slice(0, pre).map((t) => line("context", t)),
    ...middle,
    ...a.slice(a.length - suf).map((t) => line("context", t)),
  ];
}

/** Myers O((N+M)·D) shortest edit script. Deletions are emitted before insertions in a run. */
function myers(a: string[], b: string[], maxEdits: number): DiffLine[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((t) => line("add", t));
  if (m === 0) return a.map((t) => line("del", t));
  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, offset);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], a: string[], b: string[], offset: number): DiffLine[] {
  const out: DiffLine[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push(line("context", a[x - 1]!));
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) out.push(line("add", b[y - 1]!));
      else out.push(line("del", a[x - 1]!));
    }
    x = prevX;
    y = prevY;
  }
  out.reverse();
  // Within each changed run, show all deletions before all insertions (reads like `git diff`).
  const sorted: DiffLine[] = [];
  let run: DiffLine[] = [];
  const flush = () => {
    for (const l of run) if (l.type === "del") sorted.push(l);
    for (const l of run) if (l.type === "add") sorted.push(l);
    run = [];
  };
  for (const l of out) {
    if (l.type === "context") {
      flush();
      sorted.push(l);
    } else run.push(l);
  }
  flush();
  return sorted;
}

const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/;
const PATCH_MOVE = /^\*\*\* Move to: (.+?)\s*$/;

/**
 * Parses a Codex-style `*** Begin Patch` envelope (also used by OpenCode and Pi). Returns null
 * when the text contains no file sections. Text around the envelope (e.g. a heredoc wrapper in
 * a shell command) is ignored.
 */
export function parseApplyPatch(text: string): PatchFile[] | null {
  if (!text.includes("*** ")) return null;
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let inside = !text.includes("*** Begin Patch");
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("*** Begin Patch")) {
      inside = true;
      continue;
    }
    if (raw.startsWith("*** End Patch")) {
      inside = false;
      cur = null;
      continue;
    }
    if (!inside) continue;
    const f = PATCH_FILE.exec(raw);
    if (f) {
      const op = f[1] === "Add" ? "add" : f[1] === "Delete" ? "delete" : "update";
      cur = { op, path: f[2]!, moveTo: null, lines: [], added: 0, removed: 0 };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    const mv = PATCH_MOVE.exec(raw);
    if (mv) {
      cur.moveTo = mv[1]!;
      continue;
    }
    if (raw.startsWith("*** End of File")) continue;
    if (raw.startsWith("@@")) {
      cur.lines.push(line("hunk", raw.slice(2).trim()));
      continue;
    }
    const sign = raw[0];
    if (sign === "+") {
      cur.lines.push(line("add", raw.slice(1)));
      cur.added++;
    } else if (sign === "-") {
      cur.lines.push(line("del", raw.slice(1)));
      cur.removed++;
    } else if (sign === " ") cur.lines.push(line("context", raw.slice(1)));
    else if (raw === "") cur.lines.push(line("context", ""));
  }
  // Drop blank context lines trailing each file (artifacts of the closing newline).
  for (const f of files) {
    while (
      f.lines.length &&
      f.lines[f.lines.length - 1]!.type === "context" &&
      !f.lines.at(-1)!.text
    )
      f.lines.pop();
  }
  return files.length ? files : null;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Parses a unified diff (`git diff` / `diff -u`). Returns null when there are no hunks. */
export function parseUnifiedDiff(text: string): PatchFile[] | null {
  if (!/^@@ -\d+/m.test(text)) return null;
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let needFile = true;
  let pendingOld: string | null = null;
  let oldNo = 0;
  let newNo = 0;
  // Lines left in the current hunk; header lines (---/+++) are only recognized between hunks,
  // so a deleted line that starts with "-- " is not mistaken for a file header.
  let oldLeft = 0;
  let newLeft = 0;
  const strip = (p: string) => p.replace(/\t.*$/, "").replace(/^[ab]\//, "");
  const newFile = (path: string): PatchFile => {
    const f: PatchFile = { op: "update", path, moveTo: null, lines: [], added: 0, removed: 0 };
    files.push(f);
    return f;
  };
  for (const raw of text.split(/\r?\n/)) {
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (!inHunk) {
      if (raw.startsWith("diff --git ")) {
        const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
        cur = newFile(m ? m[2]! : raw.slice(11));
        needFile = false;
        pendingOld = null;
        continue;
      }
      if (raw.startsWith("--- ")) {
        pendingOld = strip(raw.slice(4));
        if (!cur || cur.lines.length > 0) needFile = true;
        continue;
      }
      if (raw.startsWith("+++ ")) {
        const newPath = strip(raw.slice(4));
        if (needFile || !cur) {
          cur = newFile(newPath);
          needFile = false;
        }
        if (newPath === "/dev/null") {
          cur.op = "delete";
          cur.path = pendingOld ?? cur.path;
        } else if (pendingOld === "/dev/null") {
          cur.op = "add";
          cur.path = newPath;
        } else {
          cur.path = pendingOld ?? newPath;
          if (pendingOld && pendingOld !== newPath) cur.moveTo = newPath;
        }
        continue;
      }
      const h = HUNK.exec(raw);
      if (h) {
        if (!cur || needFile) {
          cur = newFile(pendingOld ?? "");
          needFile = false;
        }
        oldNo = Number.parseInt(h[1]!, 10);
        newNo = Number.parseInt(h[3]!, 10);
        oldLeft = h[2] === undefined ? 1 : Number.parseInt(h[2], 10);
        newLeft = h[4] === undefined ? 1 : Number.parseInt(h[4], 10);
        cur.lines.push(line("hunk", h[5]!.trim()));
      }
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const sign = raw[0];
    if (sign === "+") {
      cur.lines.push({ type: "add", text: raw.slice(1), oldNo: null, newNo: newNo++ });
      cur.added++;
      newLeft--;
    } else if (sign === "-") {
      cur.lines.push({ type: "del", text: raw.slice(1), oldNo: oldNo++, newNo: null });
      cur.removed++;
      oldLeft--;
    } else {
      cur.lines.push({ type: "context", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
      oldLeft--;
      newLeft--;
    }
  }
  const withHunks = files.filter((f) => f.lines.some((l) => l.type === "hunk"));
  return withHunks.length ? withHunks : null;
}

/** Parses either patch format (apply_patch envelope first, then unified diff). */
export function parsePatch(text: string): PatchFile[] | null {
  return parseApplyPatch(text) ?? parseUnifiedDiff(text);
}

export type FoldedLine = DiffLine | { type: "fold"; count: number; lines: DiffLine[] };

/**
 * Collapses long unchanged runs, keeping `context` lines next to each change. Runs that would
 * hide fewer than `minHidden` lines are left alone (a fold marker costs a line itself).
 */
export function foldContext(lines: readonly DiffLine[], context = 3, minHidden = 4): FoldedLine[] {
  const out: FoldedLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.type !== "context") {
      out.push(lines[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]!.type === "context") j++;
    const run = lines.slice(i, j);
    const keepHead = i === 0 ? 0 : context;
    const keepTail = j === lines.length ? 0 : context;
    const hidden = run.length - keepHead - keepTail;
    if (hidden >= minHidden) {
      out.push(...run.slice(0, keepHead));
      out.push({ type: "fold", count: hidden, lines: run.slice(keepHead, run.length - keepTail) });
      out.push(...run.slice(run.length - keepTail));
    } else out.push(...run);
    i = j;
  }
  return out;
}

/** Plain-text rendering of diff lines (for the copy button). */
export function diffToText(lines: readonly DiffLine[]): string {
  return lines
    .map((l) =>
      l.type === "hunk"
        ? `@@ ${l.text}`.trimEnd()
        : `${l.type === "add" ? "+" : l.type === "del" ? "-" : " "}${l.text}`,
    )
    .join("\n");
}
