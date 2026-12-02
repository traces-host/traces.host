import type { RedactionCategory } from "@traces-host/format";
import type { NerEntity, NerLabel } from "../types.js";
import { type Detection, PRIORITY } from "./common.js";
import type { CompiledHints } from "./hints.js";
import { COARSE_LOCATIONS, COMMON_WORDS, TECH_TERMS } from "./words.js";

/**
 * Turns NER entities into detections, filtering the false positives NER models produce on
 * coding transcripts (technology names, code identifiers, coarse locations).
 */

const LABEL_MAP: Record<NerLabel, { label: string; category: RedactionCategory } | null> = {
  person: { label: "PERSON", category: "person" },
  org: { label: "ORG", category: "org" },
  location: { label: "LOCATION", category: "location" },
  address: { label: "ADDRESS", category: "address" },
  email: { label: "EMAIL", category: "email" },
  phone: { label: "PHONE", category: "phone" },
  account: { label: "ACCOUNT_NUMBER", category: "identity" },
  url: { label: "URL", category: "identity" },
  date: { label: "DATE", category: "identity" },
  secret: { label: "SECRET", category: "secret" },
};

const CODE_CHARS_RE = /[_$(){}[\]<>=\\;`|#*^~]/;

/** Trims punctuation/whitespace NER spans often include. */
function trimSpan(text: string, start: number, end: number): [number, number] {
  while (start < end && /[\s"'“”‘’.,:;!?()[\]{}<>]/.test(text[start]!)) start++;
  while (end > start && /[\s"'“”‘’.,:;!?()[\]{}<>]/.test(text[end - 1]!)) end--;
  // Possessive: "Jmarlow's" -> "Jmarlow"
  if (/['’]s$/i.test(text.slice(start, end)) && end - start > 3) end -= 2;
  return [start, end];
}

function looksLikeCode(value: string, text: string, start: number, end: number): boolean {
  if (CODE_CHARS_RE.test(value)) return true;
  if (/[a-z][A-Z]/.test(value) && !/\s/.test(value)) return true; // camelCase
  if (/^[a-z0-9.-]+$/.test(value)) return true; // lowercase token (package/file names)
  if (/\.[a-z]{1,4}$/i.test(value) && !/\s/.test(value)) return true; // file.ext
  if (/\//.test(value)) return true;
  const prev = text[start - 1];
  const next = text[end];
  // Identifier context: obj.Name, Name.method, @Name, Name(, Name_x
  if (prev === "." || prev === "@" || prev === "/" || prev === "_" || prev === "-") return true;
  if (
    next === "(" ||
    next === "_" ||
    next === "/" ||
    (next === "." && /[A-Za-z]/.test(text[end + 1] ?? ""))
  )
    return true;
  return false;
}

export interface NerFilterOptions {
  threshold: number;
  hints: CompiledHints;
}

export function entityToDetection(
  text: string,
  e: NerEntity,
  opts: NerFilterOptions,
): Detection | null {
  if (e.score < opts.threshold) return null;
  const mapped = LABEL_MAP[e.label];
  if (!mapped) return null;
  if (e.start < 0 || e.end > text.length || e.end <= e.start) return null;
  const [start, end] = trimSpan(text, e.start, e.end);
  if (end - start < 2) return null;
  const value = text.slice(start, end);
  const lower = value.toLowerCase();
  if (opts.hints.isAllowed(value)) return null;
  // Entities overlapping a trusted placeholder are dropped when detections are resolved.
  if (value.includes("\n")) return null;
  const hint = opts.hints.termFor(value);
  if (hint) {
    return {
      category: hint.category,
      rule: `ner-${e.label}`,
      label: hint.label,
      start,
      end,
      confidence: "medium",
      priority: PRIORITY.ner,
      key: hint.key,
      ...(hint.persona ? { persona: true } : {}),
    };
  }
  if (e.label === "person" || e.label === "org" || e.label === "location") {
    if (TECH_TERMS.has(lower) || lower.split(/\s+/).every((w) => TECH_TERMS.has(w))) return null;
    if (looksLikeCode(value, text, start, end)) return null;
    if (/\d/.test(value)) return null;
    if (!/^[\p{Lu}]/u.test(value)) return null;
    if (e.label === "location" && COARSE_LOCATIONS.has(lower)) return null;
    if (!/\s/.test(value) && COMMON_WORDS.has(lower) && e.label !== "person") return null;
    if (value.length > 80) return null;
  }
  return {
    category: mapped.category,
    rule: `ner-${e.label}`,
    label: mapped.label,
    start,
    end,
    confidence: "medium",
    priority: e.label === "person" ? PRIORITY.person : PRIORITY.ner,
    key: lower.replace(/\s+/g, " "),
  };
}

/** Comment-like blocks in code/tool output (natural language worth sending to NER). */
const COMMENT_LINE_RE =
  /^[ \t]*(?:\/\/+|#(?![!#]|include|define|if|endif|import|pragma|region|endregion)|\/\*+|\*(?!\/)|--(?!-)|;+|%|<!--|""")[ \t]?(.*)$/;

export function commentSpans(text: string, maxSpans = 2000): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let pos = 0;
  let blockStart = -1;
  let blockEnd = -1;
  while (pos <= text.length && out.length < maxSpans) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    const m = COMMENT_LINE_RE.exec(line);
    // Require some prose: at least two letters-words.
    if (m && /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(m[1] ?? "")) {
      if (blockStart < 0) blockStart = pos;
      blockEnd = nl;
    } else if (blockStart >= 0) {
      out.push({ start: blockStart, end: blockEnd });
      blockStart = -1;
    }
    if (nl >= text.length) break;
    pos = nl + 1;
  }
  if (blockStart >= 0) out.push({ start: blockStart, end: blockEnd });
  return out;
}
