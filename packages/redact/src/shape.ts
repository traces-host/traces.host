import {
  INTERNAL_HOST_SUFFIXES,
  KNOWN_SECRET_PREFIXES,
  PEM_TYPES,
  ReplacementShape,
  SSH_KEY_ALGOS,
  type TokenCharset,
} from "@traces-host/format";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { PUBLIC_EMAIL_DOMAINS } from "./detect/words.js";

/**
 * Derives a replacement shape (format only, see @traces-host/format shapes.ts) from a
 * redacted value. The result is validated against the strict schema before it is returned,
 * so a shape can never carry free text from the original; anything that does not fit
 * returns null (the surrogate generator then falls back to the placeholder label).
 */

export interface ShapeInput {
  label: string;
  category: string;
  rule: string;
  persona?: boolean;
}

const PREFIXES_LONGEST_FIRST = [...KNOWN_SECRET_PREFIXES].sort((a, b) => b.length - a.length);
const STATE_RE =
  /(?:,\s*|\s)(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;

type TextCase = "title" | "lower" | "upper" | "mixed";

function textCase(s: string): TextCase {
  const letters = s.replace(/[^\p{L}]/gu, "");
  if (!letters) return "lower";
  if (letters === letters.toLowerCase()) return "lower";
  if (letters === letters.toUpperCase() && letters.length > 1) return "upper";
  const words = s.split(/[\s._/-]+/).filter(Boolean);
  if (words.every((w) => /^\p{Lu}[\p{Ll}'’]*$/u.test(w))) return "title";
  return "mixed";
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function firstSep(s: string): " " | "-" | "_" | "." | "/" | "" {
  const m = /[ \-_./]/.exec(s);
  return (m?.[0] as " " | "-" | "_" | "." | "/" | undefined) ?? "";
}

function tokenCount(s: string): number {
  return clamp(s.split(/[\s._/-]+/).filter(Boolean).length, 1, 6);
}

export function charsetOf(body: string): TokenCharset {
  if (/^\d+$/.test(body)) return "digits";
  if (/^[0-9a-f]+$/.test(body)) return "hex";
  if (/^[0-9A-F]+$/.test(body)) return "hexupper";
  if (/^[a-z]+$/.test(body)) return "lower";
  if (/^[A-Z]+$/.test(body)) return "upper";
  if (/^[a-z0-9]+$/.test(body)) return "alnumlower";
  if (/^[A-Z2-7]+=*$/.test(body)) return "b32";
  if (/^[A-Z0-9]+$/.test(body)) return "alnumupper";
  if (/^[A-Za-z0-9]+$/.test(body)) return "b62";
  if (/^[A-Za-z0-9_-]+$/.test(body)) return "b64url";
  if (/^[A-Za-z0-9+/]+=*$/.test(body)) return "b64";
  return "ascii";
}

function emailShape(original: string, persona: boolean): unknown {
  const value = original.replace(/%40/gi, "@");
  const at = value.lastIndexOf("@");
  if (at <= 0) return null;
  const local = value.slice(0, at);
  const domain = value
    .slice(at + 1)
    .toLowerCase()
    .replace(/\.$/, "");
  let style: string;
  if (/^[a-z]+\.[a-z]+$/i.test(local)) style = "first.last";
  else if (/^[a-z]+_[a-z]+$/i.test(local)) style = "first_last";
  else if (/^[a-z]+$/i.test(local))
    style = local.length <= 5 ? "first" : local.length <= 8 ? "flast" : "firstlast";
  else if (/^[a-z][a-z._-]*\d+$/i.test(local)) style = "handle_digits";
  else style = "handle";
  const domainKind = PUBLIC_EMAIL_DOMAINS.has(domain)
    ? "public"
    : /\.edu(?:\.[a-z]{2})?$|\.ac\.[a-z]{2}$/.test(domain)
      ? "edu"
      : /\.gov(?:\.[a-z]{2})?$|\.mil$/.test(domain)
        ? "gov"
        : "org";
  return {
    kind: "email",
    local: style,
    domain: domainKind,
    ...(persona ? { persona: 1 } : {}),
  };
}

function phoneShape(original: string): unknown {
  const v = original.trim().replace(/\s/g, " ");
  let cc = "1";
  try {
    const p = parsePhoneNumberFromString(v, "US");
    if (p?.countryCallingCode) cc = String(p.countryCallingCode);
  } catch {
    // keep default
  }
  return { kind: "phone", cc, mask: v.replace(/\d/g, "d") };
}

function cardBrand(d: string): string {
  if (/^4/.test(d)) return "visa";
  if (/^(?:5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/.test(d)) return "mastercard";
  if (/^3[47]/.test(d)) return "amex";
  if (/^(?:6011|65|64[4-9])/.test(d)) return "discover";
  if (/^35/.test(d)) return "jcb";
  if (/^3(?:0[0-5]|[68])/.test(d)) return "diners";
  if (/^62/.test(d)) return "unionpay";
  return "other";
}

function addressShape(original: string, rule: string): unknown {
  let style = "street";
  if (rule === "po-box" || /^P\.?\s?O\.?\s+Box/i.test(original)) style = "po_box";
  else if (rule === "city-state-zip") style = "city_state_zip";
  else if (/(?:straße|strasse|str\.|weg|gasse|platz|allee|ring|damm|ufer)\s+\d/i.test(original))
    style = "eu_street_de";
  else if (
    /^\d{1,4}(?:bis|ter)?,?\s+(?:rue|avenue|boulevard|bd|chemin|place|allée|impasse|quai)\b/i.test(
      original,
    )
  )
    style = "eu_street_fr";
  return {
    kind: "address",
    style,
    unit: /\b(?:Apt|Apartment|Suite|Ste|Unit|Floor|Fl)\b|#\s*\w/i.test(original),
    city: style === "city_state_zip" || /,\s*\p{Lu}\p{Ll}/u.test(original),
    state: STATE_RE.test(original),
    zip: /\b\d{5}(?:-\d{4})?$|\b\d{4,5}\s+\p{Lu}/u.test(original),
  };
}

function secretShape(original: string): unknown {
  if (/^-----BEGIN /.test(original)) {
    const header = /^-----BEGIN ([A-Z ]+?)-----/.exec(original)?.[1] ?? "";
    const type = (PEM_TYPES as readonly string[]).includes(header) ? header : "PRIVATE KEY";
    const body = original.split(/\r?\n|\\n/).filter((l) => l && !/^-----/.test(l) && !/:/.test(l));
    const escaped = !original.includes("\n") && original.includes("\\n");
    return { kind: "pem", type, lines: clamp(body.length, 1, 80), ...(escaped ? { escaped } : {}) };
  }
  if (/^eyJ[\w-]{4,}\.eyJ[\w-]{4,}\.[\w-]*$/.test(original)) return { kind: "jwt" };
  const prefix = PREFIXES_LONGEST_FIRST.find(
    (p) => original.startsWith(p) && original.length > p.length,
  );
  const body = prefix ? original.slice(prefix.length) : original;
  return {
    kind: "token",
    ...(prefix ? { prefix } : {}),
    length: clamp(original.length, 1, 1024),
    charset: charsetOf(body),
  };
}

function termShape(original: string): unknown {
  const chars = /^\d+$/.test(original) ? "digits" : /\d/.test(original) ? "alnum" : "alpha";
  return {
    kind: "term",
    tokens: clamp(original.split(/[\s._/-]+/).filter(Boolean).length, 1, 8),
    case: textCase(original),
    sep: firstSep(original),
    chars,
    length: clamp(original.length, 1, 128),
  };
}

function rawShape(d: ShapeInput, original: string): unknown {
  const persona = d.persona === true;
  const label = d.label;
  if (label === "EMAIL" || d.category === "email") return emailShape(original, persona);
  if (label === "PHONE") return phoneShape(original);
  if (label === "IP") return { kind: "ip", version: original.includes(":") ? 6 : 4 };
  if (label === "MAC") {
    const sep = original.includes(":") ? ":" : original.includes("-") ? "-" : ".";
    return { kind: "mac", sep, upper: /[A-F]/.test(original) && !/[a-f]/.test(original) };
  }
  if (label === "CREDIT_CARD") {
    const digits = original.replace(/\D/g, "");
    const parts = original.split(/[ -]/).filter(Boolean);
    const sep = original.includes(" ") ? " " : original.includes("-") ? "-" : "";
    return {
      kind: "card",
      brand: cardBrand(digits),
      groups: sep ? parts.map((p) => p.length) : [digits.length],
      sep,
    };
  }
  if (label === "SSN")
    return {
      kind: "ssn",
      sep: original.includes("-") ? "-" : original.includes(" ") ? " " : "",
    };
  if (label === "IBAN")
    return {
      kind: "iban",
      country: original.slice(0, 2).toUpperCase(),
      grouped: original.includes(" "),
    };
  if (label === "GEO") {
    const form = original.includes("°") ? "dms" : original.includes(",") ? "pair" : "field";
    const decimals = /\.(\d+)/.exec(original)?.[1]?.length ?? 0;
    return { kind: "geo", form, decimals: clamp(decimals, 0, 10) };
  }
  if (label === "ADDRESS") return addressShape(original, d.rule);
  if (label === "PERSON" || label === "ORG" || label === "LOCATION") {
    const entity = label === "PERSON" ? "person" : label === "ORG" ? "org" : "location";
    return {
      kind: "name",
      entity,
      tokens: tokenCount(original),
      case: textCase(original),
      ...(persona && entity === "person" ? { persona: 1 } : {}),
    };
  }
  if (label === "USERNAME") {
    const style = /^[a-z]+\.[a-z]+$/i.test(original)
      ? "first.last"
      : /^[a-z]+_[a-z]+$/i.test(original)
        ? "first_last"
        : /\d$/.test(original)
          ? "word_digits"
          : "word";
    return {
      kind: "username",
      style,
      case: textCase(original),
      ...(persona ? { persona: 1 } : {}),
    };
  }
  if (label === "GIT_OWNER" || label === "GIT_REPO" || label === "MCP_SERVER" || label === "PATH") {
    return {
      kind: "slug",
      role: label === "GIT_OWNER" ? "owner" : "repo",
      tokens: tokenCount(original),
      sep: firstSep(original),
      case: textCase(original),
      ...(persona ? { persona: 1 } : {}),
    };
  }
  if (label === "HOST" || label === "DOMAIN") {
    const lower = original.toLowerCase();
    const suffix =
      INTERNAL_HOST_SUFFIXES.find((s) => lower === s || lower.endsWith(`.${s}`)) ?? "public";
    return { kind: "host", labels: clamp(lower.split(".").length, 1, 8), suffix };
  }
  if (label === "SSH_PUBLIC_KEY") {
    const parts = original.trim().split(/\s+/);
    const algo = (SSH_KEY_ALGOS as readonly string[]).includes(parts[0] ?? "")
      ? parts[0]
      : "ssh-ed25519";
    return { kind: "ssh_pub", algo, comment: parts.length >= 3 };
  }
  if (label === "URL") return { kind: "url", https: /^https:/i.test(original) };
  if (label === "ACCOUNT_NUMBER" || label === "DATE") {
    return {
      kind: "pattern",
      mask: original
        .replace(/\d/g, "d")
        .replace(/\p{Lu}/gu, "A")
        .replace(/\p{Ll}/gu, "a"),
    };
  }
  if (
    d.category === "secret" ||
    d.category === "url_secret" ||
    d.category === "high_entropy" ||
    label.startsWith("SECRET")
  )
    return secretShape(original);
  return termShape(original);
}

export function shapeFor(d: ShapeInput, original: string): ReplacementShape | null {
  if (!original) return null;
  let raw: unknown;
  try {
    raw = rawShape(d, original);
  } catch {
    return null;
  }
  if (!raw) return null;
  const parsed = ReplacementShape.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Shape for a manual redaction: if the whole string is a recognizable value (detected by the
 * scanner with `classify`), use that value's shape; otherwise a generic term shape.
 */
export function manualShapeFor(
  original: string,
  classify: (s: string) => ShapeInput | null,
): ReplacementShape | null {
  const d = classify(original);
  return shapeFor(d ?? { label: "MANUAL", category: "manual", rule: "manual" }, original);
}

/**
 * Combines shapes from earlier passes with newly recorded ones, keeping only placeholders that
 * are still present. Returns undefined when nothing is left (the field is then omitted).
 */
export function mergeShapes(
  prior: Record<string, ReplacementShape> | undefined,
  added: Map<string, ReplacementShape> | Record<string, ReplacementShape>,
  present: Set<string>,
): Record<string, ReplacementShape> | undefined {
  const out: Record<string, ReplacementShape> = {};
  const entries = added instanceof Map ? [...added.entries()] : Object.entries(added);
  for (const [k, v] of Object.entries(prior ?? {})) if (present.has(k)) out[k] = v;
  for (const [k, v] of entries) if (present.has(k) && !(k in out)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}
