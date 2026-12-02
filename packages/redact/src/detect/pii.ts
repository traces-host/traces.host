import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { EXAMPLE_IBANS } from "../surrogates/data.js";
import { type Detection, lineAt, PRIORITY } from "./common.js";
import { IBAN_LENGTHS } from "./iban-lengths.js";

/**
 * Structured PII detectors: emails, phone numbers, IP and MAC addresses, payment cards,
 * SSNs, IBANs, GPS coordinates and street addresses. Each detector is tuned to avoid the
 * look-alikes that fill coding transcripts (versions, timestamps, line numbers, hashes).
 */

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,63}[A-Za-z0-9_%+-])?)@((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+([A-Za-z]{2,24}))(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g;

/** "TLDs" that are really file extensions (`icon@2x.png`, `pkg@1.0.0.tgz`). */
const FILE_EXT_TLDS = new Set(
  "png jpg jpeg gif svg webp ico bmp tif tiff js mjs cjs ts mts cts tsx jsx css scss sass less json map lock txt html htm xml yml yaml vue svelte woff woff2 ttf otf eot wasm toml tgz zip gz tar md mdx py rb rs go java kt swift php sh bash zsh log csv pdf".split(
    " ",
  ),
);
const EXAMPLE_DOMAIN_RE =
  /(?:^|\.)(?:example\.(?:com|org|net|edu)|example|test|invalid|localhost|domain\.(?:com|tld)|email\.com|company\.com|yourdomain\.com|yourcompany\.com|acme\.test)$/i;
export const BOT_EMAILS: ReadonlySet<string> = new Set([
  "noreply@anthropic.com",
  "noreply@github.com",
  "noreply@openai.com",
  "support@github.com",
]);

export function detectEmails(text: string, out: Detection[]): void {
  if (!text.includes("@")) return;
  for (const m of text.matchAll(EMAIL_RE)) {
    const local = m[1]!;
    const domain = m[2]!;
    const tld = m[3]!.toLowerCase();
    if (FILE_EXT_TLDS.has(tld)) continue;
    if (EXAMPLE_DOMAIN_RE.test(domain)) continue;
    const lowerLocal = local.toLowerCase();
    // git@github.com:owner/repo is an SSH remote, not an address.
    if (lowerLocal === "git" || lowerLocal === "ssh") continue;
    const value = m[0];
    if (BOT_EMAILS.has(value.toLowerCase())) continue;
    // user:password@host inside URLs is handled by the URL credential rules.
    const before = text.slice(Math.max(0, m.index - 300), m.index);
    if (/[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:$/i.test(before)) continue;
    // scheme://user@host is URL userinfo (git remote users and tokens have their own rules).
    if (/:\/\/$/.test(before)) continue;
    // Package specs like `npm:@scope/pkg@x` never reach here (no TLD); decorators have no local part.
    out.push({
      category: "email",
      rule: "email",
      label: "EMAIL",
      start: m.index,
      end: m.index + value.length,
      confidence: "high",
      priority: PRIORITY.email,
      key: value.toLowerCase(),
    });
  }
}

// ---------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------

const PHONE_FORMATTED_RE =
  /(?<![\w.+/:#-])(\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?|\d{1,4}[\s.-])\d{2,8}(?:[\s.-]\d{2,5}){0,3}(?![\w-]|\.\d)/g;
const PHONE_INTL_COMPACT_RE = /(?<![\w.+/:#-])\+\d{8,15}(?![\w.-]*\d)/g;
const PHONE_PLAIN_RE = /(?<![\w.+/:#-])\d{10,11}(?![\w.-]*\d)/g;
const PHONE_KEYWORD_RE =
  /(?:phone|tel|telephone|mobile|cell|fax|sms|whatsapp|signal|call(?:\s+me)?|text\s+me|contact|number)\b[^\n]{0,24}$/i;

function phoneLooksLikeOther(candidate: string, text: string, start: number, end: number): boolean {
  const c = candidate.trim();
  // Dates and times.
  if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}/.test(c) || /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(c))
    return true;
  // Version strings / IPs / decimals: dot-only separators without +.
  if (
    !c.startsWith("+") &&
    /^[\d.]+$/.test(c) &&
    c.split(".").length >= 3 &&
    c.split(".").some((g) => g.length < 3)
  )
    return true;
  // Space separated groups of 1-2 digits (matrix/array output) are rarely phones.
  if (
    !c.startsWith("+") &&
    !c.includes("(") &&
    c.split(/[\s.-]/).filter((g) => g.length <= 2).length >= 3
  )
    return true;
  const prev = text.slice(Math.max(0, start - 12), start);
  if (
    /\b(?:v|version|ver|line|lines|port|pid|id)\s*[:=]?\s*$/i.test(prev) ||
    /(?:#|\bL)\s*$/.test(prev)
  )
    return true;
  const next = text.slice(end, end + 3);
  if (/^(?::\d|ms|px|kb|mb|gb|%)/i.test(next)) return true;
  return false;
}

/**
 * Numbers reserved for fiction/drama: NANP NXX-555-0100..0199, Ofcom 07700 900xxx and
 * 020 7946 0xxx, ACMA (0x) 5550 xxxx. They reach nobody (and are what synthetic replacements use).
 */
export function isFictionalPhone(digits: string): boolean {
  return (
    /^1?[2-9]\d{2}55501\d{2}$/.test(digits) ||
    /^(?:44|0)(?:7700900\d{3}|2079460\d{3})$/.test(digits) ||
    /^(?:61|0)[2378]5550\d{4}$/.test(digits)
  );
}

function validPhone(candidate: string): boolean {
  const c = candidate.trim();
  const digits = c.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  if (isFictionalPhone(digits)) return false;
  try {
    const p = parsePhoneNumberFromString(c, "US");
    return !!p && p.isValid();
  } catch {
    return false;
  }
}

export function detectPhones(text: string, out: Detection[]): void {
  if (!/\d{2}/.test(text)) return;
  const push = (start: number, value: string, confidence: "high" | "medium") => {
    const digits = value.replace(/\D/g, "");
    out.push({
      category: "phone",
      rule: "phone",
      label: "PHONE",
      start,
      end: start + value.length,
      confidence,
      priority: PRIORITY.phone,
      key: digits.length === 10 ? `1${digits}` : digits,
    });
  };
  for (const m of text.matchAll(PHONE_FORMATTED_RE)) {
    let value = m[0];
    let start = m.index;
    // Trim leading whitespace captured by the optional prefix.
    const lead = value.length - value.trimStart().length;
    start += lead;
    value = value.trim();
    if (phoneLooksLikeOther(value, text, start, start + value.length)) continue;
    if (!validPhone(value)) continue;
    const before = text.slice(lineAt(text, start).start, start);
    const keyword = PHONE_KEYWORD_RE.test(before);
    push(start, value, value.startsWith("+") || value.includes("(") || keyword ? "high" : "medium");
  }
  for (const m of text.matchAll(PHONE_INTL_COMPACT_RE)) {
    if (validPhone(m[0])) push(m.index, m[0], "high");
  }
  for (const m of text.matchAll(PHONE_PLAIN_RE)) {
    const before = text.slice(lineAt(text, m.index).start, m.index);
    if (!PHONE_KEYWORD_RE.test(before)) continue;
    if (validPhone(m[0])) push(m.index, m[0], "medium");
  }
}

// ---------------------------------------------------------------------------
// IP addresses
// ---------------------------------------------------------------------------

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_RE = new RegExp(`(?<![\\w.=~^-])(${OCTET}(?:\\.${OCTET}){3})(?![\\w-]|\\.\\d)`, "g");

/** True for addresses that identify nobody: private, loopback, link-local, docs, multicast... */
export function isNonPublicIpv4(ip: string): boolean {
  const p = ip.split(".").map(Number) as [number, number, number, number];
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / tailnets
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  // Network addresses (CIDR bases) and well-known public resolvers identify nobody.
  if (ip.endsWith(".0")) return true;
  if (WELL_KNOWN_IPS.has(ip)) return true;
  return false;
}
const WELL_KNOWN_IPS = new Set([
  "8.8.8.8",
  "8.8.4.4",
  "1.1.1.1",
  "1.0.0.1",
  "9.9.9.9",
  "149.112.112.112",
  "208.67.222.222",
  "208.67.220.220",
  "4.4.4.4",
]);

const VERSION_CONTEXT_RE =
  /(?:version|ver|release|build|rev|v|node|python|chrome|firefox|safari|edge|opera|android|ios|windows nt|os x|mozilla|webkit|gecko|agent|sdk|api|tag|semver)\s*[:=/]?\s*v?$/i;

export function detectIpv4(text: string, out: Detection[]): void {
  if (!/\d\.\d/.test(text)) return;
  for (const m of text.matchAll(IPV4_RE)) {
    const ip = m[1]!;
    if (isNonPublicIpv4(ip)) continue;
    const start = m.index;
    const before = text.slice(Math.max(0, start - 24), start);
    // `Chrome/120.0.6099.129`, `node/18.1.0.2` (product/version) but not `http://1.2.3.4`.
    if (/[A-Za-z0-9]\/$/.test(before) && !/\/\/$/.test(before)) continue;
    if (VERSION_CONTEXT_RE.test(before)) continue;
    // `pkg@1.2.3.4` is a version; `deploy@203.0.113.9` (ssh) is an address.
    if (
      before.endsWith("@") &&
      (/(?:^|[\s"'(])@?[\w.-]*\/[\w.-]+@$/.test(before) ||
        ip.split(".").every((n) => Number(n) < 20))
    )
      continue;
    // Small-number quads (1.2.3.4-style) next to versions are almost always versions.
    const parts = ip.split(".").map(Number);
    if (
      parts.every((n) => n < 20) &&
      /\b(?:v|version)\b/i.test(text.slice(Math.max(0, start - 60), start))
    )
      continue;
    out.push({
      category: "ip",
      rule: "ipv4",
      label: "IP",
      start,
      end: start + ip.length,
      confidence: "medium",
      priority: PRIORITY.ip,
      key: ip,
    });
  }
}

const IPV6_CANDIDATE_RE = /(?<![\w:.])((?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4})(?![\w:])/g;

function parseIpv6(s: string): number[] | null {
  if (!s.includes(":")) return null;
  const dbl = s.split("::");
  if (dbl.length > 2) return null;
  const parseGroups = (x: string) => (x === "" ? [] : x.split(":"));
  const head = parseGroups(dbl[0]!);
  const tail = dbl.length === 2 ? parseGroups(dbl[1]!) : [];
  if ([...head, ...tail].some((g) => !/^[0-9A-Fa-f]{1,4}$/.test(g))) return null;
  const n = head.length + tail.length;
  if (dbl.length === 1 && n !== 8) return null;
  if (dbl.length === 2 && n > 7) return null;
  const fill = dbl.length === 2 ? new Array(8 - n).fill("0") : [];
  return [...head, ...fill, ...tail].map((g) => Number.parseInt(g, 16));
}

export function isNonPublicIpv6(g: number[]): boolean {
  const [a = 0, b = 0] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((a & 0xffc0) === 0xfe80) return true; // link-local
  if ((a & 0xfe00) === 0xfc00) return true; // ULA
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return true; // v4-mapped
  return false;
}

export function detectIpv6(text: string, out: Detection[]): void {
  if (!text.includes(":")) return;
  for (const m of text.matchAll(IPV6_CANDIDATE_RE)) {
    const s = m[1]!;
    const groups = s.split(":").filter(Boolean);
    // Require address-like shape: compressed form or full 8 groups, and at least one
    // group that is not a plain short decimal (rules out times like 12:30:45:10).
    if (!s.includes("::") && groups.length !== 8) continue;
    if (groups.length < 2) continue;
    if (!groups.some((g) => /[a-f]/i.test(g) || g.length >= 3)) continue;
    // MAC addresses (6 x 2 hex) are handled separately.
    if (groups.length === 6 && groups.every((g) => g.length === 2) && !s.includes("::")) continue;
    const parsed = parseIpv6(s);
    if (!parsed || isNonPublicIpv6(parsed)) continue;
    out.push({
      category: "ip",
      rule: "ipv6",
      label: "IP",
      start: m.index,
      end: m.index + s.length,
      confidence: "medium",
      priority: PRIORITY.ip,
      key: parsed.map((x) => x.toString(16)).join(":"),
    });
  }
}

// ---------------------------------------------------------------------------
// MAC addresses
// ---------------------------------------------------------------------------

const MAC_RE =
  /(?<![0-9A-Fa-f:.-])((?:[0-9A-Fa-f]{2}([:-]))(?:[0-9A-Fa-f]{2}\2){4}[0-9A-Fa-f]{2})(?![0-9A-Fa-f:-]|\.[0-9A-Fa-f])/g;
const MAC_DOT_RE =
  /(?<![0-9A-Fa-f.])([0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4})(?![0-9A-Fa-f.])/g;

export function detectMacs(text: string, out: Detection[]): void {
  const push = (start: number, value: string) => {
    const hex = value.replace(/[^0-9A-Fa-f]/g, "").toLowerCase();
    if (/^0+$/.test(hex) || /^f+$/.test(hex)) return;
    // All-digit "MACs" are indistinguishable from timestamps like 12:30:45:10:20:30.
    if (!/[a-f]/.test(hex)) return;
    out.push({
      category: "mac",
      rule: "mac",
      label: "MAC",
      start,
      end: start + value.length,
      confidence: "medium",
      priority: PRIORITY.mac,
      key: hex,
    });
  };
  if (/[0-9A-Fa-f]{2}[:-][0-9A-Fa-f]{2}[:-]/.test(text))
    for (const m of text.matchAll(MAC_RE)) push(m.index, m[1]!);
  if (text.includes(".")) {
    for (const m of text.matchAll(MAC_DOT_RE)) {
      const v = m[1]!;
      if (/[a-f]/i.test(v) && /\d/.test(v)) push(m.index, v);
    }
  }
}

// ---------------------------------------------------------------------------
// Payment cards
// ---------------------------------------------------------------------------

const CARD_RE = /(?<![\d.,-]|\d[ -])(\d{4}(?:[ -]?\d{2,6}){2,4}|\d{13,19})(?![\d-]|\.\d|[ -]\d)/g;
const CARD_KEYWORD_RE =
  /(?:card|cc|credit|debit|visa|master\s*card|mastercard|amex|american express|discover|payment|pan|cvv|cvc|billing)\b/i;
const TEST_CARDS = new Set([
  "4242424242424242",
  "4111111111111111",
  "4000056655665556",
  "5555555555554444",
  "2223003122003222",
  "5200828282828210",
  "5105105105105100",
  "378282246310005",
  "371449635398431",
  "6011111111111117",
  "6011000990139424",
  "3056930009020004",
  "36227206271667",
  "3566002020360505",
  "6200000000000005",
  "4012888888881881",
  "4222222222222",
  "4000000000000002",
  "4000000000009995",
  "4000000000000077",
  "4000002500003155",
  "4000000000003220",
  "5454545454545454",
  "4917610000000000",
]);

export function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cardBrandOk(d: string): boolean {
  const n = d.length;
  if (/^4/.test(d)) return n === 13 || n === 16 || n === 19;
  if (/^(?:5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/.test(d)) return n === 16;
  if (/^3[47]/.test(d)) return n === 15;
  if (/^(?:6011|65|64[4-9])/.test(d)) return n >= 16 && n <= 19;
  if (/^35(?:2[89]|[3-8]\d)/.test(d)) return n >= 16 && n <= 19;
  if (/^3(?:0[0-5]|[68])/.test(d)) return n >= 14 && n <= 19;
  if (/^62/.test(d)) return n >= 16 && n <= 19;
  if (/^(?:5018|5020|5038|5893|6304|6759|676[1-3])/.test(d)) return n >= 12 && n <= 19;
  return false;
}

export function detectCards(text: string, out: Detection[]): void {
  if (!/\d{4}/.test(text)) return;
  for (const m of text.matchAll(CARD_RE)) {
    const raw = m[1]!;
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19) continue;
    const seps = raw.match(/[ -]/g);
    if (seps && new Set(seps).size > 1) continue;
    if (!cardBrandOk(digits) || !luhn(digits)) continue;
    if (TEST_CARDS.has(digits) || /^(\d)\1+$/.test(digits)) continue;
    const line = lineAt(text, m.index);
    const ctx = text.slice(
      Math.max(line.start, m.index - 60),
      Math.min(line.end, m.index + raw.length + 30),
    );
    const keyword = CARD_KEYWORD_RE.test(ctx);
    out.push({
      category: "credit_card",
      rule: "credit-card",
      label: "CREDIT_CARD",
      start: m.index,
      end: m.index + raw.length,
      confidence: seps || keyword ? "high" : "medium",
      priority: PRIORITY.creditCard,
      key: digits,
    });
  }
}

// ---------------------------------------------------------------------------
// US Social Security numbers
// ---------------------------------------------------------------------------

const SSN_RE = /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/g;
const SSN_LOOSE_RE = /(?<![\d-])(\d{3})[ ]?(\d{2})[ ]?(\d{4})(?![\d-])/g;
const SSN_KEYWORD_RE = /(?:ssn|social\s+security|soc\.?\s*sec|tax\s*id|tin)\b[^\n]{0,24}$/i;

function ssnValid(a: string, g: string, s: string): boolean {
  if (a === "000" || a === "666" || a[0] === "9") return false;
  if (g === "00" || s === "0000") return false;
  return true;
}

export function detectSsns(text: string, out: Detection[]): void {
  if (!/\d{3}/.test(text)) return;
  const seen = new Set<number>();
  for (const m of text.matchAll(SSN_RE)) {
    if (!ssnValid(m[1]!, m[2]!, m[3]!)) continue;
    seen.add(m.index);
    out.push({
      category: "ssn",
      rule: "ssn",
      label: "SSN",
      start: m.index,
      end: m.index + m[0].length,
      confidence: "high",
      priority: PRIORITY.ssn,
      key: m[1]! + m[2]! + m[3]!,
    });
  }
  if (!/ssn|social|soc\.|tax|tin/i.test(text)) return;
  for (const m of text.matchAll(SSN_LOOSE_RE)) {
    if (seen.has(m.index) || !ssnValid(m[1]!, m[2]!, m[3]!)) continue;
    if (!SSN_KEYWORD_RE.test(text.slice(lineAt(text, m.index).start, m.index))) continue;
    out.push({
      category: "ssn",
      rule: "ssn",
      label: "SSN",
      start: m.index,
      end: m.index + m[0].length,
      confidence: "high",
      priority: PRIORITY.ssn,
      key: m[1]! + m[2]! + m[3]!,
    });
  }
}

// ---------------------------------------------------------------------------
// IBAN
// ---------------------------------------------------------------------------

const IBAN_RE =
  /(?<![A-Za-z0-9])([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)(?![A-Za-z0-9])/g;

export function ibanValid(iban: string): boolean {
  const s = iban.replace(/\s/g, "");
  const len = IBAN_LENGTHS[s.slice(0, 2)];
  if (!len || s.length !== len) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 ? String(code - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** Example IBANs from the SWIFT registry (documentation values, also used as surrogates). */
const EXAMPLE_IBAN_SET = new Set(Object.values(EXAMPLE_IBANS));

export function detectIbans(text: string, out: Detection[]): void {
  if (!/[A-Z]{2}\d{2}/.test(text)) return;
  for (const m of text.matchAll(IBAN_RE)) {
    let value = m[1]!;
    // The optional trailing group may have swallowed a following word; trim to the valid length.
    const compact = value.replace(/\s/g, "");
    const len = IBAN_LENGTHS[compact.slice(0, 2)];
    if (!len || compact.length < len) continue;
    if (compact.length > len) {
      let n = 0;
      let i = 0;
      for (; i < value.length && n < len; i++) if (value[i] !== " ") n++;
      value = value.slice(0, i);
    }
    if (!ibanValid(value)) continue;
    if (EXAMPLE_IBAN_SET.has(value.replace(/\s/g, ""))) continue;
    out.push({
      category: "iban",
      rule: "iban",
      label: "IBAN",
      start: m.index,
      end: m.index + value.length,
      confidence: "high",
      priority: PRIORITY.iban,
      key: value.replace(/\s/g, ""),
    });
  }
}

// ---------------------------------------------------------------------------
// GPS coordinates
// ---------------------------------------------------------------------------

const GEO_PAIR_RE = /(?<![\d.\w-])(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\d.])/g;
const GEO_KEYWORD_RE =
  /(?:lat|lng|lon|long|latitude|longitude|coord|coords|coordinates|gps|geo|location|position|loc|maps?|@|place|address|where)\b|[@=]$|maps\.|q=|ll=|center=/i;
const GEO_DMS_RE =
  /\d{1,3}°\s*\d{1,2}['′]\s*\d{1,2}(?:\.\d+)?["″]?\s*[NS],?\s*\d{1,3}°\s*\d{1,2}['′]\s*\d{1,2}(?:\.\d+)?["″]?\s*[EW]/g;
const GEO_FIELD_RE =
  /(?<=["']?\b(?:lat|latitude|lng|lon|long|longitude)["']?\s*[:=]\s*["']?)(-?\d{1,3}\.\d{3,})/gi;

export function detectGeo(text: string, out: Detection[]): void {
  const push = (start: number, end: number, key: string) =>
    out.push({
      category: "geo",
      rule: "gps",
      label: "GEO",
      start,
      end,
      confidence: "medium",
      priority: PRIORITY.geo,
      key,
    });
  if (/\d\.\d{4}/.test(text)) {
    for (const m of text.matchAll(GEO_PAIR_RE)) {
      const lat = Number(m[1]);
      const lon = Number(m[2]);
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const ctx = text.slice(Math.max(0, m.index - 80), m.index);
      if (!GEO_KEYWORD_RE.test(ctx)) continue;
      push(m.index, m.index + m[0].length, `${lat.toFixed(3)},${lon.toFixed(3)}`);
    }
  }
  if (text.includes("°"))
    for (const m of text.matchAll(GEO_DMS_RE))
      push(m.index, m.index + m[0].length, m[0].replace(/\s/g, ""));
  if (/\b(?:lat|lng|lon)/i.test(text)) {
    for (const m of text.matchAll(GEO_FIELD_RE)) {
      const v = Number(m[1]);
      if (Math.abs(v) > 180 || Number.isInteger(v)) continue;
      push(m.index, m.index + m[1]!.length, v.toFixed(3));
    }
  }
}

// ---------------------------------------------------------------------------
// Street addresses (heuristic)
// ---------------------------------------------------------------------------

const STREET_SUFFIX =
  "Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Ter|Parkway|Pkwy|Circle|Cir|Highway|Hwy|Square|Sq|Trail|Trl|Loop|Alley|Plaza|Crescent|Close|Grove|Gardens|Row|Mews";
const US_STATES =
  "AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC";
const STREET_RE = new RegExp(
  `(?<![\\w.:/-])\\d{1,6}[A-Za-z]?(?:-\\d{1,4})?\\s+(?:(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\\.?\\s+)?(?:(?:[A-Z][a-z]+|\\d{1,3}(?:st|nd|rd|th))\\.?\\s+){1,4}(?:${STREET_SUFFIX})\\b\\.?(?:,?\\s+(?:Apt|Apartment|Suite|Ste|Unit|Floor|Fl|#)\\.?\\s*[A-Za-z0-9-]{1,6})?(?:,\\s*[A-Z][a-zA-Z]+(?:\\s[A-Z][a-zA-Z]+){0,2})?(?:,?\\s*(?:${US_STATES}))?(?:\\s+\\d{5}(?:-\\d{4})?)?`,
  "g",
);
const PO_BOX_RE = /\bP\.?\s?O\.?\s+Box\s+\d{1,7}\b/gi;
const CITY_STATE_ZIP_RE = new RegExp(
  `\\b[A-Z][a-z]+(?:\\s[A-Z][a-z]+){0,2},\\s(?:${US_STATES})\\s\\d{5}(?:-\\d{4})?\\b`,
  "g",
);
const EU_STREET_RE =
  /\b[A-ZÄÖÜ][a-zäöüß]+(?:straße|strasse|str\.|weg|gasse|platz|allee|ring|damm|ufer)\s+\d{1,4}[a-z]?(?:,\s*\d{4,5}\s+[A-ZÄÖÜ][a-zäöüß]+)?|\b\d{1,4}(?:bis|ter)?,?\s+(?:rue|avenue|boulevard|bd|chemin|place|allée|impasse|quai)\s+(?:d[eu']\s?|de la\s|des\s)?[A-ZÀ-Ý][a-zà-ÿ'-]+(?:\s[A-ZÀ-Ý][a-zà-ÿ'-]+){0,3}/g;

export function detectAddresses(text: string, out: Detection[]): void {
  const push = (start: number, value: string, rule: string) =>
    out.push({
      category: "address",
      rule,
      label: "ADDRESS",
      start,
      end: start + value.length,
      confidence: "medium",
      priority: PRIORITY.address,
      key: value.toLowerCase().replace(/\s+/g, " "),
    });
  if (/\d\s+[A-Z0-9]/.test(text)) {
    for (const m of text.matchAll(STREET_RE)) {
      const v = m[0].replace(/[\s,]+$/, "");
      // "3 Way merge", "2 St" etc.: need at least one capitalized name word.
      if (!/\s[A-Z][a-z]{2,}/.test(v)) continue;
      push(m.index, v, "street-address");
    }
    for (const m of text.matchAll(CITY_STATE_ZIP_RE)) push(m.index, m[0], "city-state-zip");
  }
  if (/box/i.test(text)) for (const m of text.matchAll(PO_BOX_RE)) push(m.index, m[0], "po-box");
  if (
    /str|weg|gasse|platz|allee|ring|damm|ufer|rue|avenue|boulevard|bd|chemin|place|all|impasse|quai/i.test(
      text,
    )
  ) {
    for (const m of text.matchAll(EU_STREET_RE)) push(m.index, m[0], "street-address");
  }
}

// ---------------------------------------------------------------------------
// Integers in tool arguments (JSON numbers, see StringContext.numeric)
// ---------------------------------------------------------------------------

/** Lowercase words of an argument name (`cardNumber`, `card_number`, `card-number` → card, number). */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const CARD_KEY_WORDS = new Set(
  "card cc ccnum credit debit pan visa mastercard amex cardnumber creditcard".split(" "),
);
const PHONE_KEY_WORDS = new Set(
  "phone phones telephone tel mobile cell cellphone fax sms whatsapp msisdn phonenumber contact".split(
    " ",
  ),
);

function isSsnKey(words: string[]): boolean {
  const joined = words.join(" ");
  return (
    words.some((w) => w === "ssn" || w === "tin" || w === "taxid") ||
    /\b(?:social security|soc sec|tax id)\b/.test(joined)
  );
}

/** Phone check for a bare digit run: valid as a US number, or (11+ digits) with a leading `+`. */
function numericPhoneValid(digits: string): boolean {
  if (digits.length < 10 || digits.length > 15) return false;
  if (validPhone(digits)) return true;
  return digits.length >= 11 && validPhone(`+${digits}`);
}

/**
 * Detectors for an integer argument (`digits` is its decimal form, optionally signed; `key` is
 * the argument's name). A JSON number carries no separators or surrounding words, so only
 * checks that stand on the digits alone run, never entropy:
 * - payment cards: brand prefix, length and Luhn (high confidence when the key names a card);
 * - phone numbers: 10–15 digits valid per libphonenumber, only when the key names a phone.
 *   Like an unformatted digit run in text (which needs a keyword on its line), a bare 10-digit
 *   number is a valid US phone number about 40% of the time (byte sizes, ids);
 * - US SSNs: 9 valid digits, only when the key names one.
 * Every detection covers the whole value.
 */
export function detectNumericPii(digits: string, key: string, out: Detection[]): void {
  const d = digits.replace(/^-/, "");
  if (!/^\d+$/.test(d) || /^(\d)\1+$/.test(d)) return;
  const words = keyWords(key);
  const whole = { start: 0, end: digits.length };
  if (d.length >= 13 && d.length <= 19 && cardBrandOk(d) && luhn(d) && !TEST_CARDS.has(d)) {
    out.push({
      category: "credit_card",
      rule: "credit-card-number",
      label: "CREDIT_CARD",
      ...whole,
      confidence: words.some((w) => CARD_KEY_WORDS.has(w)) ? "high" : "medium",
      priority: PRIORITY.creditCard,
      key: d,
    });
  }
  if (d.length === 9 && isSsnKey(words) && ssnValid(d.slice(0, 3), d.slice(3, 5), d.slice(5))) {
    out.push({
      category: "ssn",
      rule: "ssn-number",
      label: "SSN",
      ...whole,
      confidence: "high",
      priority: PRIORITY.ssn,
      key: d,
    });
  }
  if (words.some((w) => PHONE_KEY_WORDS.has(w)) && numericPhoneValid(d)) {
    out.push({
      category: "phone",
      rule: "phone-number",
      label: "PHONE",
      ...whole,
      confidence: "high",
      priority: PRIORITY.phone,
      key: d.length === 10 ? `1${d}` : d,
    });
  }
}

export function detectPii(text: string, out: Detection[]): void {
  detectEmails(text, out);
  detectPhones(text, out);
  detectIpv4(text, out);
  detectIpv6(text, out);
  detectMacs(text, out);
  detectCards(text, out);
  detectSsns(text, out);
  detectIbans(text, out);
  detectGeo(text, out);
  detectAddresses(text, out);
}
