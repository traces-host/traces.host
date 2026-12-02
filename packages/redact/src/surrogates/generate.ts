import type { ReplacementShape, TokenCharset } from "@traces-host/format";
import { IBAN_LENGTHS } from "../detect/iban-lengths.js";
import {
  DE_CITIES,
  DE_STREETS,
  EXAMPLE_IBANS,
  FIRST_NAMES,
  FR_CITIES,
  FR_STREETS,
  HOST_LABELS,
  LAST_NAMES,
  ORG_ADJECTIVES,
  ORG_NOUNS,
  ORG_SUFFIXES,
  PLACE_FIRST,
  PLACE_SECOND,
  REPO_WORDS,
  RESERVED_EMAIL_DOMAINS,
  STREET_NAMES,
  STREET_SUFFIXES,
  SYLLABLES,
  TEST_CARD_NUMBERS,
  US_CITIES,
  WORLD_CITIES,
} from "./data.js";
import type { Rng } from "./rng.js";

/**
 * Generators for synthetic replacement values. Every generator draws only from reserved or
 * fictional ranges where such ranges exist (RFC 2606 example domains, RFC 5737/3849
 * documentation IPs, NANP 555-01xx and Ofcom/ACMA drama numbers, test card numbers, SSNs that
 * are never issued, registry example IBANs) and otherwise from invented words. Output uses
 * no quotes, backslashes or apostrophes, so it is safe inside JSON strings and shell text.
 */

export interface Persona {
  first: string;
  last: string;
}

export interface GenContext {
  rng: Rng;
  /** Retry number (0 first); generators vary their output on retries. */
  attempt: number;
  persona: Persona;
}

type Shape<K extends ReplacementShape["kind"]> = Extract<ReplacementShape, { kind: K }>;
type TextCase = "title" | "lower" | "upper" | "mixed";

const ALPHABETS: Record<TokenCharset, string> = {
  digits: "0123456789",
  hex: "0123456789abcdef",
  hexupper: "0123456789ABCDEF",
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  alnumlower: "abcdefghijklmnopqrstuvwxyz0123456789",
  alnumupper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  b62: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  b32: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
  b64url: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
  b64: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
  ascii: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
};

export function applyCase(s: string, c: TextCase): string {
  if (c === "lower") return s.toLowerCase();
  if (c === "upper") return s.toUpperCase();
  return s.replace(/[A-Za-z]+/g, (w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase());
}

const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);

export function randomPersona(rng: Rng): Persona {
  return { first: rng.pick(FIRST_NAMES), last: rng.pick(LAST_NAMES) };
}

function personOf(shape: { persona?: 1 }, ctx: GenContext): Persona {
  return shape.persona ? ctx.persona : randomPersona(ctx.rng);
}

/** Suffix that makes retries of persona-derived values distinct. */
function retrySuffix(ctx: GenContext): string {
  return ctx.attempt === 0 ? "" : String(ctx.attempt + 1);
}

function orgWord(rng: Rng): string {
  return `${rng.pick(ORG_ADJECTIVES)}${rng.pick(ORG_NOUNS)}`.toLowerCase();
}

// ---------------------------------------------------------------------------

function email(shape: Shape<"email">, ctx: GenContext): string {
  const p = personOf(shape, ctx);
  const f = p.first.toLowerCase();
  const l = p.last.toLowerCase();
  const { rng } = ctx;
  let local: string;
  switch (shape.local) {
    case "first.last":
      local = `${f}.${l}`;
      break;
    case "first_last":
      local = `${f}_${l}`;
      break;
    case "firstlast":
      local = `${f}${l}`;
      break;
    case "flast":
      local = `${f[0]}${l}`;
      break;
    case "first":
      local = f;
      break;
    case "handle_digits":
      local = `${f}${rng.digits(2)}`;
      break;
    default:
      local = `${f}-${l}`;
  }
  if (shape.persona) local += retrySuffix(ctx);
  let domain: string;
  switch (shape.domain) {
    case "public":
      domain = rng.pick(RESERVED_EMAIL_DOMAINS);
      break;
    case "edu":
      domain = `${rng.pick(PLACE_FIRST).toLowerCase()}.example.edu`;
      break;
    case "gov":
      domain = `${rng.pick(PLACE_FIRST).toLowerCase()}.gov.example`;
      break;
    default:
      domain = `${orgWord(rng)}.example.com`;
  }
  return `${local}@${domain}`;
}

/** National significant numbers from ranges reserved for fiction. */
function fictionalNational(cc: string, rng: Rng): string | null {
  if (cc === "1") {
    // NANP: any area code + 555-0100..0199 is reserved for fictional use.
    const area = `${rng.range(2, 9)}${rng.range(0, 8)}${rng.range(0, 9)}`;
    return `${area}55501${rng.digits(2)}`;
  }
  if (cc === "44") {
    // Ofcom drama ranges: 07700 900000-900999 and 020 7946 0000-0999.
    return rng.int(2) === 0 ? `7700900${rng.digits(3)}` : `2079460${rng.digits(3)}`;
  }
  if (cc === "61") return `25550${rng.digits(4)}`; // ACMA: (02) 5550 xxxx
  return null;
}

function phone(shape: Shape<"phone">, ctx: GenContext): string {
  const { rng } = ctx;
  const slots = (shape.mask.match(/d/g) ?? []).length;
  const national = fictionalNational(shape.cc, rng);
  let digits: string | undefined;
  if (national) {
    digits = [`${shape.cc}${national}`, `0${national}`, national].find((d) => d.length === slots);
  }
  if (!digits) {
    const lead = shape.mask.trimStart().startsWith("+") ? shape.cc : "";
    digits = (lead + (national ?? "") + rng.digits(slots)).slice(0, slots);
    if (!lead && !national && digits.startsWith("0") && slots > 1)
      digits = `${rng.range(2, 9)}${digits.slice(1)}`;
  }
  let i = 0;
  return shape.mask.replace(/d/g, () => digits![i++] ?? "0");
}

function ip(shape: Shape<"ip">, ctx: GenContext): string {
  const { rng } = ctx;
  if (shape.version === 6) {
    const h = () => rng.int(0x10000).toString(16);
    return `2001:db8:${h()}:${h()}::${h()}`;
  }
  const net = rng.pick(["192.0.2", "198.51.100", "203.0.113"]);
  return `${net}.${rng.range(1, 254)}`;
}

function mac(shape: Shape<"mac">, ctx: GenContext): string {
  const bytes = Array.from({ length: 6 }, () => ctx.rng.int(256));
  bytes[0] = (bytes[0]! | 0x02) & 0xfe; // locally administered, unicast
  let hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  if (shape.upper) hex = hex.toUpperCase();
  if (shape.sep === ".") return hex.match(/.{4}/g)!.join(".");
  return hex.match(/.{2}/g)!.join(shape.sep);
}

function card(shape: Shape<"card">, ctx: GenContext): string {
  const list = TEST_CARD_NUMBERS[shape.brand] ?? TEST_CARD_NUMBERS.visa!;
  const digits = list[(ctx.rng.int(list.length) + ctx.attempt) % list.length]!;
  if (!shape.sep) return digits;
  let groups = shape.groups;
  if (groups.reduce((a, b) => a + b, 0) !== digits.length)
    groups = digits.length === 15 ? [4, 6, 5] : digits.length === 14 ? [4, 6, 4] : [4, 4, 4, 4];
  const out: string[] = [];
  let pos = 0;
  for (const g of groups) {
    out.push(digits.slice(pos, pos + g));
    pos += g;
  }
  return out.join(shape.sep);
}

function ssn(shape: Shape<"ssn">, ctx: GenContext): string {
  const { rng } = ctx;
  // 987-65-4320..4329 are reserved for advertising; area 666 is never issued.
  const parts =
    ctx.attempt < 3
      ? ["987", "65", `432${rng.digits(1)}`]
      : [
          "666",
          String(rng.range(1, 99)).padStart(2, "0"),
          String(rng.range(1, 9999)).padStart(4, "0"),
        ];
  return parts.join(shape.sep);
}

function ibanChecksum(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`;
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 ? String(code - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return String(98 - rem).padStart(2, "0");
}

function iban(shape: Shape<"iban">, ctx: GenContext): string {
  const country = IBAN_LENGTHS[shape.country] ? shape.country : "GB";
  let value = ctx.attempt === 0 ? EXAMPLE_IBANS[country] : undefined;
  if (!value) {
    const bban = ctx.rng.digits(IBAN_LENGTHS[country]! - 4);
    value = `${country}${ibanChecksum(country, bban)}${bban}`;
  }
  return shape.grouped ? value.match(/.{1,4}/g)!.join(" ") : value;
}

function geo(shape: Shape<"geo">, ctx: GenContext): string {
  const { rng } = ctx;
  const dec = Math.max(shape.decimals, 1);
  const num = (lo: number, hi: number) =>
    (lo + (rng.int(1_000_000) / 1_000_000) * (hi - lo)).toFixed(dec);
  if (shape.form === "dms") {
    const part = (max: number, pos: string, neg: string) =>
      `${rng.int(max)}°${rng.int(60)}′${rng.int(60)}″${rng.int(2) ? pos : neg}`;
    return `${part(70, "N", "S")} ${part(180, "E", "W")}`;
  }
  if (shape.form === "field") return num(-60, 70);
  return `${num(-60, 70)}, ${num(-180, 180)}`;
}

function address(shape: Shape<"address">, ctx: GenContext): string {
  const { rng } = ctx;
  const [city, state, zip3] = rng.pick(US_CITIES);
  const zip = `${zip3}${rng.digits(2)}`;
  switch (shape.style) {
    case "po_box":
      return `PO Box ${rng.range(100, 9999)}`;
    case "city_state_zip":
      return `${city}, ${state} ${zip}`;
    case "eu_street_de": {
      const [plz, ort] = rng.pick(DE_CITIES);
      const street = `${rng.pick(DE_STREETS)} ${rng.range(1, 120)}`;
      return shape.city || shape.zip ? `${street}, ${plz} ${ort}` : street;
    }
    case "eu_street_fr": {
      const [cp, ville] = rng.pick(FR_CITIES);
      const street = `${rng.range(1, 120)} rue ${rng.pick(FR_STREETS)}`;
      return shape.city || shape.zip ? `${street}, ${cp} ${ville}` : street;
    }
    default: {
      let s = `${rng.range(10, 9899)} ${rng.pick(STREET_NAMES)} ${rng.pick(STREET_SUFFIXES)}`;
      if (shape.unit) s += `, Apt ${rng.range(1, 40)}`;
      if (shape.city) s += `, ${city}`;
      if (shape.state) s += shape.city ? `, ${state}` : ` ${state}`;
      if (shape.zip) s += ` ${zip}`;
      return s;
    }
  }
}

function name(shape: Shape<"name">, ctx: GenContext): string {
  const { rng } = ctx;
  let s: string;
  if (shape.entity === "person") {
    const p = personOf(shape, ctx);
    if (shape.tokens === 1) s = p.first;
    else if (shape.tokens === 2) s = `${p.first} ${p.last}`;
    else s = `${p.first} ${rng.pick(FIRST_NAMES)} ${p.last}`;
  } else if (shape.entity === "org") {
    const adj = rng.pick(ORG_ADJECTIVES);
    const noun = rng.pick(ORG_NOUNS);
    if (shape.tokens === 1) s = `${adj}${noun.toLowerCase()}`;
    else if (shape.tokens === 2) s = `${adj} ${noun}`;
    else s = `${adj} ${noun} ${rng.pick(ORG_SUFFIXES)}`;
  } else {
    if (shape.tokens === 1) s = rng.pick(WORLD_CITIES);
    else if (shape.tokens === 2) s = `${rng.pick(PLACE_FIRST)} ${rng.pick(PLACE_SECOND)}`;
    else s = `North ${rng.pick(PLACE_FIRST)} ${rng.pick(PLACE_SECOND)}`;
  }
  return applyCase(s, shape.case);
}

function username(shape: Shape<"username">, ctx: GenContext): string {
  const p = personOf(shape, ctx);
  const f = p.first.toLowerCase();
  const l = p.last.toLowerCase();
  let s: string;
  switch (shape.style) {
    case "first.last":
      s = `${f}.${l}`;
      break;
    case "first_last":
      s = `${f}_${l}`;
      break;
    case "firstlast":
      s = `${f}${l}`;
      break;
    case "word_digits":
      s = `${f}${ctx.rng.digits(2)}`;
      break;
    default:
      s = `${f[0]}${l}`;
  }
  return applyCase(s + retrySuffix(ctx), shape.case);
}

function slug(shape: Shape<"slug">, ctx: GenContext): string {
  const { rng } = ctx;
  let parts: string[];
  if (shape.role === "owner" && shape.persona) {
    const p = ctx.persona;
    parts =
      shape.tokens === 1
        ? [`${p.first[0]}${p.last}`.toLowerCase()]
        : [p.first.toLowerCase(), p.last.toLowerCase()];
  } else if (shape.role === "owner") {
    const adj = rng.pick(ORG_ADJECTIVES).toLowerCase();
    const noun = rng.pick(ORG_NOUNS).toLowerCase();
    parts =
      shape.tokens === 1
        ? [`${adj}${noun}`]
        : shape.tokens === 2
          ? [adj, noun]
          : [adj, noun, "labs"];
  } else {
    const adj = rng.pick(ORG_ADJECTIVES).toLowerCase();
    if (shape.tokens === 1) parts = [`${adj}${rng.pick(REPO_WORDS)}`];
    else {
      parts = [adj];
      while (parts.length < shape.tokens) parts.push(rng.pick(REPO_WORDS));
    }
  }
  const sep = shape.sep === " " || shape.sep === "/" ? "-" : shape.sep;
  let s =
    sep === "" && parts.length > 1
      ? parts.map((w, i) => (i === 0 ? w : cap(w))).join("")
      : parts.join(sep);
  if (shape.persona) s += retrySuffix(ctx);
  return shape.case === "mixed" ? s : applyCase(s, shape.case);
}

function host(shape: Shape<"host">, ctx: GenContext): string {
  const { rng } = ctx;
  const subs = (n: number) => Array.from({ length: Math.max(0, n) }, () => rng.pick(HOST_LABELS));
  if (shape.suffix !== "public") {
    const base = `${rng.pick(REPO_WORDS)}-${rng.digits(2)}`;
    return [base, ...subs(shape.labels - 2), shape.suffix].join(".");
  }
  if (shape.labels <= 1) {
    const adj = rng.pick(ORG_ADJECTIVES).toLowerCase();
    return `${adj}-${rng.pick(REPO_WORDS)}-${rng.digits(2)}`;
  }
  return [...subs(shape.labels - 2), orgWord(rng), "example.com"].join(".");
}

function randomToken(rng: Rng, charset: TokenCharset, n: number): string {
  const alphabet = ALPHABETS[charset];
  if (n <= 0) return "";
  const mixed =
    charset === "b62" || charset === "b64url" || charset === "b64" || charset === "ascii";
  for (let i = 0; i < 8; i++) {
    const s = rng.chars(alphabet, n);
    if (!mixed || n < 8 || (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s))) return s;
  }
  return rng.chars(alphabet, n);
}

function token(shape: Shape<"token">, ctx: GenContext): string {
  const prefix = shape.prefix && shape.prefix.length < shape.length ? shape.prefix : "";
  return prefix + randomToken(ctx.rng, shape.charset, shape.length - prefix.length);
}

function b64url(bytes: Uint8Array): string {
  const A = ALPHABETS.b64url;
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chunk = [A[(n >> 18) & 63], A[(n >> 12) & 63], A[(n >> 6) & 63], A[n & 63]];
    out += chunk.slice(0, Math.ceil((Math.min(3, bytes.length - i) * 8) / 6)).join("");
  }
  return out;
}

function jwt(ctx: GenContext): string {
  const { rng } = ctx;
  const iat = 1_700_000_000 + rng.int(60_000_000);
  const claims = { sub: `user_${rng.digits(8)}`, iat, exp: iat + 3600 };
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(enc.encode(JSON.stringify(claims)));
  return `${header}.${payload}.${randomToken(rng, "b64url", 43)}`;
}

/** PEM block; lines are joined by a literal backslash-n when the original sat in an escaped string. */
function pem(shape: Shape<"pem">, ctx: GenContext): string {
  const lines = Math.min(shape.lines, 60);
  const body: string[] = [];
  for (let i = 0; i < lines; i++)
    body.push(
      randomToken(ctx.rng, "b64", i === lines - 1 && lines > 1 ? ctx.rng.range(16, 64) : 64),
    );
  const nl = shape.escaped ? "\\n" : "\n";
  return [`-----BEGIN ${shape.type}-----`, ...body, `-----END ${shape.type}-----`].join(nl);
}

const SSH_HEADERS: Record<string, [string, number]> = {
  "ssh-ed25519": ["AAAAC3NzaC1lZDI1NTE5AAAAI", 43],
  "ssh-rsa": ["AAAAB3NzaC1yc2EAAAADAQABAAABAQ", 342],
  "ecdsa-sha2-nistp256": ["AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBB", 87],
};

function sshPub(shape: Shape<"ssh_pub">, ctx: GenContext): string {
  const { rng } = ctx;
  const [head, n] = SSH_HEADERS[shape.algo] ?? ["AAAA", 68];
  const key = `${shape.algo} ${head}${randomToken(rng, "b64", n)}`;
  if (!shape.comment) return key;
  const p = randomPersona(rng);
  return `${key} ${p.first.toLowerCase()}@${rng.pick(REPO_WORDS)}-${rng.digits(2)}`;
}

function pattern(shape: Shape<"pattern">, ctx: GenContext): string {
  const { rng } = ctx;
  const m = shape.mask;
  const y = String(rng.range(2015, 2025));
  const mo = String(rng.range(1, 12)).padStart(2, "0");
  const d = String(rng.range(1, 28)).padStart(2, "0");
  if (/^dddd([-/.])dd\1dd$/.test(m)) return `${y}${m[4]}${mo}${m[4]}${d}`;
  if (/^dd([-/.])dd\1dddd$/.test(m)) return `${mo}${m[2]}${d}${m[2]}${y}`;
  return m.replace(/[dAa]/g, (c) =>
    c === "d"
      ? rng.digits(1)
      : c === "A"
        ? rng.chars(ALPHABETS.upper, 1)
        : rng.chars(ALPHABETS.lower, 1),
  );
}

function url(shape: Shape<"url">, ctx: GenContext): string {
  const { rng } = ctx;
  return `${shape.https ? "https" : "http"}://${orgWord(rng)}.example.com/${rng.pick(REPO_WORDS)}/${rng.digits(4)}`;
}

function inventedWord(rng: Rng, target: number): string {
  let w = "";
  while (w.length < Math.max(3, target)) w += rng.pick(SYLLABLES);
  return w;
}

function term(shape: Shape<"term">, ctx: GenContext): string {
  const { rng } = ctx;
  if (shape.chars === "digits") return rng.range(1, 9) + rng.digits(shape.length - 1);
  const sepLen = shape.sep ? shape.tokens - 1 : 0;
  const per = Math.min(12, Math.max(3, Math.round((shape.length - sepLen) / shape.tokens)));
  const parts: string[] = [];
  for (let i = 0; i < shape.tokens; i++) parts.push(inventedWord(rng, per));
  if (shape.chars === "alnum") parts[parts.length - 1] += rng.digits(2);
  const sep = shape.sep === "/" ? "-" : shape.sep;
  const s =
    sep === "" && parts.length > 1
      ? parts.map((w, i) => (i === 0 ? w : cap(w))).join("")
      : parts.join(sep);
  return shape.case === "mixed" ? applyCase(s, "title") : applyCase(s, shape.case);
}

export function generate(shape: ReplacementShape, ctx: GenContext): string {
  switch (shape.kind) {
    case "email":
      return email(shape, ctx);
    case "phone":
      return phone(shape, ctx);
    case "ip":
      return ip(shape, ctx);
    case "mac":
      return mac(shape, ctx);
    case "card":
      return card(shape, ctx);
    case "ssn":
      return ssn(shape, ctx);
    case "iban":
      return iban(shape, ctx);
    case "geo":
      return geo(shape, ctx);
    case "address":
      return address(shape, ctx);
    case "name":
      return name(shape, ctx);
    case "username":
      return username(shape, ctx);
    case "slug":
      return slug(shape, ctx);
    case "host":
      return host(shape, ctx);
    case "token":
      return token(shape, ctx);
    case "jwt":
      return jwt(ctx);
    case "pem":
      return pem(shape, ctx);
    case "ssh_pub":
      return sshPub(shape, ctx);
    case "pattern":
      return pattern(shape, ctx);
    case "url":
      return url(shape, ctx);
    case "term":
      return term(shape, ctx);
  }
}

/** Kinds whose output reads as words that could coincide with words already in the trace. */
export const WORDY_KINDS = new Set<ReplacementShape["kind"]>([
  "email",
  "name",
  "username",
  "slug",
  "host",
  "term",
]);

// ---------------------------------------------------------------------------
// Label fallbacks (placeholders recorded before shapes existed, or without one)
// ---------------------------------------------------------------------------

const tokenShape = (
  length: number,
  charset: TokenCharset,
  prefix?: Shape<"token">["prefix"],
): ReplacementShape => ({ kind: "token", length, charset, ...(prefix ? { prefix } : {}) });

const SECRET_FALLBACKS: [RegExp, ReplacementShape][] = [
  [/PRIVATE_KEY/, { kind: "pem", type: "PRIVATE KEY", lines: 12 }],
  [/JWT/, { kind: "jwt" }],
  [/AWS_SECRET/, tokenShape(40, "b64")],
  [/AWS/, tokenShape(20, "b32", "AKIA")],
  [/GITHUB_FINE|GITHUB_PAT_FINE/, tokenShape(93, "b62", "github_pat_")],
  [/GITHUB|GH_/, tokenShape(40, "b62", "ghp_")],
  [/GITLAB/, tokenShape(26, "b64url", "glpat-")],
  [/ANTHROPIC/, tokenShape(108, "b64url", "sk-ant-api03-")],
  [/OPENAI/, tokenShape(56, "b64url", "sk-proj-")],
  [/OPENROUTER/, tokenShape(73, "hex", "sk-or-v1-")],
  [/SLACK/, tokenShape(55, "b62", "xoxb-")],
  [/STRIPE/, tokenShape(32, "b62", "sk_test_")],
  [/GOOGLE|GCP|FIREBASE|GEMINI/, tokenShape(39, "b64url", "AIza")],
  [/NPM/, tokenShape(40, "b62", "npm_")],
  [/PYPI/, tokenShape(70, "b64url", "pypi-")],
  [/HUGGINGFACE|HF_/, tokenShape(37, "b62", "hf_")],
  [/SENDGRID/, tokenShape(69, "b64url", "SG.")],
  [/GROQ/, tokenShape(56, "b62", "gsk_")],
  [/AUTH_HEADER|BEARER/, tokenShape(47, "b64url", "Bearer ")],
  [/PASSWORD|PASSWD|PWD/, tokenShape(16, "b62")],
  [/PUBLISHABLE/, tokenShape(32, "b62", "pk_test_")],
];

/** Default shape for a placeholder label when no recorded shape exists. */
export function defaultShape(label: string): ReplacementShape {
  switch (label) {
    case "EMAIL":
      return { kind: "email", local: "first.last", domain: "public" };
    case "PHONE":
      return { kind: "phone", cc: "1", mask: "(ddd) ddd-dddd" };
    case "IP":
      return { kind: "ip", version: 4 };
    case "MAC":
      return { kind: "mac", sep: ":", upper: false };
    case "CREDIT_CARD":
      return { kind: "card", brand: "visa", groups: [4, 4, 4, 4], sep: " " };
    case "SSN":
      return { kind: "ssn", sep: "-" };
    case "IBAN":
      return { kind: "iban", country: "GB", grouped: false };
    case "GEO":
      return { kind: "geo", form: "pair", decimals: 4 };
    case "ADDRESS":
      return {
        kind: "address",
        style: "street",
        unit: false,
        city: false,
        state: false,
        zip: false,
      };
    case "PERSON":
      return { kind: "name", entity: "person", tokens: 2, case: "title" };
    case "ORG":
      return { kind: "name", entity: "org", tokens: 2, case: "title" };
    case "LOCATION":
      return { kind: "name", entity: "location", tokens: 1, case: "title" };
    case "USERNAME":
      return { kind: "username", style: "word", case: "lower" };
    case "GIT_OWNER":
      return { kind: "slug", role: "owner", tokens: 2, sep: "-", case: "lower" };
    case "GIT_REPO":
    case "MCP_SERVER":
    case "PATH":
      return { kind: "slug", role: "repo", tokens: 2, sep: "-", case: "lower" };
    case "HOST":
      return { kind: "host", labels: 2, suffix: "internal" };
    case "DOMAIN":
      return { kind: "host", labels: 2, suffix: "public" };
    case "SSH_PUBLIC_KEY":
      return { kind: "ssh_pub", algo: "ssh-ed25519", comment: true };
    case "URL":
      return { kind: "url", https: true };
    case "ACCOUNT_NUMBER":
      return { kind: "pattern", mask: "dddddddddd" };
    case "DATE":
      return { kind: "pattern", mask: "dddd-dd-dd" };
    case "HIGH_ENTROPY":
      return tokenShape(32, "b62");
  }
  if (label.startsWith("SECRET")) {
    for (const [re, shape] of SECRET_FALLBACKS) if (re.test(label)) return shape;
    return tokenShape(32, "b62");
  }
  return { kind: "term", tokens: 1, case: "title", sep: "", chars: "alpha", length: 8 };
}
