/**
 * A small interpreter for the subset of CEL used by betterleaks `filter` expressions.
 *
 * Supported: `let x = e;` bindings, `? :`, `|| && !`, comparisons, `+ - * / %`,
 * `in` / `matches` / `contains` infix operators, indexing and slicing (`s[a:b]`),
 * list literals, `{ ... }` blocks (lambda bodies for `map`, with `#` as the element),
 * strings ("..", '..', raw backtick, triple-quoted), `//` comments, and the betterleaks
 * helper functions listed in FUNCTIONS. Regex arguments are RE2 and are converted with
 * convertRe2. A filter returning true discards the finding.
 */
import { entropy, tokenRatio } from "../util/entropy.js";
import { compileRe2 } from "./re2.js";

type Value = string | number | boolean | null | Value[] | { [k: string]: Value };

type Node =
  | { t: "lit"; v: Value }
  | { t: "id"; name: string }
  | { t: "elem" }
  | { t: "list"; items: Node[] }
  | { t: "un"; op: string; e: Node }
  | { t: "bin"; op: string; a: Node; b: Node }
  | { t: "tern"; c: Node; a: Node; b: Node }
  | { t: "call"; fn: string; args: Node[] }
  | { t: "index"; e: Node; i: Node }
  | { t: "slice"; e: Node; a: Node | null; b: Node | null }
  | { t: "prog"; lets: { name: string; e: Node }[]; body: Node };

export class CelError extends Error {}

interface Token {
  k: "num" | "str" | "id" | "op";
  v: string;
  pos: number;
}

const OPS = [
  "||",
  "&&",
  "==",
  "!=",
  "<=",
  ">=",
  "<",
  ">",
  "!",
  "+",
  "-",
  "*",
  "/",
  "%",
  "?",
  ":",
  ";",
  ",",
  ".",
  "[",
  "]",
  "(",
  ")",
  "{",
  "}",
  "=",
  "#",
];

/** Decodes CEL string escapes (exported for the port script). */
export function celUnescape(body: string): string {
  return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-7]{3}|.)/gs, (_, e: string) => {
    switch (e[0]) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u":
      case "x":
        return String.fromCharCode(Number.parseInt(e.slice(1), 16));
      default:
        if (/^[0-7]{3}$/.test(e)) return String.fromCharCode(Number.parseInt(e, 8));
        return e;
    }
  });
}

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    const start = i;
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end < 0) throw new CelError("unterminated raw string");
      out.push({ k: "str", v: src.slice(i + 1, end), pos: start });
      i = end + 1;
      continue;
    }
    const raw = (c === "r" || c === "R") && (src[i + 1] === '"' || src[i + 1] === "'");
    const q = raw ? src[i + 1]! : c;
    if (q === '"' || q === "'") {
      let j = raw ? i + 1 : i;
      const triple = src.startsWith(q.repeat(3), j);
      const delim = triple ? q.repeat(3) : q;
      j += delim.length;
      let body = "";
      while (true) {
        if (j >= src.length) throw new CelError("unterminated string");
        if (!raw && src[j] === "\\") {
          body += src[j]! + (src[j + 1] ?? "");
          j += 2;
          continue;
        }
        if (src.startsWith(delim, j)) break;
        body += src[j];
        j++;
      }
      out.push({ k: "str", v: raw ? body : celUnescape(body), pos: start });
      i = j + delim.length;
      continue;
    }
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ k: "num", v: num[0], pos: start });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ k: "id", v: id[0], pos: start });
      i += id[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new CelError(`unexpected character '${c}' at ${i}`);
    out.push({ k: "op", v: op, pos: start });
    i += op.length;
  }
  return out;
}

class Parser {
  private i = 0;
  constructor(private readonly toks: Token[]) {}

  private peek(): Token | undefined {
    return this.toks[this.i];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return !!t && t.k === "op" && t.v === v;
  }
  private isId(v: string): boolean {
    const t = this.peek();
    return !!t && t.k === "id" && t.v === v;
  }
  private expectOp(v: string): void {
    if (!this.isOp(v))
      throw new CelError(`expected '${v}' at token ${this.i} (${this.peek()?.v ?? "EOF"})`);
    this.i++;
  }

  parseAll(): Node {
    const p = this.program();
    if (this.i < this.toks.length) throw new CelError(`trailing tokens at ${this.peek()!.pos}`);
    return p;
  }

  private program(): Node {
    const lets: { name: string; e: Node }[] = [];
    while (this.isId("let")) {
      this.i++;
      const name = this.peek();
      if (name?.k !== "id") throw new CelError("expected identifier after let");
      this.i++;
      this.expectOp("=");
      const e = this.expr();
      this.expectOp(";");
      lets.push({ name: name.v, e });
    }
    const body = this.expr();
    return lets.length ? { t: "prog", lets, body } : body;
  }

  private expr(): Node {
    const c = this.or();
    if (this.isOp("?")) {
      this.i++;
      const a = this.expr();
      this.expectOp(":");
      const b = this.expr();
      return { t: "tern", c, a, b };
    }
    return c;
  }
  private or(): Node {
    let a = this.and();
    while (this.isOp("||")) {
      this.i++;
      a = { t: "bin", op: "||", a, b: this.and() };
    }
    return a;
  }
  private and(): Node {
    let a = this.rel();
    while (this.isOp("&&")) {
      this.i++;
      a = { t: "bin", op: "&&", a, b: this.rel() };
    }
    return a;
  }
  private rel(): Node {
    const a = this.add();
    const t = this.peek();
    if (
      t &&
      ((t.k === "op" && ["==", "!=", "<", "<=", ">", ">="].includes(t.v)) ||
        (t.k === "id" && ["in", "matches", "contains"].includes(t.v)))
    ) {
      this.i++;
      return { t: "bin", op: t.v, a, b: this.add() };
    }
    return a;
  }
  private add(): Node {
    let a = this.mul();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.peek()!.v;
      this.i++;
      a = { t: "bin", op, a, b: this.mul() };
    }
    return a;
  }
  private mul(): Node {
    let a = this.unary();
    while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
      const op = this.peek()!.v;
      this.i++;
      a = { t: "bin", op, a, b: this.unary() };
    }
    return a;
  }
  private unary(): Node {
    if (this.isOp("!") || this.isOp("-")) {
      const op = this.peek()!.v;
      this.i++;
      return { t: "un", op, e: this.unary() };
    }
    return this.postfix();
  }
  private postfix(): Node {
    let e = this.primary();
    while (true) {
      if (this.isOp("[")) {
        this.i++;
        let a: Node | null = null;
        if (!this.isOp(":")) a = this.expr();
        if (this.isOp(":")) {
          this.i++;
          const b = this.isOp("]") ? null : this.expr();
          this.expectOp("]");
          e = { t: "slice", e, a, b };
        } else {
          this.expectOp("]");
          if (!a) throw new CelError("empty index");
          e = { t: "index", e, i: a };
        }
        continue;
      }
      if (this.isOp(".")) {
        this.i++;
        const name = this.peek();
        if (name?.k !== "id") throw new CelError("expected member name");
        this.i++;
        if (this.isOp("(")) {
          // Receiver-style call: x.f(a) == f(x, a)
          const args = this.args();
          e = { t: "call", fn: name.v, args: [e, ...args] };
        } else {
          e = { t: "index", e, i: { t: "lit", v: name.v } };
        }
        continue;
      }
      return e;
    }
  }
  private args(): Node[] {
    this.expectOp("(");
    const out: Node[] = [];
    while (!this.isOp(")")) {
      out.push(this.expr());
      if (this.isOp(",")) this.i++;
      else break;
    }
    this.expectOp(")");
    return out;
  }
  private primary(): Node {
    const t = this.peek();
    if (!t) throw new CelError("unexpected end of expression");
    if (t.k === "num") {
      this.i++;
      return { t: "lit", v: Number(t.v) };
    }
    if (t.k === "str") {
      this.i++;
      return { t: "lit", v: t.v };
    }
    if (t.k === "id") {
      this.i++;
      if (t.v === "true") return { t: "lit", v: true };
      if (t.v === "false") return { t: "lit", v: false };
      if (t.v === "null") return { t: "lit", v: null };
      if (this.isOp("(")) return { t: "call", fn: t.v, args: this.args() };
      return { t: "id", name: t.v };
    }
    if (t.v === "#") {
      this.i++;
      return { t: "elem" };
    }
    if (t.v === "(") {
      this.i++;
      const p = this.program();
      this.expectOp(")");
      return p;
    }
    if (t.v === "{") {
      this.i++;
      const p = this.program();
      this.expectOp("}");
      return p;
    }
    if (t.v === "[") {
      this.i++;
      const items: Node[] = [];
      while (!this.isOp("]")) {
        items.push(this.expr());
        if (this.isOp(",")) this.i++;
        else break;
      }
      this.expectOp("]");
      return { t: "list", items };
    }
    throw new CelError(`unexpected token '${t.v}' at ${t.pos}`);
  }
}

export function parseCel(src: string): Node {
  return new Parser(tokenize(src)).parseAll();
}

export interface CelEnv {
  finding: Record<string, string | number>;
  attributes: Record<string, string>;
  /** Receives setConfidence() calls. */
  onConfidence?: (level: string) => void;
}

const regexCache = new Map<string, RegExp>();
function re(pattern: string): RegExp {
  let r = regexCache.get(pattern);
  if (!r) {
    r = compileRe2(pattern);
    regexCache.set(pattern, r);
  }
  return r;
}

function str(v: Value): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  return String(v);
}
function num(v: Value): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  return 0;
}
function list(v: Value): Value[] {
  return Array.isArray(v) ? v : [];
}
function truthy(v: Value): boolean {
  return v === true;
}

function fromBase64(s: string): string {
  try {
    const bin = atob(s);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

type Fn = (args: Value[], env: CelEnv) => Value;
const FUNCTIONS: Record<string, Fn> = {
  entropy: ([s]) => entropy(str(s!)),
  tokenRatio: ([s]) => tokenRatio(str(s!)),
  matchesAny: ([s, l]) => typeof s === "string" && list(l!).some((p) => re(str(p)).test(s)),
  containsAny: ([s, l]) => typeof s === "string" && list(l!).some((p) => s.includes(str(p))),
  startsWithAny: ([s, l]) => typeof s === "string" && list(l!).some((p) => s.startsWith(str(p))),
  endsWithAny: ([s, l]) => typeof s === "string" && list(l!).some((p) => s.endsWith(str(p))),
  findMatch: ([s, p]) => re(str(p!)).exec(str(s!))?.[0] ?? "",
  lower: ([s]) => str(s!).toLowerCase(),
  upper: ([s]) => str(s!).toUpperCase(),
  len: ([v]) =>
    typeof v === "string" || Array.isArray(v)
      ? v.length
      : v && typeof v === "object"
        ? Object.keys(v).length
        : 0,
  size: ([v]) => (typeof v === "string" || Array.isArray(v) ? v.length : 0),
  split: ([s, sep]) => str(s!).split(str(sep!)),
  join: ([l, sep]) =>
    list(l!)
      .map(str)
      .join(str(sep ?? "")),
  replace: ([s, a, b, n]) => {
    const src = str(s!);
    const from = str(a!);
    const to = str(b!);
    if (from === "") return src;
    const limit = n === undefined ? -1 : num(n);
    if (limit < 0) return src.split(from).join(to);
    let out = src;
    let idx = 0;
    for (let k = 0; k < limit; k++) {
      const at = out.indexOf(from, idx);
      if (at < 0) break;
      out = out.slice(0, at) + to + out.slice(at + from.length);
      idx = at + to.length;
    }
    return out;
  },
  max: (args) => Math.max(...args.map(num)),
  min: (args) => Math.min(...args.map(num)),
  repeat: ([s, n]) => str(s!).repeat(Math.max(0, Math.min(10_000, num(n!)))),
  fromBase64: ([s]) => fromBase64(str(s!)),
  setConfidence: ([level], env) => {
    env.onConfidence?.(str(level!));
    return true;
  },
  string: ([v]) => str(v!),
  int: ([v]) => Math.trunc(num(v!)),
  double: ([v]) => num(v!),
};

export const SUPPORTED_FUNCTIONS = new Set(Object.keys(FUNCTIONS));

function index(base: Value, i: Value): Value {
  if (Array.isArray(base)) {
    const n = num(i);
    return base[n < 0 ? base.length + n : n] ?? null;
  }
  if (typeof base === "string") return base[num(i)] ?? null;
  if (base && typeof base === "object") return (base as Record<string, Value>)[str(i)] ?? null;
  return null;
}

function evaluate(n: Node, scope: Map<string, Value>, env: CelEnv, elem: Value): Value {
  switch (n.t) {
    case "lit":
      return n.v;
    case "elem":
      return elem;
    case "id": {
      if (scope.has(n.name)) return scope.get(n.name)!;
      if (n.name === "finding") return env.finding as Value;
      if (n.name === "attributes") return env.attributes as Value;
      throw new CelError(`unknown identifier ${n.name}`);
    }
    case "list":
      return n.items.map((x) => evaluate(x, scope, env, elem));
    case "un": {
      const v = evaluate(n.e, scope, env, elem);
      return n.op === "!" ? !truthy(v) : -num(v);
    }
    case "tern":
      return truthy(evaluate(n.c, scope, env, elem))
        ? evaluate(n.a, scope, env, elem)
        : evaluate(n.b, scope, env, elem);
    case "bin": {
      if (n.op === "||")
        return truthy(evaluate(n.a, scope, env, elem)) || truthy(evaluate(n.b, scope, env, elem));
      if (n.op === "&&")
        return truthy(evaluate(n.a, scope, env, elem)) && truthy(evaluate(n.b, scope, env, elem));
      const a = evaluate(n.a, scope, env, elem);
      const b = evaluate(n.b, scope, env, elem);
      switch (n.op) {
        case "==":
          return a === b;
        case "!=":
          return a !== b;
        case "<":
          return num(a) < num(b);
        case "<=":
          return num(a) <= num(b);
        case ">":
          return num(a) > num(b);
        case ">=":
          return num(a) >= num(b);
        case "+":
          if (typeof a === "string" || typeof b === "string") return str(a) + str(b);
          if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
          return num(a) + num(b);
        case "-":
          return num(a) - num(b);
        case "*":
          return num(a) * num(b);
        case "/":
          return num(b) === 0 ? 0 : Math.trunc(num(a) / num(b));
        case "%":
          return num(b) === 0 ? 0 : num(a) % num(b);
        case "in":
          return Array.isArray(b)
            ? b.includes(a)
            : typeof b === "string"
              ? b.includes(str(a))
              : false;
        case "matches":
          return re(str(b)).test(str(a));
        case "contains":
          return str(a).includes(str(b));
      }
      throw new CelError(`unknown operator ${n.op}`);
    }
    case "call": {
      if (n.fn === "map") {
        const items = list(evaluate(n.args[0]!, scope, env, elem));
        return items.map((x) => evaluate(n.args[1]!, scope, env, x));
      }
      const fn = FUNCTIONS[n.fn];
      if (!fn) throw new CelError(`unknown function ${n.fn}`);
      return fn(
        n.args.map((x) => evaluate(x, scope, env, elem)),
        env,
      );
    }
    case "index":
      return index(evaluate(n.e, scope, env, elem), evaluate(n.i, scope, env, elem));
    case "slice": {
      const base = evaluate(n.e, scope, env, elem);
      if (typeof base !== "string" && !Array.isArray(base)) return null;
      const len = base.length;
      const clamp = (x: number) => Math.max(0, Math.min(len, x));
      const a = n.a ? clamp(num(evaluate(n.a, scope, env, elem))) : 0;
      const b = n.b ? clamp(num(evaluate(n.b, scope, env, elem))) : len;
      return base.slice(a, Math.max(a, b));
    }
    case "prog": {
      const inner = new Map(scope);
      for (const l of n.lets) inner.set(l.name, evaluate(l.e, inner, env, elem));
      return evaluate(n.body, inner, env, elem);
    }
  }
}

export type CompiledFilter = (env: CelEnv) => boolean;

/** Compiles a filter. Evaluation errors are reported by throwing CelError. */
export function compileCelFilter(src: string): CompiledFilter {
  const ast = parseCel(src);
  return (env) => truthy(evaluate(ast, new Map(), env, null));
}

/** Collects every function name and regex literal used (for port-time validation). */
export function celInfo(src: string): { functions: string[]; regexes: string[] } {
  const ast = parseCel(src);
  const functions = new Set<string>();
  const regexes: string[] = [];
  const regexLits = (n: Node | undefined): void => {
    if (!n) return;
    if (n.t === "lit" && typeof n.v === "string") regexes.push(n.v);
    else if (n.t === "list") n.items.forEach(regexLits);
    else if (n.t === "call" && n.fn === "fromBase64" && n.args[0]?.t === "lit")
      regexes.push(fromBase64(String(n.args[0].v)));
  };
  const walk = (n: Node): void => {
    switch (n.t) {
      case "lit":
        return;
      case "list":
        n.items.forEach(walk);
        return;
      case "un":
        walk(n.e);
        return;
      case "bin":
        if (n.op === "matches") regexLits(n.b);
        walk(n.a);
        walk(n.b);
        return;
      case "tern":
        walk(n.c);
        walk(n.a);
        walk(n.b);
        return;
      case "call":
        functions.add(n.fn);
        if (n.fn === "matchesAny" || n.fn === "findMatch") regexLits(n.args[1]);
        n.args.forEach(walk);
        return;
      case "index":
        walk(n.e);
        walk(n.i);
        return;
      case "slice":
        walk(n.e);
        if (n.a) walk(n.a);
        if (n.b) walk(n.b);
        return;
      case "prog":
        for (const l of n.lets) walk(l.e);
        walk(n.body);
        return;
      default:
        return;
    }
  };
  walk(ast);
  return { functions: [...functions], regexes };
}
