import type { Finding } from "../types.js";

/**
 * Internal detector output. `start`/`end` index the scanned string.
 * - Placeholder findings get `[REDACTED_<label>_<n>]`, numbered per (label, key).
 * - `rewrite` findings are replaced literally (paths -> /workspace/project, ~).
 * - `fakeSha` findings get a deterministic fake hex string of the same length.
 */
export interface Detection extends Finding {
  /** Normalized identity used for placeholder consistency (defaults to the matched text). */
  key?: string;
  rewrite?: string;
  fakeSha?: boolean;
  /** Part of the uploader's own identity (rendered as one coherent synthetic persona). */
  persona?: boolean;
  /** Overlap priority; higher wins. */
  priority: number;
}

export const PRIORITY = {
  fileContent: 200,
  secret: 100,
  pathRoot: 95,
  homePath: 92,
  email: 86,
  gitRemote: 85,
  hint: 80,
  serverRoot: 78,
  creditCard: 68,
  iban: 67,
  ssn: 66,
  person: 64,
  phone: 60,
  ip: 55,
  mac: 55,
  hostname: 50,
  geo: 45,
  address: 40,
  gitSha: 35,
  entropy: 30,
  ner: 20,
} as const;

/** Matches the placeholders this package emits (same source as PLACEHOLDER_RE). */
export const PLACEHOLDER_SPAN_RE = /\[REDACTED_[A-Z0-9_]+(?:: [^\]\n]{1,80})?\]/g;

/** A numbered placeholder and nothing else: `[REDACTED_EMAIL_1]`. */
export const NUMBERED_PLACEHOLDER_RE = /^\[REDACTED_[A-Z0-9_]+_\d+\]$/;

/** Placeholders that are known to be the redactor's own (see `placeholderSpans`). */
export type TrustedPlaceholders = ReadonlySet<string>;

export const NO_TRUSTED_PLACEHOLDERS: TrustedPlaceholders = new Set();

/**
 * Spans of trusted placeholders in `text`; findings overlapping these are ignored. Text that is
 * merely shaped like a placeholder (`[REDACTED_X: /Users/ann/acme]` typed into a prompt or
 * written by a tool) is not trusted, so whatever it contains is still scanned.
 */
export function placeholderSpans(text: string, trusted: TrustedPlaceholders): [number, number][] {
  if (trusted.size === 0 || !text.includes("[REDACTED_")) return [];
  const out: [number, number][] = [];
  for (const m of text.matchAll(PLACEHOLDER_SPAN_RE))
    if (trusted.has(m[0])) out.push([m.index, m.index + m[0].length]);
  return out;
}

export function overlapsAny(start: number, end: number, spans: [number, number][]): boolean {
  for (const [a, b] of spans) if (start < b && end > a) return true;
  return false;
}

/** Values that are clearly references/templates/placeholders rather than literal secrets. */
const PLACEHOLDER_VALUE_RES = [
  /^\$\{[^}]*\}$/,
  /^\$[A-Za-z_][A-Za-z0-9_]*$/,
  /^\$\(.+\)$/,
  /^%[A-Za-z_][A-Za-z0-9_]*%$/,
  /^\{\{.*\}\}$/,
  /^<[^<>]*>$/,
  /^\[[A-Za-z_ .-]*\]$/,
  /^\*{3,}$/,
  /^[•●]+$/,
  /^[xX]{4,}$/,
  /^\.{3,}$|^…$/,
  /^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env|ENV|getenv|secrets|vars|config|settings|System\.getenv|Deno\.env)[.[(]/,
  /^(?:your|my|the)[-_ ]?(?:own[-_ ]?)?(?:api[-_ ]?|access[-_ ]?|secret[-_ ]?|auth[-_ ]?)?(?:key|token|secret|password|pass|pwd|value|here|id)\b/i,
  /^(?:example|sample|dummy|fake|placeholder|changeme|change[-_]?me|change[-_]?this|replace[-_]?me|insert[-_ ].*|todo|tbd|fixme|redacted|masked|hidden|secret|password|passwd|token|apikey|api[-_]key|none|null|nil|undefined|true|false|empty|string|str|text|required|optional)$/i,
  // Exactly one numbered placeholder: a value merely containing "[REDACTED_" is still checked.
  NUMBERED_PLACEHOLDER_RE,
];

export function isPlaceholderValue(value: string): boolean {
  const v = value.trim().replace(/^["'`]|["'`]$/g, "");
  if (v.length === 0) return true;
  return PLACEHOLDER_VALUE_RES.some((re) => re.test(v));
}

/** Masked preview for reports: never the full value. */
export function maskValue(value: string): string {
  const n = value.length;
  const shown = n >= 16 ? 4 : n >= 8 ? 2 : n >= 4 ? 1 : 0;
  return `${value.slice(0, shown)}…(${n} chars)`;
}

/** Upper-snake label from an arbitrary id ("aws-access-token.1" -> "AWS_ACCESS_TOKEN"). */
export function toLabel(id: string): string {
  return id
    .replace(/\.\d+$/, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase()
    .slice(0, 48);
}

const WORD_CHAR = /[A-Za-z0-9_]/;
export function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch);
}

export function lineAt(text: string, index: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  let end = text.indexOf("\n", index);
  if (end < 0) end = text.length;
  return { start, end };
}
