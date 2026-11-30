import { hasPlaceholderOf, placeholderCategories } from "./placeholders";
import type { TraceRow } from "./trace-rows";

/**
 * Redaction navigation for the draft review (pure, no DOM).
 *
 * The index is built from the trace data, not the page: collapsed tool calls, "Show all N lines"
 * previews and windowed rows are not in the DOM, so the page alone can't say where redactions
 * are. The index finds the rows; the viewer then reveals a row and steps through its chips.
 */

/** Calls `fn` with every string inside `value` (objects and arrays walked depth-first). */
export function forEachString(value: unknown, fn: (s: string) => void): void {
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") fn(v);
    else if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
    else if (v && typeof v === "object") {
      const values = Object.values(v);
      for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
    }
  }
}

/** True when any string inside `value` has a placeholder of `category` (null = any). */
export function containsPlaceholder(value: unknown, category: string | null): boolean {
  let found = false;
  forEachString(value, (s) => {
    if (!found && hasPlaceholderOf(s, category)) found = true;
  });
  return found;
}

/** Everything a row renders: its message plus attached tool results and subagents. */
function rowContent(row: TraceRow): unknown {
  switch (row.kind) {
    case "assistant":
      return [row.message, row.results, row.subagents];
    case "subagent":
      return row.subagent;
    default:
      return row.message;
  }
}

/** Placeholder categories in a row (with repeats), in data order. */
export function rowPlaceholderCategories(row: TraceRow): string[] {
  const out: string[] = [];
  forEachString(rowContent(row), (s) => {
    for (const c of placeholderCategories(s)) out.push(c);
  });
  return out;
}

export function rowHasPlaceholder(row: TraceRow, category: string | null): boolean {
  return containsPlaceholder(rowContent(row), category);
}

export interface RedactionRowEntry {
  /** Row index in the viewer. */
  row: number;
  /** Placeholder count per category in this row. */
  counts: Map<string, number>;
  total: number;
}

export interface RedactionIndex {
  /** Rows that contain at least one placeholder, in conversation order. */
  entries: RedactionRowEntry[];
  total: number;
  /** Categories present, most frequent first (ties by name). */
  categories: { category: string; count: number }[];
}

export function buildRedactionIndex(rows: readonly TraceRow[]): RedactionIndex {
  const entries: RedactionRowEntry[] = [];
  const byCategory = new Map<string, number>();
  let total = 0;
  rows.forEach((r, row) => {
    const cats = rowPlaceholderCategories(r);
    if (cats.length === 0) return;
    const counts = new Map<string, number>();
    for (const c of cats) {
      counts.set(c, (counts.get(c) ?? 0) + 1);
      byCategory.set(c, (byCategory.get(c) ?? 0) + 1);
    }
    entries.push({ row, counts, total: cats.length });
    total += cats.length;
  });
  const categories = [...byCategory]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  return { entries, total, categories };
}

/** The rows to stop at for one filter, with how many redactions each holds. */
export interface RedactionStops {
  rows: number[];
  counts: number[];
  /** Redactions before each stop (prefix sums of `counts`). */
  starts: number[];
  total: number;
}

export function redactionStops(index: RedactionIndex, category: string | null): RedactionStops {
  const rows: number[] = [];
  const counts: number[] = [];
  const starts: number[] = [];
  let total = 0;
  for (const e of index.entries) {
    const n = category === null ? e.total : (e.counts.get(category) ?? 0);
    if (n === 0) continue;
    rows.push(e.row);
    counts.push(n);
    starts.push(total);
    total += n;
  }
  return { rows, counts, starts, total };
}

/** Where the reviewer is: a stop, and a chip among the `chips` found on the page for it. */
export interface RedactionCursor {
  stop: number;
  chip: number;
  chips: number;
}

export interface RedactionTarget {
  stop: number;
  /** "last" when stepping backwards into a stop (its chip count is only known once revealed). */
  chip: number | "last";
}

/**
 * The next place to go. Within a stop it steps through the chips on the page; past either end
 * it moves to the neighbouring stop, wrapping around. Without a cursor it starts from
 * `fromRow` (the first row on screen): forwards from that row, backwards from the row before it.
 */
export function nextRedactionTarget(
  stops: RedactionStops,
  cursor: RedactionCursor | null,
  dir: 1 | -1,
  fromRow = 0,
): RedactionTarget | null {
  const n = stops.rows.length;
  if (n === 0) return null;
  if (cursor && cursor.stop < n) {
    if (dir === 1 && cursor.chip + 1 < cursor.chips)
      return { stop: cursor.stop, chip: cursor.chip + 1 };
    if (dir === -1 && cursor.chip > 0) return { stop: cursor.stop, chip: cursor.chip - 1 };
    const stop = (cursor.stop + dir + n) % n;
    return { stop, chip: dir === 1 ? 0 : "last" };
  }
  if (dir === 1) {
    const i = stops.rows.findIndex((r) => r >= fromRow);
    return { stop: i === -1 ? 0 : i, chip: 0 };
  }
  let i = n - 1;
  while (i >= 0 && stops.rows[i]! >= fromRow) i--;
  return { stop: i === -1 ? n - 1 : i, chip: "last" };
}

/**
 * 1-based position of a cursor among all redactions of the filter. The chip number is clamped to
 * the stop's count, since the page can show a few more or fewer chips than the data holds (raw
 * tool arguments that aren't displayed, text cut off for size).
 */
export function redactionPosition(stops: RedactionStops, cursor: RedactionCursor): number {
  const count = stops.counts[cursor.stop] ?? 0;
  const start = stops.starts[cursor.stop] ?? 0;
  if (count === 0) return start;
  return start + Math.min(Math.max(cursor.chip, 0), count - 1) + 1;
}
