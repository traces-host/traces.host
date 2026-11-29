/**
 * Converts Go RE2 regular-expression syntax into JavaScript RegExp source that
 * runs on every supported runtime (Node >= 22 has no inline-modifier support).
 *
 * Handled:
 * - inline flags `(?i)`, `(?s)`, `(?m)`, `(?-i)` (including mid-pattern, scoped to the
 *   enclosing group) and scoped groups `(?i:...)` / `(?-i:...)`. Case-insensitive
 *   regions are expanded into explicit case classes (`a` -> `[aA]`) unless the whole
 *   pattern is uniformly case-insensitive, in which case the `i` flag is used.
 * - named groups `(?P<x>...)` / `(?<x>...)` become plain capture groups (numbering is
 *   preserved, duplicate names stay legal).
 * - `.` (RE2 excludes only `\n`), `^`/`$` under `(?m)`, `\A`, `\z`, `\Q...\E`,
 *   POSIX classes (`[[:alnum:]]`), `\x{HHHH}`, octal escapes.
 * Unsupported constructs (`\p{..}`, `\C`, code points above U+FFFF) throw.
 */

export interface ConvertedRegex {
  source: string;
  flags: string;
}

export class Re2ConvertError extends Error {}

interface Flags {
  i: boolean;
  s: boolean;
  m: boolean;
  U: boolean;
}

interface Stats {
  foldLetters: number;
  plainLetters: number;
}

const POSIX: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: "\\t ",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
};

const JS_SPECIAL = new Set([..."\\^$.|?*+()[]{}/"]);

function isLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function escapeLiteral(ch: string): string {
  if (JS_SPECIAL.has(ch)) return `\\${ch}`;
  const c = ch.charCodeAt(0);
  if (c === 10) return "\\n";
  if (c === 13) return "\\r";
  if (c === 9) return "\\t";
  if (c < 32 || c === 127) return `\\x${c.toString(16).padStart(2, "0")}`;
  return ch;
}

function escapeClassChar(c: number): string {
  const ch = String.fromCharCode(c);
  if (ch === "\\" || ch === "]" || ch === "[" || ch === "^" || ch === "-") return `\\${ch}`;
  if (c === 10) return "\\n";
  if (c === 13) return "\\r";
  if (c === 9) return "\\t";
  if (c < 32 || c === 127) return `\\x${c.toString(16).padStart(2, "0")}`;
  if (c > 126) return `\\u${c.toString(16).padStart(4, "0")}`;
  return ch;
}

type ClassItem = { kind: "range"; lo: number; hi: number } | { kind: "raw"; src: string };

class Converter {
  private pos = 0;
  constructor(
    private readonly src: string,
    private readonly expand: boolean,
    readonly stats: Stats,
  ) {}

  convert(): string {
    const out = this.parseAlternation({ i: false, s: false, m: false, U: false }, false);
    if (this.pos < this.src.length) throw new Re2ConvertError(`unexpected ')' at ${this.pos}`);
    return out;
  }

  private peek(n = 0): string {
    return this.src[this.pos + n] ?? "";
  }

  /** Parses until ')' (not consumed) or end. `flags` is mutated by bare `(?i)` within this group. */
  private parseAlternation(flags: Flags, inGroup: boolean): string {
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.peek();
      if (ch === ")") {
        if (!inGroup) throw new Re2ConvertError(`unbalanced ')' at ${this.pos}`);
        return out;
      }
      if (ch === "|") {
        this.pos++;
        out += "|";
        continue;
      }
      const atom = this.parseAtom(flags);
      if (atom === null) continue; // flag-only group
      out += atom + this.parseQuantifier(flags);
    }
    if (inGroup) throw new Re2ConvertError("missing ')'");
    return out;
  }

  private parseQuantifier(flags: Flags): string {
    const ch = this.peek();
    let q = "";
    if (ch === "*" || ch === "+" || ch === "?") {
      this.pos++;
      q = ch;
    } else if (ch === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.pos));
      if (!m) return "";
      this.pos += m[0].length;
      q = m[0];
    } else {
      return "";
    }
    let lazy = false;
    if (this.peek() === "?") {
      this.pos++;
      lazy = true;
    }
    if (flags.U) lazy = !lazy;
    if (this.peek() === "+") throw new Re2ConvertError("possessive quantifier");
    return lazy ? `${q}?` : q;
  }

  private literal(c: number, flags: Flags): string {
    if (isLetter(c)) {
      if (flags.i) {
        this.stats.foldLetters++;
        if (this.expand) {
          const lower = String.fromCharCode(c | 0x20);
          const upper = String.fromCharCode(c & ~0x20);
          return `[${lower}${upper}]`;
        }
      } else {
        this.stats.plainLetters++;
      }
    }
    return escapeLiteral(String.fromCharCode(c));
  }

  private parseFlags(spec: string, flags: Flags): void {
    let on = true;
    for (const f of spec) {
      if (f === "-") {
        on = false;
        continue;
      }
      if (f === "i" || f === "s" || f === "m" || f === "U") flags[f] = on;
      else throw new Re2ConvertError(`unknown flag '${f}'`);
    }
  }

  private parseAtom(flags: Flags): string | null {
    const ch = this.peek();
    switch (ch) {
      case "(":
        return this.parseGroup(flags);
      case "[":
        return this.parseClass(flags);
      case "\\":
        return this.parseEscape(flags);
      case ".":
        this.pos++;
        return flags.s ? "[\\s\\S]" : "[^\\n]";
      case "^":
        this.pos++;
        return flags.m ? "(?<=^|\\n)" : "^";
      case "$":
        this.pos++;
        return flags.m ? "(?=\\n|$)" : "$";
      case "{": {
        this.pos++;
        return "\\{";
      }
      case "}":
        this.pos++;
        return "\\}";
      case "*":
      case "+":
      case "?":
        throw new Re2ConvertError(`missing argument to repetition operator at ${this.pos}`);
      default: {
        // Consume one UTF-16 code unit (astral chars pass through as two literals).
        this.pos++;
        return this.literal(ch.charCodeAt(0), flags);
      }
    }
  }

  private parseGroup(flags: Flags): string | null {
    this.pos++; // (
    if (this.peek() !== "?") {
      const inner = this.parseAlternation({ ...flags }, true);
      this.pos++; // )
      return `(${inner})`;
    }
    this.pos++; // ?
    const rest = this.src.slice(this.pos);
    let m = /^P?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(rest);
    if (m) {
      this.pos += m[0].length;
      const inner = this.parseAlternation({ ...flags }, true);
      this.pos++;
      return `(${inner})`;
    }
    if (rest.startsWith(":")) {
      this.pos++;
      const inner = this.parseAlternation({ ...flags }, true);
      this.pos++;
      return `(?:${inner})`;
    }
    m = /^([imsU]*(?:-[imsU]*)?)([:)])/.exec(rest);
    if (m?.[1]) {
      this.pos += m[0].length;
      if (m[2] === ")") {
        // Bare flag group: applies to the rest of the enclosing group.
        this.parseFlags(m[1], flags);
        return null;
      }
      const scoped = { ...flags };
      this.parseFlags(m[1], scoped);
      const inner = this.parseAlternation(scoped, true);
      this.pos++;
      return `(?:${inner})`;
    }
    throw new Re2ConvertError(`unsupported group syntax at ${this.pos}`);
  }

  /** Reads an escape inside or outside a class; returns a code point or a raw class source. */
  private readEscape(inClass: boolean): { cp: number } | { raw: string } | { anchor: string } {
    this.pos++; // backslash
    const c = this.peek();
    if (c === "") throw new Re2ConvertError("trailing backslash");
    this.pos++;
    switch (c) {
      case "d":
      case "D":
      case "w":
      case "W":
      case "s":
      case "S":
        return { raw: `\\${c}` };
      case "b":
      case "B":
        if (inClass) throw new Re2ConvertError("\\b in class");
        return { anchor: `\\${c}` };
      case "A":
        return { anchor: "^" };
      case "z":
        return { anchor: "$" };
      case "n":
        return { cp: 10 };
      case "r":
        return { cp: 13 };
      case "t":
        return { cp: 9 };
      case "f":
        return { cp: 12 };
      case "v":
        return { cp: 11 };
      case "a":
        return { cp: 7 };
      case "x": {
        if (this.peek() === "{") {
          const m = /^\{([0-9A-Fa-f]{1,6})\}/.exec(this.src.slice(this.pos));
          if (!m) throw new Re2ConvertError("bad \\x{}");
          this.pos += m[0].length;
          const cp = Number.parseInt(m[1]!, 16);
          if (cp > 0xffff) throw new Re2ConvertError("astral code point");
          return { cp };
        }
        const m = /^[0-9A-Fa-f]{2}/.exec(this.src.slice(this.pos));
        if (!m) throw new Re2ConvertError("bad \\x");
        this.pos += 2;
        return { cp: Number.parseInt(m[0], 16) };
      }
      case "p":
      case "P":
      case "C":
        throw new Re2ConvertError(`unsupported escape \\${c}`);
      default: {
        if (c >= "0" && c <= "7") {
          const m = /^[0-7]{0,2}/.exec(this.src.slice(this.pos))!;
          this.pos += m[0].length;
          return { cp: Number.parseInt(c + m[0], 8) };
        }
        if (/[A-Za-z0-9]/.test(c)) throw new Re2ConvertError(`unknown escape \\${c}`);
        return { cp: c.charCodeAt(0) };
      }
    }
  }

  private parseEscape(flags: Flags): string {
    if (this.peek(1) === "Q") {
      this.pos += 2;
      const end = this.src.indexOf("\\E", this.pos);
      const lit = end < 0 ? this.src.slice(this.pos) : this.src.slice(this.pos, end);
      this.pos = end < 0 ? this.src.length : end + 2;
      let out = "";
      for (const ch of lit) out += this.literal(ch.charCodeAt(0), flags);
      return lit.length === 1 ? out : `(?:${out})`;
    }
    const e = this.readEscape(false);
    if ("anchor" in e) return e.anchor;
    if ("raw" in e) return e.raw;
    return this.literal(e.cp, flags);
  }

  private parseClass(flags: Flags): string {
    this.pos++; // [
    let negated = false;
    if (this.peek() === "^") {
      negated = true;
      this.pos++;
    }
    const items: ClassItem[] = [];
    let first = true;
    const readMember = (): { cp: number } | { raw: string } => {
      const ch = this.peek();
      if (ch === "\\") {
        const e = this.readEscape(true);
        if ("anchor" in e) throw new Re2ConvertError("anchor in class");
        return e;
      }
      if (ch === "[" && this.peek(1) === ":") {
        const m = /^\[:(\^?)([a-z]+):\]/.exec(this.src.slice(this.pos));
        if (m) {
          const set = POSIX[m[2]!];
          if (!set) throw new Re2ConvertError(`unknown POSIX class ${m[2]}`);
          if (m[1]) throw new Re2ConvertError("negated POSIX class");
          this.pos += m[0].length;
          return { raw: set };
        }
      }
      this.pos++;
      return { cp: ch.charCodeAt(0) };
    };
    while (true) {
      if (this.pos >= this.src.length) throw new Re2ConvertError("missing ']'");
      const ch = this.peek();
      if (ch === "]" && !first) {
        this.pos++;
        break;
      }
      first = false;
      const a = readMember();
      if ("raw" in a) {
        items.push({ kind: "raw", src: a.raw });
        continue;
      }
      if (this.peek() === "-" && this.peek(1) !== "]" && this.peek(1) !== "") {
        this.pos++;
        const b = readMember();
        if ("raw" in b) throw new Re2ConvertError("bad class range");
        if (b.cp < a.cp) throw new Re2ConvertError("invalid class range");
        items.push({ kind: "range", lo: a.cp, hi: b.cp });
      } else {
        items.push({ kind: "range", lo: a.cp, hi: a.cp });
      }
    }
    // Case folding: add the other case for every letter sub-range.
    const extra: ClassItem[] = [];
    for (const it of items) {
      if (it.kind !== "range") continue;
      const lowerLo = Math.max(it.lo, 97);
      const lowerHi = Math.min(it.hi, 122);
      const upperLo = Math.max(it.lo, 65);
      const upperHi = Math.min(it.hi, 90);
      const hasLetters = lowerLo <= lowerHi || upperLo <= upperHi;
      if (!hasLetters) continue;
      if (flags.i) {
        this.stats.foldLetters++;
        if (this.expand) {
          if (lowerLo <= lowerHi) extra.push({ kind: "range", lo: lowerLo - 32, hi: lowerHi - 32 });
          if (upperLo <= upperHi) extra.push({ kind: "range", lo: upperLo + 32, hi: upperHi + 32 });
        }
      } else {
        this.stats.plainLetters++;
      }
    }
    let body = "";
    for (const it of [...items, ...extra]) {
      if (it.kind === "raw") body += it.src;
      else if (it.lo === it.hi) body += escapeClassChar(it.lo);
      else body += `${escapeClassChar(it.lo)}-${escapeClassChar(it.hi)}`;
    }
    return `[${negated ? "^" : ""}${body}]`;
  }
}

const cache = new Map<string, ConvertedRegex>();

/** Converts an RE2 pattern. Throws Re2ConvertError when it cannot be represented faithfully. */
export function convertRe2(pattern: string): ConvertedRegex {
  const hit = cache.get(pattern);
  if (hit) return hit;
  const stats: Stats = { foldLetters: 0, plainLetters: 0 };
  const plain = new Converter(pattern, false, stats).convert();
  let result: ConvertedRegex;
  if (stats.foldLetters > 0 && stats.plainLetters === 0) result = { source: plain, flags: "i" };
  else if (stats.foldLetters === 0) result = { source: plain, flags: "" };
  else
    result = {
      source: new Converter(pattern, true, { foldLetters: 0, plainLetters: 0 }).convert(),
      flags: "",
    };
  // Validate with the JS engine.
  try {
    new RegExp(result.source, result.flags);
  } catch (e) {
    throw new Re2ConvertError(`JS rejected converted pattern: ${(e as Error).message}`);
  }
  cache.set(pattern, result);
  return result;
}

/** Converts and compiles an RE2 pattern with extra JS flags (e.g. "g", "d"). */
export function compileRe2(pattern: string, extraFlags = ""): RegExp {
  const { source, flags } = convertRe2(pattern);
  return new RegExp(source, [...new Set(flags + extraFlags)].join(""));
}
