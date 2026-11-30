import { PLACEHOLDER_PATTERN } from "@traces-host/format";

export type RedactionSegment = {
  type: "redaction";
  /** The full placeholder, e.g. "[REDACTED_EMAIL_1]". */
  value: string;
  /** Upper-case category, e.g. "EMAIL", "SECRET_AWS_ACCESS_KEY", "FILE_CONTENT". */
  category: string;
  /** Ordinal within the trace (same original value → same index), when present. */
  index: number | null;
  /** Extra detail, e.g. ".env" in "[REDACTED_FILE_CONTENT: .env]". */
  detail: string | null;
};

export type TextSegment = { type: "text"; value: string } | RedactionSegment;

/** Parses one placeholder string into its parts (null if it is not a placeholder). */
export function parsePlaceholder(value: string): Omit<RedactionSegment, "type" | "value"> | null {
  const m = /^\[REDACTED_([A-Z0-9_]+?)(?:_(\d+))?(?:: ([^\]\n]{1,80}))?\]$/.exec(value);
  if (!m) return null;
  return {
    category: m[1]!,
    index: m[2] ? Number.parseInt(m[2], 10) : null,
    detail: m[3] ?? null,
  };
}

/**
 * Splits text into plain runs and redaction placeholders (PLACEHOLDER_PATTERN from
 * @traces-host/format) so the UI can render placeholders as chips. Never returns empty runs.
 */
export function splitPlaceholders(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  const re = new RegExp(PLACEHOLDER_PATTERN.source, "g");
  let last = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index > last) out.push({ type: "text", value: text.slice(last, m.index) });
    const parsed = parsePlaceholder(m[0]);
    out.push(
      parsed
        ? { type: "redaction", value: m[0], ...parsed }
        : { type: "redaction", value: m[0], category: "UNKNOWN", index: null, detail: null },
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", value: text.slice(last) });
  return out;
}

export function hasPlaceholder(text: string): boolean {
  return new RegExp(PLACEHOLDER_PATTERN.source).test(text);
}

export function countPlaceholders(text: string): number {
  return text.match(new RegExp(PLACEHOLDER_PATTERN.source, "g"))?.length ?? 0;
}

/** Category of each placeholder in `text`, in order ("UNKNOWN" when it can't be parsed). */
export function placeholderCategories(text: string): string[] {
  if (!text.includes("[REDACTED_")) return [];
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(PLACEHOLDER_PATTERN.source, "g")))
    out.push(parsePlaceholder(m[0])?.category ?? "UNKNOWN");
  return out;
}

/** True when `text` has a placeholder of `category` (any placeholder when `category` is null). */
export function hasPlaceholderOf(text: string, category: string | null): boolean {
  if (!text.includes("[REDACTED_")) return false;
  if (category === null) return hasPlaceholder(text);
  return placeholderCategories(text).includes(category);
}

/** Human label for a placeholder category: "SECRET_AWS_ACCESS_KEY" → "secret · aws access key". */
export function categoryLabel(category: string): string {
  const lower = category.toLowerCase();
  if (lower.startsWith("secret_")) return `secret · ${lower.slice(7).replace(/_/g, " ")}`;
  return lower.replace(/_/g, " ");
}

/** Visual group used for chip colors. */
export function categoryTone(category: string): "danger" | "warn" | "info" | "neutral" {
  const c = category.toUpperCase();
  if (
    c.startsWith("SECRET") ||
    c === "FILE_CONTENT" ||
    c === "URL_SECRET" ||
    c === "CREDIT_CARD" ||
    c === "HIGH_ENTROPY"
  )
    return "danger";
  if (["EMAIL", "PHONE", "PERSON", "SSN", "IBAN", "ADDRESS", "GEO", "IDENTITY"].includes(c))
    return "warn";
  if (["PATH", "USERNAME", "HOSTNAME", "GIT_REMOTE", "GIT_SHA", "IP", "MAC"].includes(c))
    return "info";
  return "neutral";
}

export type TokenPiece<T> =
  | { type: "token"; token: T; content: string }
  | { type: "redaction"; segment: RedactionSegment };

/**
 * Re-segments one line of syntax tokens so placeholders that span several tokens (e.g. "[" +
 * "REDACTED_EMAIL_1" + "]") become a single redaction piece; token text around them is clipped.
 */
export function segmentTokens<T extends { content: string }>(tokens: T[]): TokenPiece<T>[] {
  const text = tokens.map((t) => t.content).join("");
  const ranges: { start: number; end: number; segment: RedactionSegment }[] = [];
  let pos = 0;
  for (const s of splitPlaceholders(text)) {
    if (s.type === "redaction") ranges.push({ start: pos, end: pos + s.value.length, segment: s });
    pos += s.value.length;
  }
  if (ranges.length === 0)
    return tokens.map((t) => ({ type: "token", token: t, content: t.content }));
  const out: TokenPiece<T>[] = [];
  let offset = 0;
  let r = 0;
  for (const t of tokens) {
    const tStart = offset;
    const tEnd = offset + t.content.length;
    offset = tEnd;
    let cursor = tStart;
    while (cursor < tEnd) {
      const range = ranges[r];
      if (!range || range.start >= tEnd) {
        out.push({ type: "token", token: t, content: t.content.slice(cursor - tStart) });
        cursor = tEnd;
        break;
      }
      if (cursor < range.start) {
        out.push({
          type: "token",
          token: t,
          content: t.content.slice(cursor - tStart, range.start - tStart),
        });
        cursor = range.start;
        continue;
      }
      // Inside a placeholder: emit it once (at its first character) and skip what it covers.
      if (cursor === range.start) out.push({ type: "redaction", segment: range.segment });
      const skipTo = Math.min(range.end, tEnd);
      cursor = skipTo;
      if (skipTo === range.end) r++;
    }
  }
  return out;
}
