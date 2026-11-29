import type { RedactionCategory } from "@traces-host/format";
import { type Detection, isPlaceholderValue, lineAt, PRIORITY, toLabel } from "../detect/common.js";
import { entropy } from "../util/entropy.js";
import {
  BETTERLEAKS_GLOBAL_FILTER,
  BETTERLEAKS_RULES,
  type UpstreamRule,
} from "./betterleaks.generated.js";
import { type CompiledFilter, compileCelFilter } from "./cel.js";
import { CUSTOM_RULES, type CustomRule } from "./custom.js";

/**
 * Upstream rules we deliberately do not run, with the reason. Everything else from the
 * betterleaks pack is active.
 */
export const DISABLED_UPSTREAM_RULES: Record<string, string> = {
  // Flags every `user: x` / `email: x` assignment; identities are handled by hints, email and NER.
  "generic-username": "identity handled by hint/email/NER detectors",
};

interface CompiledRule {
  id: string;
  source: "betterleaks" | "custom";
  label: string;
  category: RedactionCategory;
  keywords: string[];
  confidence: "high" | "medium" | "low";
  specificity: number;
  re: () => RegExp;
  path: RegExp | null;
  extract: (m: RegExpExecArray) => { value: string; start: number; end: number } | null;
  accept: (
    value: string,
    m: RegExpExecArray,
    text: string,
    filePath: string | undefined,
  ) => { ok: boolean; confidence?: "high" | "medium" | "low" };
  labelFor?: (m: RegExpExecArray) => string;
}

function lazy<T>(make: () => T): () => T {
  let v: T | undefined;
  return () => (v ??= make());
}

/**
 * Picks the configured capture group (or the first non-empty one of a list of groups, or
 * the first non-empty group overall), with indices (needs the `d` flag).
 */
function groupExtractor(group: number | number[] | undefined) {
  return (m: RegExpExecArray) => {
    const idx = m.indices;
    const groups = group === undefined ? null : Array.isArray(group) ? group : [group];
    if (groups) {
      for (const g of groups) {
        const v = m[g];
        const at = idx?.[g];
        if (v && at) return { value: v, start: at[0], end: at[1] };
      }
      return null;
    }
    for (let g = 1; g < m.length; g++) {
      const v = m[g];
      const at = idx?.[g];
      if (v && at) return { value: v, start: at[0], end: at[1] };
    }
    return { value: m[0], start: m.index, end: m.index + m[0].length };
  };
}

const globalFilter = lazy<CompiledFilter | null>(() =>
  BETTERLEAKS_GLOBAL_FILTER ? compileCelFilter(BETTERLEAKS_GLOBAL_FILTER) : null,
);

function upstreamCategory(r: UpstreamRule): { category: RedactionCategory; label: string } {
  if (r.skipReport && /-(?:url|host|domain)(?:\.\d+)?$/.test(r.id))
    return { category: "hostname", label: "HOST" };
  return { category: "secret", label: `SECRET_${toLabel(r.id)}` };
}

function compileUpstream(r: UpstreamRule): CompiledRule | null {
  if (!r.regex || DISABLED_UPSTREAM_RULES[r.id]) return null;
  const source = r.regex;
  const flags = `${r.flags}gd`;
  const filter = r.filter ? lazy(() => compileCelFilter(r.filter!)) : null;
  const { category, label } = upstreamCategory(r);
  return {
    id: r.id,
    source: "betterleaks",
    label,
    category,
    keywords: r.keywords,
    confidence: r.skipReport && r.confidence === "high" ? "medium" : r.confidence,
    specificity: r.specificity ?? 0,
    re: lazy(() => new RegExp(source, flags)),
    path: r.path ? new RegExp(r.path.source, r.path.flags) : null,
    extract: groupExtractor(r.valueGroup),
    accept: (value, m, text, filePath) => {
      let confidence: "high" | "medium" | "low" | undefined;
      const line = lineAt(text, m.index);
      const env = {
        finding: {
          secret: value,
          match: m[0],
          line: text.slice(line.start, line.end),
          fragment_raw: text,
          match_start_idx: m.index,
          match_end_idx: m.index + m[0].length,
          match_line_start_idx: line.start,
          match_line_end_idx: lineAt(text, m.index + m[0].length).end,
        },
        attributes: { path: filePath ?? "" },
        onConfidence: (level: string) => {
          if (level === "high" || level === "medium" || level === "low") confidence = level;
        },
      };
      if (value.length <= 24 && isPlaceholderValue(value)) return { ok: false };
      try {
        if (globalFilter()?.(env)) return { ok: false };
        if (filter?.()(env)) return { ok: false };
      } catch {
        // A filter that cannot be evaluated never suppresses a finding (fail closed).
      }
      return { ok: true, confidence };
    },
  };
}

function compileCustom(r: CustomRule): CompiledRule {
  const flags = [...new Set(`${r.pattern.flags}gd`)].join("");
  return {
    id: r.id,
    source: "custom",
    label: r.label,
    category: r.category,
    keywords: r.keywords,
    confidence: r.confidence,
    specificity: r.specificity ?? 5,
    re: lazy(() => new RegExp(r.pattern.source, flags)),
    path: null,
    extract: groupExtractor(r.group),
    accept: (value, m, text) => {
      if (r.skipPlaceholders !== false && isPlaceholderValue(value)) return { ok: false };
      if (r.minEntropy !== undefined && entropy(value) < r.minEntropy) return { ok: false };
      if (r.validate && !r.validate(value, m, text)) return { ok: false };
      return { ok: true };
    },
    labelFor: r.labelFor,
  };
}

/** Keyword trie (lowercase) for single-pass prefiltering. */
class KeywordTrie {
  private readonly root = new Map<number, TrieNode>();
  add(word: string, ruleIndex: number) {
    let level = this.root;
    let node: TrieNode | undefined;
    for (let i = 0; i < word.length; i++) {
      const c = word.charCodeAt(i);
      node = level.get(c);
      if (!node) {
        node = { next: new Map(), rules: [] };
        level.set(c, node);
      }
      level = node.next;
    }
    node?.rules.push(ruleIndex);
  }
  /** Returns the set of rule indexes whose keyword occurs in `lower`. */
  scan(lower: string, into: Set<number>) {
    const root = this.root;
    for (let i = 0; i < lower.length; i++) {
      let level = root;
      for (let j = i; j < lower.length; j++) {
        const node = level.get(lower.charCodeAt(j));
        if (!node) break;
        for (const r of node.rules) into.add(r);
        level = node.next;
      }
    }
  }
}
interface TrieNode {
  next: Map<number, TrieNode>;
  rules: number[];
}

let compiled: { rules: CompiledRule[]; trie: KeywordTrie; always: number[] } | null = null;

function getRules() {
  if (compiled) return compiled;
  const rules: CompiledRule[] = [];
  for (const r of BETTERLEAKS_RULES) {
    const c = compileUpstream(r);
    if (c) rules.push(c);
  }
  for (const r of CUSTOM_RULES) rules.push(compileCustom(r));
  const trie = new KeywordTrie();
  const always: number[] = [];
  rules.forEach((r, i) => {
    if (r.keywords.length === 0) always.push(i);
    for (const k of r.keywords) trie.add(k, i);
  });
  compiled = { rules, trie, always };
  return compiled;
}

export interface SecretScanOptions {
  /** File path associated with the text (enables path-scoped upstream rules). */
  filePath?: string;
  /** Restrict to these rule ids (tests). */
  only?: Set<string>;
}

/** Max findings per rule per string, to bound pathological inputs. */
const MAX_MATCHES_PER_RULE = 2000;

/** Runs every secret rule whose keywords occur in `text`. */
export function scanSecrets(text: string, opts: SecretScanOptions = {}): Detection[] {
  const { rules, trie, always } = getRules();
  const candidates = new Set<number>(always);
  trie.scan(text.toLowerCase(), candidates);
  const out: Detection[] = [];
  for (const idx of candidates) {
    const rule = rules[idx]!;
    if (opts.only && !opts.only.has(rule.id)) continue;
    if (rule.path && !(opts.filePath && rule.path.test(opts.filePath))) continue;
    const re = rule.re();
    re.lastIndex = 0;
    let count = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (m[0].length === 0) re.lastIndex++;
      if (++count > MAX_MATCHES_PER_RULE) break;
      const ex = rule.extract(m);
      if (!ex || ex.end <= ex.start) continue;
      const verdict = rule.accept(ex.value, m, text, opts.filePath);
      if (!verdict.ok) continue;
      out.push({
        category: rule.category,
        rule: rule.id,
        label: rule.labelFor?.(m) ?? rule.label,
        start: ex.start,
        end: ex.end,
        confidence: verdict.confidence ?? rule.confidence,
        priority:
          rule.category === "hostname"
            ? PRIORITY.hostname
            : PRIORITY.secret + Math.max(-50, Math.min(50, rule.specificity)) / 100,
        key: ex.value,
      });
      // Allow overlapping matches from the next character (keeps parity with RE2 FindAll semantics).
      if (re.lastIndex > m.index + 1 && ex.end < re.lastIndex)
        re.lastIndex = Math.max(m.index + 1, ex.end);
    }
  }
  return out;
}

export interface RuleStats {
  upstreamTotal: number;
  upstreamActive: number;
  custom: number;
}

export function ruleStats(): RuleStats {
  const { rules } = getRules();
  return {
    upstreamTotal: BETTERLEAKS_RULES.length,
    upstreamActive: rules.filter((r) => r.source === "betterleaks").length,
    custom: rules.filter((r) => r.source === "custom").length,
  };
}
