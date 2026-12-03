import type { RedactionCategory } from "@traces-host/format";
import type { Detection } from "./common.js";

/**
 * Values found in one place of a trace that are redacted everywhere else in it too: a person's
 * name read from a JSON field (docs/plans/PRODUCTION_READINESS_PLAN.md §R16), a private MCP
 * server's name from a tool name (§R17). Leaving the same value in other messages would undo
 * the placeholder.
 */
export interface TraceTerm {
  label: string;
  category: RedactionCategory;
  rule: string;
  key: string;
  confidence: Detection["confidence"];
  priority: number;
}

const ESC_RE = /[.*+?^${}()|[\]\\/]/g;

function compile(values: Iterable<string>, flags: string): RegExp | null {
  const alt = [...values]
    .sort((a, b) => b.length - a.length)
    .map((v) => v.replace(ESC_RE, "\\$&"))
    .join("|");
  return alt ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, flags) : null;
}

export class TraceTerms {
  /** Case-sensitive terms by value. */
  private readonly exact = new Map<string, TraceTerm>();
  /** Case-insensitive terms by lowercased value. */
  private readonly folded = new Map<string, TraceTerm>();
  private exactRe: RegExp | null = null;
  private foldedRe: RegExp | null = null;
  private dirty = false;

  get size(): number {
    return this.exact.size + this.folded.size;
  }

  /**
   * Registers `value`, matched as a whole word: case-sensitively unless `ignoreCase`. The first
   * term for a value wins.
   */
  add(value: string, term: TraceTerm, ignoreCase = false): void {
    if (value.length < 3) return;
    const map = ignoreCase ? this.folded : this.exact;
    const k = ignoreCase ? value.toLowerCase() : value;
    if (map.has(k)) return;
    map.set(k, term);
    this.dirty = true;
  }

  detect(text: string, out: Detection[]): void {
    if (this.size === 0) return;
    if (this.dirty) {
      this.exactRe = compile(this.exact.keys(), "gu");
      this.foldedRe = compile(this.folded.keys(), "giu");
      this.dirty = false;
    }
    this.run(this.exactRe, this.exact, false, text, out);
    this.run(this.foldedRe, this.folded, true, text, out);
  }

  private run(
    re: RegExp | null,
    terms: Map<string, TraceTerm>,
    fold: boolean,
    text: string,
    out: Detection[],
  ): void {
    if (!re) return;
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const t = terms.get(fold ? m[0].toLowerCase() : m[0]);
      if (!t) continue;
      out.push({
        category: t.category,
        rule: t.rule,
        label: t.label,
        start: m.index,
        end: m.index + m[0].length,
        confidence: t.confidence,
        priority: t.priority,
        key: t.key,
      });
    }
  }
}
