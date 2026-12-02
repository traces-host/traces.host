import { refreshDerived, type Trace } from "@traces-host/format";
import { overlapsAny, placeholderSpans } from "./detect/common.js";
import { compileHints } from "./detect/hints.js";
import { PlaceholderAllocator } from "./placeholders.js";
import { Scanner } from "./scan.js";
import { manualShapeFor, mergeShapes, type ShapeInput } from "./shape.js";
import { forEachAllTraceText, mapAllTraceText, placeholdersIn } from "./trace-text.js";
import { emptyHints } from "./types.js";
import { REDACTOR_VERSION } from "./version.js";

const ESC_RE = /[.*+?^${}()|[\]\\/]/g;

let classifier: Scanner | null = null;
const manual = (label: string): ShapeInput => ({ label, category: "manual", rule: "manual" });

/**
 * What a manual selection looks like, so its synthetic replacement keeps the format: the
 * detection covering the whole string if any, else simple format checks (detectors skip
 * e.g. reserved domains that a reviewer may still want replaced).
 */
function classify(value: string): ShapeInput | null {
  classifier ??= new Scanner(compileHints(emptyHints()));
  const { accepted } = classifier.scan(value);
  const d = accepted.length === 1 ? accepted[0] : undefined;
  if (d && d.start === 0 && d.end === value.length && d.rewrite === undefined && !d.fakeSha)
    return d;
  if (/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(value)) return manual("EMAIL");
  if (/^https?:\/\/\S+$/i.test(value)) return manual("URL");
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return manual("IP");
  return null;
}

/**
 * Replaces every exact occurrence of the given strings with `[REDACTED_MANUAL_n]` (one
 * number per distinct string, continuing after manual placeholders already present).
 * Used by the web review tool; also covers tool names and model names. Records a format-only
 * replacement shape per new placeholder.
 */
export function applyManualRedactions(
  trace: Trace,
  strings: string[],
): { trace: Trace; count: number } {
  const targets = [
    ...new Set(strings.filter((s) => typeof s === "string" && s.trim().length > 0)),
  ].sort((a, b) => b.length - a.length);
  if (targets.length === 0) return { trace, count: 0 };
  const re = new RegExp(targets.map((t) => t.replace(ESC_RE, "\\$&")).join("|"), "g");
  const alloc = new PlaceholderAllocator();
  forEachAllTraceText(trace, (v) => alloc.seed(v));
  // Only numbered placeholders are left alone; text inside a `[REDACTED_X: …]` look-alike can
  // still be selected and replaced.
  for (const ph of placeholdersIn(trace)) alloc.trusted.add(ph);
  let count = 0;
  const replace = (value: string): string => {
    if (!value) return value;
    re.lastIndex = 0;
    if (!re.test(value)) return value;
    const spans = placeholderSpans(value, alloc.trusted);
    re.lastIndex = 0;
    return value.replace(re, (m: string, offset: number) => {
      if (overlapsAny(offset, offset + m.length, spans)) return m;
      count++;
      return alloc.placeholder("MANUAL", m, () => manualShapeFor(m, classify));
    });
  };
  let out = mapAllTraceText(trace, (v) => replace(v));
  if (count === 0) return { trace, count: 0 };
  const prior = out.redaction;
  const shapes = mergeShapes(prior?.shapes, alloc.shapes, placeholdersIn(out));
  out = refreshDerived({
    ...out,
    redaction: {
      redactor_version: prior?.redactor_version ?? REDACTOR_VERSION,
      counts: { ...(prior?.counts ?? {}), manual: (prior?.counts?.manual ?? 0) + count },
      passes: prior?.passes ?? [],
      ...(shapes ? { shapes } : {}),
    },
  });
  return { trace: out, count };
}
