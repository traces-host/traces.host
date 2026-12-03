import type { RedactionCategory } from "@traces-host/format";
import type { Detection } from "./common.js";

/**
 * Values found in one place of a trace that are redacted everywhere else in it too: a person's
 * name read from a JSON field (docs/plans/PRODUCTION_READINESS_PLAN.md §R16). Leaving the same
 * value in other messages would undo the placeholder.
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

export class TraceTerms {
  private readonly exact = new Map<string, TraceTerm>();
  private re: RegExp | null = null;
  private dirty = false;

  get size(): number {
    return this.exact.size;
  }

  /** Registers `value`, matched case-sensitively as a whole word. The first term for a value wins. */
  add(value: string, term: TraceTerm): void {
    if (value.length < 3 || this.exact.has(value)) return;
    this.exact.set(value, term);
    this.dirty = true;
  }

  detect(text: string, out: Detection[]): void {
    if (this.exact.size === 0) return;
    if (this.dirty) {
      const alt = [...this.exact.keys()]
        .sort((a, b) => b.length - a.length)
        .map((v) => v.replace(ESC_RE, "\\$&"))
        .join("|");
      this.re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, "gu");
      this.dirty = false;
    }
    const re = this.re!;
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const t = this.exact.get(m[0]);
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
