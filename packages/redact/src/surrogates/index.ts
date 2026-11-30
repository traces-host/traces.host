import {
  PLACEHOLDER_PATTERN,
  type ReplacementShape,
  refreshDerived,
  type StringContext,
  type Trace,
} from "@traces-host/format";
import { forEachAllTraceText, mapAllTraceText } from "../trace-text.js";
import { FIRST_NAMES, LAST_NAMES } from "./data.js";
import { defaultShape, generate, type Persona, randomPersona, WORDY_KINDS } from "./generate.js";
import { Rng, surrogateKey } from "./rng.js";

/**
 * Synthetic replacements ("surrogates") for redaction placeholders, for training-ready output.
 *
 * Input is an already-redacted trace; output depends only on the placeholders, their recorded
 * format shapes (`redaction.shapes`) and the seed, so it cannot reveal original values. The
 * same placeholder always becomes the same value within a trace (one identity), rendered in a
 * form that fits where it appears (prose, slug/identifier, URL-encoded, escaped newlines).
 * Browser-safe: no Node imports.
 */

export const SURROGATE_VERSION = "surrogates@1";

/** What to do with whole-result `[REDACTED_FILE_CONTENT: <file>]` placeholders. */
export type FileContentPolicy = "note" | "keep";

export interface SurrogateOptions {
  /** Deterministic seed; use the trace id so re-exports are identical. */
  seed: string;
  /** "note" (default) → `<contents of .env omitted>`; "keep" leaves the placeholder. */
  fileContent?: FileContentPolicy;
}

export interface SurrogateResult {
  trace: Trace;
  /** Placeholder → synthetic value (prose form). */
  map: Record<string, string>;
  /** Number of placeholder occurrences replaced. */
  count: number;
}

const NUMBERED_RE = /^\[REDACTED_([A-Z0-9_]+?)_(\d+)\]$/;
const FILE_RE = /^\[REDACTED_FILE_CONTENT: ([^\]\n]{1,80})\]$/;
const NAMEISH = new Set([...FIRST_NAMES, ...LAST_NAMES].map((w) => w.toLowerCase()));
const MAX_ATTEMPTS = 24;
const MAX_TITLE = 300;

function labelOf(ph: string): { label: string; n: number } {
  const m = NUMBERED_RE.exec(ph);
  if (m) return { label: m[1]!, n: Number(m[2]) };
  return { label: ph.replace(/^\[REDACTED_|\]$/g, "").replace(/:.*$/, ""), n: 0 };
}

function comparePlaceholders(a: string, b: string): number {
  const x = labelOf(a);
  const y = labelOf(b);
  if (x.label !== y.label) return x.label < y.label ? -1 : 1;
  if (x.n !== y.n) return x.n - y.n;
  return a < b ? -1 : a > b ? 1 : 0;
}

class SurrogateFactory {
  private readonly key: Uint8Array;
  private readonly used = new Set<string>();
  readonly persona: Persona;

  constructor(
    seed: string,
    private readonly shapes: Record<string, ReplacementShape>,
    private readonly words: Set<string>,
  ) {
    this.key = surrogateKey(seed);
    let p = randomPersona(new Rng(this.key, "persona#0"));
    for (let a = 1; a < MAX_ATTEMPTS && this.nameTaken(p); a++)
      p = randomPersona(new Rng(this.key, `persona#${a}`));
    this.persona = p;
  }

  private nameTaken(p: Persona): boolean {
    return this.words.has(p.first.toLowerCase()) || this.words.has(p.last.toLowerCase());
  }

  /** True when an identity-bearing word of `v` already occurs in the trace's own text. */
  private conflicts(v: string, kind: ReplacementShape["kind"]): boolean {
    for (const t of v.toLowerCase().match(/[a-z]{3,}/g) ?? [])
      if ((kind === "term" || NAMEISH.has(t)) && this.words.has(t)) return true;
    return false;
  }

  valueFor(ph: string, policy: FileContentPolicy): string | null {
    const file = FILE_RE.exec(ph);
    if (file) return policy === "keep" ? null : `<contents of ${file[1]} omitted>`;
    const shape = this.shapes[ph] ?? defaultShape(labelOf(ph).label);
    let value = "";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      value = generate(shape, {
        rng: new Rng(this.key, `${ph}#${attempt}`),
        attempt,
        persona: this.persona,
      });
      if (this.used.has(value.toLowerCase())) continue;
      if (WORDY_KINDS.has(shape.kind) && this.conflicts(value, shape.kind)) continue;
      break;
    }
    this.used.add(value.toLowerCase());
    return value;
  }
}

const IDENT_BEFORE = /[A-Za-z0-9_\-/\\@~]/;
const IDENT_AFTER = /[A-Za-z0-9_\-/\\@]/;

/** Percent-encoded neighbours (`%40`, `%2F`) or a URL query value (`?q=…`, `&to=…`). */
function urlEncodedContext(text: string, start: number, end: number): boolean {
  if (/%[0-9A-Fa-f]{2}$/.test(text.slice(Math.max(0, start - 3), start))) return true;
  if (/^%[0-9A-Fa-f]{2}/.test(text.slice(end, end + 3))) return true;
  const before = text.slice(Math.max(0, start - 200), start);
  return /[?&][\w.~-]*=$/.test(before) && /(?:^|\s)\S*\?\S*$/.test(before);
}

/** Adapts a value to the text around the placeholder it replaces. */
function contextual(
  value: string,
  text: string,
  start: number,
  end: number,
  ctx: StringContext,
): string {
  let v = value;
  if (v.includes("\n")) {
    const lineStart = Math.max(text.lastIndexOf("\n", start - 1) + 1, start - 400);
    let lineEnd = text.indexOf("\n", end);
    if (lineEnd < 0 || lineEnd > end + 400) lineEnd = Math.min(text.length, end + 400);
    // Inside an escaped string (JSON in text, \n-joined PEM): keep it on one line.
    if (text.slice(lineStart, lineEnd).includes("\\n")) v = v.replace(/\n/g, "\\n");
    return v;
  }
  if (/\s/.test(v)) {
    const prev = text[start - 1];
    const next = text[end];
    const compact =
      ctx.field === "tool_name" ||
      ctx.field === "model" ||
      (prev !== undefined && IDENT_BEFORE.test(prev)) ||
      (next !== undefined && IDENT_AFTER.test(next)) ||
      (next === "." && /[A-Za-z0-9_]/.test(text[end + 1] ?? ""));
    if (compact) v = v.replace(/,?\s+/g, "-");
  }
  if (urlEncodedContext(text, start, end)) v = encodeURIComponent(v);
  return v;
}

/**
 * Replaces every redaction placeholder in `trace` with a synthetic value and records
 * `redaction.surrogates = { version, map }`. Returns the input unchanged when it has none.
 */
export function applySurrogates(trace: Trace, opts: SurrogateOptions): SurrogateResult {
  const phRe = new RegExp(PLACEHOLDER_PATTERN.source, "g");
  const found = new Set<string>();
  const words = new Set<string>();
  forEachAllTraceText(trace, (v) => {
    const plain = v.includes("[REDACTED_")
      ? v.replace(phRe, (m) => {
          found.add(m);
          return " ";
        })
      : v;
    for (const w of plain.toLowerCase().match(/[a-z]{3,}/g) ?? []) words.add(w);
  });
  if (found.size === 0) return { trace, map: {}, count: 0 };

  const factory = new SurrogateFactory(opts.seed, trace.redaction?.shapes ?? {}, words);
  const map: Record<string, string> = {};
  for (const ph of [...found].sort(comparePlaceholders)) {
    const v = factory.valueFor(ph, opts.fileContent ?? "note");
    if (v !== null) map[ph] = v;
  }

  let count = 0;
  let out = mapAllTraceText(trace, (value, ctx) => {
    if (!value.includes("[REDACTED_")) return value;
    const rendered = value.replace(phRe, (m: string, offset: number) => {
      const v = map[m];
      if (v === undefined) return m;
      count++;
      return contextual(v, value, offset, offset + m.length, ctx);
    });
    return ctx.field === "title" && rendered.length > MAX_TITLE
      ? rendered.slice(0, MAX_TITLE)
      : rendered;
  });
  out = refreshDerived(out);
  if (out.redaction)
    out = {
      ...out,
      redaction: { ...out.redaction, surrogates: { version: SURROGATE_VERSION, map } },
    };
  return { trace: out, map, count };
}
