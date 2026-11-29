/**
 * Ports the betterleaks rule pack (MIT, https://github.com/betterleaks/betterleaks) into
 * a generated TypeScript module with JS-compatible regexes.
 *
 *   pnpm --filter @traces-host/redact port-rules [--source <betterleaks checkout>] [--commit <sha>]
 *
 * Without --source the pinned commit is shallow-cloned into a temp directory.
 * Outputs:
 *   src/rules/betterleaks.generated.ts          converted rules (+ global filter)
 *   test/fixtures/betterleaks-tests.generated.json  upstream rule examples, obfuscated
 *     (code points reversed, then base64) so fake-but-realistic tokens never appear
 *     verbatim in this repo (keeps secret scanners / push protection quiet).
 *
 * Token-like string literals inside upstream CEL filters (e.g. allowlisted example keys)
 * are rewritten to `fromBase64("...")` calls for the same reason. Regexes are kept as-is.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { celInfo, celUnescape, SUPPORTED_FUNCTIONS } from "../src/rules/cel.js";
import { convertRe2 } from "../src/rules/re2.js";

const DEFAULT_COMMIT = "feb20f2af35409ea28e8f3b61059d27796f28ab7";
const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const commit = arg("--commit") ?? DEFAULT_COMMIT;
let source = arg("--source");
if (!source) {
  source = mkdtempSync(join(tmpdir(), "betterleaks-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: source, stdio: "inherit" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/betterleaks/betterleaks.git");
  git("fetch", "-q", "--depth", "1", "origin", commit);
  git("checkout", "-q", "FETCH_HEAD");
}

interface TomlRule {
  id: string;
  description: string;
  regex?: string;
  path?: string;
  confidence?: string;
  keywords?: string[];
  filter?: string;
  valueGroup?: number;
  skipReport?: boolean;
  specificity?: number;
  components?: unknown[];
}

const toml = parse(readFileSync(join(source, "config/betterleaks.toml"), "utf8")) as unknown as {
  filter?: string;
  rules: TomlRule[];
};

interface OutRule {
  id: string;
  description: string;
  regex: string | null;
  flags: string;
  path: { source: string; flags: string } | null;
  keywords: string[];
  confidence: "high" | "medium" | "low";
  valueGroup?: number;
  filter?: string;
  skipReport?: boolean;
  specificity?: number;
}

const dropped: { id: string; reason: string }[] = [];
const filterDropped: { id: string; reason: string }[] = [];
const out: OutRule[] = [];

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
/** Reverses code points, then base64 (decoded by test/upstream.test.ts). */
const r64 = (s: string) => b64(Array.from(s).reverse().join(""));

/** True when a literal contains something that looks like a credential (long mixed run). */
function tokenLike(body: string): boolean {
  for (const m of body.matchAll(/[A-Za-z0-9_+/=-]{20,}/g)) {
    if (/[0-9]/.test(m[0]) && /[A-Za-z]/.test(m[0])) return true;
  }
  return false;
}

/** Rewrites token-like string literals in a CEL filter as fromBase64("...") calls. */
function obfuscateFilterLiterals(src: string): string {
  return src.replace(/`[^`]*`|"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*/g, (lit) => {
    if (lit.startsWith("//")) return lit;
    const body = lit.startsWith("`") ? lit.slice(1, -1) : celUnescape(lit.slice(1, -1));
    return tokenLike(body) ? `fromBase64(${JSON.stringify(b64(body))})` : lit;
  });
}

function validateFilter(src: string): string | null {
  try {
    const info = celInfo(src);
    for (const fn of info.functions)
      if (fn !== "map" && !SUPPORTED_FUNCTIONS.has(fn)) return `unsupported function ${fn}`;
    for (const r of info.regexes) convertRe2(r);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

for (const r of toml.rules) {
  const rule: OutRule = {
    id: r.id,
    description: r.description,
    regex: null,
    flags: "",
    path: null,
    keywords: (r.keywords ?? []).map((k) => k.toLowerCase()),
    confidence: (r.confidence as OutRule["confidence"]) ?? "high",
  };
  try {
    if (r.regex) {
      const c = convertRe2(r.regex);
      rule.regex = c.source;
      rule.flags = c.flags;
    }
    if (r.path) rule.path = convertRe2(r.path);
  } catch (e) {
    dropped.push({ id: r.id, reason: (e as Error).message });
    continue;
  }
  if (r.valueGroup) rule.valueGroup = r.valueGroup;
  if (r.skipReport) rule.skipReport = true;
  if (r.specificity !== undefined) rule.specificity = r.specificity;
  if (r.filter?.trim()) {
    const err = validateFilter(r.filter);
    if (err) filterDropped.push({ id: r.id, reason: err });
    else {
      const obf = obfuscateFilterLiterals(r.filter.trim());
      const err2 = validateFilter(obf);
      if (err2) filterDropped.push({ id: r.id, reason: `obfuscation broke filter: ${err2}` });
      else rule.filter = obf;
    }
  }
  out.push(rule);
}

let globalFilter: string | null = toml.filter?.trim() ?? null;
if (globalFilter) {
  const err = validateFilter(globalFilter);
  if (err) {
    console.warn(`global filter dropped: ${err}`);
    globalFilter = null;
  } else {
    globalFilter = obfuscateFilterLiterals(globalFilter);
  }
}

const banner = `// GENERATED by scripts/port-rules.ts from betterleaks@${commit} (config/betterleaks.toml).
// Do not edit by hand. Upstream: https://github.com/betterleaks/betterleaks (MIT, see THIRD_PARTY_NOTICES.md).
// Regexes are converted from Go RE2 to JS; filters are betterleaks CEL, evaluated by src/rules/cel.ts
// (regex literals inside filters are converted at runtime by src/rules/re2.ts).
/* eslint-disable */
`;
const body = `${banner}
export interface UpstreamRule {
  id: string;
  description: string;
  /** JS RegExp source (converted from RE2), or null for path-only rules. */
  regex: string | null;
  flags: string;
  /** File-path constraint (JS RegExp source/flags), when the rule only applies to certain files. */
  path: { source: string; flags: string } | null;
  /** Lowercase keywords; at least one must occur in the text for the rule to run. */
  keywords: string[];
  confidence: "high" | "medium" | "low";
  /** Capture group holding the secret (1-based); default: first non-empty group. */
  valueGroup?: number;
  /** betterleaks CEL filter; true discards the finding. */
  filter?: string;
  /** Component-only rule upstream (reported as part of a composite secret). */
  skipReport?: boolean;
  specificity?: number;
}

export const BETTERLEAKS_COMMIT = ${JSON.stringify(commit)};

export const BETTERLEAKS_GLOBAL_FILTER: string | null = ${JSON.stringify(globalFilter)};

/** Rules dropped during conversion (kept for reporting). */
export const BETTERLEAKS_DROPPED: { id: string; reason: string }[] = ${JSON.stringify(dropped, null, 2)};

export const BETTERLEAKS_RULES: UpstreamRule[] = ${JSON.stringify(out, null, 2)};
`;
writeFileSync(join(pkg, "src/rules/betterleaks.generated.ts"), body);

// ---------------------------------------------------------------------------
// Upstream rule examples (rulebuilder.Match / NoMatch in rules/*.go).
// ---------------------------------------------------------------------------

/** Parses a Go expression made only of string literals, `+` and strings.Repeat. */
function parseGoString(src: string): string | null {
  let i = 0;
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const lit = (): string | null => {
    ws();
    if (src[i] === "`") {
      const end = src.indexOf("`", i + 1);
      if (end < 0) return null;
      const s = src.slice(i + 1, end);
      i = end + 1;
      return s;
    }
    if (src[i] === '"') {
      i++;
      let s = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          const e = src[i + 1]!;
          const simple: Record<string, string> = {
            n: "\n",
            t: "\t",
            r: "\r",
            "\\": "\\",
            '"': '"',
            "'": "'",
            a: "\x07",
            b: "\b",
            f: "\f",
            v: "\v",
          };
          if (e in simple) {
            s += simple[e];
            i += 2;
          } else if (e === "x") {
            s += String.fromCharCode(Number.parseInt(src.slice(i + 2, i + 4), 16));
            i += 4;
          } else if (e === "u") {
            s += String.fromCharCode(Number.parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
          } else if (e === "U") {
            s += String.fromCodePoint(Number.parseInt(src.slice(i + 2, i + 10), 16));
            i += 10;
          } else if (/[0-7]/.test(e)) {
            s += String.fromCharCode(Number.parseInt(src.slice(i + 1, i + 4), 8));
            i += 4;
          } else return null;
        } else {
          s += src[i];
          i++;
        }
      }
      i++;
      return s;
    }
    const rep = /^strings\.Repeat\(\s*/.exec(src.slice(i));
    if (rep) {
      i += rep[0].length;
      const s = lit();
      ws();
      const n = /^,\s*(\d+)\s*\)/.exec(src.slice(i));
      if (s === null || !n) return null;
      i += n[0].length;
      return s.repeat(Number(n[1]));
    }
    return null;
  };
  let acc = lit();
  if (acc === null) return null;
  ws();
  while (src[i] === "+") {
    i++;
    const next = lit();
    if (next === null) return null;
    acc += next;
    ws();
  }
  return i >= src.length ? acc : null;
}

/** Splits call arguments at top-level commas (respecting strings and brackets). */
function splitArgs(src: string, start: number): { args: string[]; end: number } | null {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  let i = start;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      cur += src.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      cur += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        args.push(cur.trim());
        return { args, end: i };
      }
      depth--;
    }
    if (c === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  return null;
}

interface PortedTest {
  rule: string;
  kind: "match" | "nomatch";
  component: boolean;
  name: string;
  /** reversed + base64 */
  input: string;
  /** reversed + base64 (match only) */
  secret?: string;
}

const tests: PortedTest[] = [];
let unextracted = 0;
const ruleIds = new Set(out.map((r) => r.id));
const rulesDir = join(source, "rules");
if (existsSync(rulesDir)) {
  for (const file of readdirSync(rulesDir).filter(
    (f) => f.endsWith(".go") && !f.endsWith("_test.go"),
  )) {
    const src = readFileSync(join(rulesDir, file), "utf8");
    const chunks = src.split(/rulebuilder\.Add\(/);
    for (const chunk of chunks.slice(1)) {
      const id = /\bID:\s*"([^"]+)"/.exec(chunk)?.[1];
      const re = /rulebuilder\.(Match|NoMatch|MatchComponent|NoMatchComponent)\(/g;
      for (const m of chunk.matchAll(re)) {
        const parsed = splitArgs(chunk, m.index + m[0].length);
        const kind = m[1]!.startsWith("No") ? "nomatch" : "match";
        if (!id || !parsed || !ruleIds.has(id)) {
          unextracted++;
          continue;
        }
        const [nameSrc, inputSrc, secretSrc] = parsed.args;
        const name = parseGoString(nameSrc ?? "") ?? "";
        const input = parseGoString(inputSrc ?? "");
        const secret = kind === "match" ? parseGoString(secretSrc ?? "") : undefined;
        if (input === null || secret === null) {
          unextracted++;
          continue;
        }
        tests.push({
          rule: id,
          kind,
          component: m[1]!.endsWith("Component"),
          name,
          input: r64(input),
          ...(secret !== undefined ? { secret: r64(secret) } : {}),
        });
      }
    }
  }
}
writeFileSync(
  join(pkg, "test/fixtures/betterleaks-tests.generated.json"),
  `${JSON.stringify({ commit, encoding: "reversed-base64", note: "Upstream betterleaks rule examples (MIT). input/secret: code points reversed, then base64.", tests }, null, 1)}\n`,
);

console.log(
  `betterleaks@${commit.slice(0, 12)}: ${toml.rules.length} rules, ${out.length} converted, ${dropped.length} dropped`,
);
for (const d of dropped) console.log(`  dropped ${d.id}: ${d.reason}`);
console.log(`filters: ${filterDropped.length} dropped (rule kept without filter)`);
for (const d of filterDropped) console.log(`  filter dropped ${d.id}: ${d.reason}`);
console.log(
  `tests: ${tests.length} extracted (${tests.filter((t) => t.kind === "match").length} match), ${unextracted} not literal/unresolvable`,
);
