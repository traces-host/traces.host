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
/** Whitespace between the words of a name: spaces, newlines, tabs, or their JSON escapes. */
const NAME_GAP = String.raw`(?:\s|\\[nrt])+`;
const NAME_GAP_RE = new RegExp(NAME_GAP, "g");

function compile(values: Iterable<string>, flags: string, flexSpace = false): RegExp | null {
  const alt = [...values]
    .sort((a, b) => b.length - a.length)
    .map((v) => {
      const e = v.replace(ESC_RE, "\\$&");
      return flexSpace ? e.replace(/ /g, NAME_GAP) : e;
    })
    .join("|");
  // A term may follow a JSON-escaped newline (`\\nFerreira`) as well as a non-letter.
  return alt
    ? new RegExp(`(?:(?<![\\p{L}\\p{N}])|(?<=\\\\[nrt]))(?:${alt})(?![\\p{L}\\p{N}])`, flags)
    : null;
}

/** A name as stored for lookup: lowercase, words separated by one space. */
function nameKey(value: string): string {
  return value.toLowerCase().replace(NAME_GAP_RE, " ").trim();
}

export class TraceTerms {
  /** Case-sensitive terms by value. */
  private readonly exact = new Map<string, TraceTerm>();
  /** Case-insensitive terms by lowercased value. */
  private readonly folded = new Map<string, TraceTerm>();
  /** Names of people: case-insensitive, any whitespace between words (`nameKey`). */
  private readonly names = new Map<string, TraceTerm>();
  private exactRe: RegExp | null = null;
  private foldedRe: RegExp | null = null;
  private namesRe: RegExp | null = null;
  private dirty = false;

  get size(): number {
    return this.exact.size + this.folded.size + this.names.size;
  }

  /**
   * Registers a person's name, matched as whole words in any case and across any whitespace
   * (`BARTHOLOMEW FERREIRA`, `Bartholomew\nFerreira`). The first term for a name wins.
   */
  addName(value: string, term: TraceTerm): void {
    const k = nameKey(value);
    if (k.length < 3 || this.names.has(k)) return;
    this.names.set(k, term);
    this.dirty = true;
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
      this.namesRe = compile(this.names.keys(), "giu", true);
      this.dirty = false;
    }
    this.run(this.exactRe, this.exact, (v) => v, text, out);
    this.run(this.foldedRe, this.folded, (v) => v.toLowerCase(), text, out);
    this.run(this.namesRe, this.names, nameKey, text, out);
  }

  private run(
    re: RegExp | null,
    terms: Map<string, TraceTerm>,
    keyOf: (v: string) => string,
    text: string,
    out: Detection[],
  ): void {
    if (!re) return;
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const t = terms.get(keyOf(m[0]));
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
