import { maskValue, PLACEHOLDER_SPAN_RE, type TrustedPlaceholders } from "./detect/common.js";
import { usableExtraRoots } from "./detect/hints.js";
import { NON_USER_HOMES } from "./detect/paths.js";
import { COMMON_WORDS, TECH_TERMS } from "./detect/words.js";
import type { IdentityHints, VerificationFinding } from "./types.js";

/**
 * The final check before upload, independent of the detectors that redacted the trace: no
 * shared regex, no shared walker. It looks for the uploader's identity details as plain,
 * case-insensitive substrings in every string, argument key and number of the trace (the
 * coverage of `JSON.stringify(trace)`), and for any home-directory path that survived. A hit
 * means a detector missed it, so the upload is blocked (category `identity`).
 *
 * Literals are limited to what the hint matcher removes everywhere, so clean output never
 * matches: a username that is a common word is only checked in `/Users/<name>` and
 * `/home/<name>` form.
 */

interface Literal {
  /** Lowercase needle. */
  text: string;
  rule: string;
}

const MAX_FINDINGS = 200;
/**
 * Fields outside tool arguments that hold enums, counters or ids the redactor writes itself
 * (`source.agent`, `call_1`, `stats.languages`), never session text.
 */
const STRUCTURAL_KEYS = new Set([
  "schema",
  "license",
  "role",
  "type",
  "kind",
  "form",
  "event",
  "agent",
  "parser_version",
  "id",
  "tool_call_id",
  "parent_tool_call_id",
  "started_at",
  "stats",
  "usage",
  "omitted",
  "is_error",
  "t",
]);
const ALNUM = /[A-Za-z0-9]/;

function freeWord(v: string, minLength: number): boolean {
  const lower = v.toLowerCase();
  return v.length >= minLength && !COMMON_WORDS.has(lower);
}

function trimPath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "");
}

/** The identity literals to look for, deduplicated and longest first. */
export function identityLiterals(hints: IdentityHints): Literal[] {
  const allowed = new Set(hints.allow.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const out = new Map<string, Literal>();
  const add = (value: string, rule: string) => {
    const text = value.trim().toLowerCase();
    if (text.length < 2 || allowed.has(text) || out.has(text)) return;
    out.set(text, { text, rule });
  };
  const usernames = new Set<string>();
  for (const h of hints.homeDirs) {
    const home = trimPath(h);
    if (home.length < 3) continue;
    add(home, "literal-home-dir");
    const user = home.split(/[\\/]/).filter(Boolean).pop();
    if (user) usernames.add(user);
  }
  for (const root of [hints.projectRoot, ...usableExtraRoots(hints)]) {
    const r = root ? trimPath(root) : "";
    if (r.split(/[\\/]/).filter(Boolean).length >= 2) add(r, "literal-project-root");
  }
  for (const u of [...hints.usernames, ...(hints.githubUsername ? [hints.githubUsername] : [])])
    if (u.trim()) usernames.add(u.trim());
  for (const u of usernames) {
    if (freeWord(u, 4)) add(u, "literal-username");
    // Any length, common word or not, in the home-directory forms.
    add(`/users/${u}`, "literal-username-path");
    add(`/home/${u}`, "literal-username-path");
  }
  for (const e of hints.emails) if (e.includes("@")) add(e, "literal-email");
  for (const raw of hints.fullNames) {
    const name = raw.trim().replace(/\s+/g, " ");
    if (name.includes(" ") ? name.length >= 3 : freeWord(name, 3)) add(name, "literal-full-name");
  }
  for (const o of hints.gitOwners) {
    if (freeWord(o.trim(), 4) && !TECH_TERMS.has(o.trim().toLowerCase()))
      add(o, "literal-git-owner");
  }
  for (const d of hints.deny) add(d.replace(/\s+/g, " "), "literal-deny-term");
  return [...out.values()].sort((a, b) => b.text.length - a.text.length);
}

/**
 * A home directory of anyone (`/Users/<name>/`, `/home/<name>/`, `\\wsl$\<distro>\home\<name>\`)
 * followed by a separator, or a Windows one in any form: `C:\Users\<name>`, WSL
 * `/mnt/c/Users/<name>`, Git Bash `/c/Users/<name>`, Cygwin `/cygdrive/c/Users/<name>`, where the
 * name may contain spaces and may also end the line or come before a quote, a prompt's `>` or
 * `,;:` (docs/plans/PRODUCTION_READINESS_PLAN.md §R18).
 */
const HOME_SEGMENT_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:(?:(?:\\{2,4}|\/\/)wsl(?:\$|\.localhost)(?:\\\\|\\|\/)[\w.-]{1,64}(?:\\\\|\\|\/)home(?:\\\\|\\|\/)|(?:\/|\\\/|%2F)(?:Users|home)(?:\/|\\\/|%2F))([\p{L}\p{N}][\p{L}\p{N}._-]{0,63})(?=\/|\\|%2F)|(?:[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)|(?:(?:\/|\\\/)(?:mnt|cygdrive))?(?:\/|\\\/)[A-Za-z](?:\/|\\\/)Users(?:\/|\\\/))([\p{L}\p{N}][\p{L}\p{N}._-]{0,63}(?: [\p{L}\p{N}][\p{L}\p{N}'’._-]*){0,3})(?=\/|\\|%2F|[>"'${"`"},;:]|[ \t]*(?:\r?\n|$)))`,
  "giu",
);

/** True when the home folder name (or its first words) is one of `NON_USER_HOMES`. */
function nonUserHome(name: string, nonUser: ReadonlySet<string>): boolean {
  const words = name.replace(/\.+$/, "").split(" ");
  for (let k = 1; k <= words.length; k++) if (nonUser.has(words.slice(0, k).join(" "))) return true;
  return false;
}

/** `text` with trusted placeholders and allowed terms blanked out (same length). */
function blankKnown(text: string, lower: string, allowed: string[], trusted: TrustedPlaceholders) {
  let out = lower;
  if (trusted.size && text.includes("[REDACTED_"))
    out = out.replace(new RegExp(PLACEHOLDER_SPAN_RE.source, "gi"), (m, offset: number) =>
      trusted.has(text.slice(offset, offset + m.length)) ? " ".repeat(m.length) : m,
    );
  for (const a of allowed) {
    if (!out.includes(a)) continue;
    out = out.split(a).join(" ".repeat(a.length));
  }
  return out;
}

/** True when `needle` at `i` in `hay` isn't part of a longer word. */
function bounded(hay: string, i: number, needle: string): boolean {
  const before = hay[i - 1];
  const after = hay[i + needle.length];
  if (ALNUM.test(needle[0]!) && before !== undefined && ALNUM.test(before)) return false;
  if (ALNUM.test(needle.at(-1)!) && after !== undefined && ALNUM.test(after)) return false;
  return true;
}

/** Finding path for a JSON location; argument keys can be the leaked value, so they're masked. */
function pathLabel(path: (string | number)[]): string {
  let s = "";
  for (const p of path) {
    if (typeof p === "number") s += `[${p}]`;
    else s += (s ? "." : "") + (/^[A-Za-z_]{1,32}$/.test(p) ? p : maskValue(p));
  }
  return s || "trace";
}

/**
 * Searches every string, argument key and number of `trace` for identity literals and
 * surviving home paths. Placeholders in `trusted` and allowed terms are ignored.
 */
export function literalCheck(
  trace: unknown,
  hints: IdentityHints,
  trusted: TrustedPlaceholders,
): VerificationFinding[] {
  const literals = identityLiterals(hints);
  const allowed = [...new Set(hints.allow.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  const nonUser = new Set(NON_USER_HOMES);
  const findings: VerificationFinding[] = [];
  const report = (rule: string, path: (string | number)[], value: string, suffix = "") => {
    if (findings.length < MAX_FINDINGS)
      findings.push({
        category: "identity",
        rule,
        field: pathLabel(path) + suffix,
        preview: maskValue(value),
      });
  };
  const check = (text: string, path: (string | number)[], suffix = "") => {
    if (text.length < 2) return;
    const hay = blankKnown(text, text.toLowerCase(), allowed, trusted);
    for (const lit of literals) {
      for (let i = hay.indexOf(lit.text); i >= 0; i = hay.indexOf(lit.text, i + 1)) {
        if (!bounded(hay, i, lit.text)) continue;
        report(lit.rule, path, text.slice(i, i + lit.text.length), suffix);
        break;
      }
    }
    if (/users|home/i.test(hay)) {
      HOME_SEGMENT_RE.lastIndex = 0;
      for (const m of hay.matchAll(HOME_SEGMENT_RE)) {
        if (nonUserHome(m[1] ?? m[2]!, nonUser)) continue;
        report("literal-home-path", path, text.slice(m.index, m.index + m[0].length), suffix);
      }
    }
  };
  const path: (string | number)[] = [];
  const walk = (v: unknown, inArgs: boolean) => {
    if (typeof v === "string") check(v, path);
    else if (typeof v === "number") check(String(v), path);
    else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        path.push(i);
        walk(v[i], inArgs);
        path.pop();
      }
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        // Fixed schema keys hold no session content; argument keys do.
        if (!inArgs && STRUCTURAL_KEYS.has(k)) continue;
        path.push(k);
        if (inArgs) check(k, path, " (key)");
        walk(x, inArgs || k === "arguments");
        path.pop();
      }
    }
  };
  if (trace && typeof trace === "object") {
    // The redaction block is written by the redactor (counts, fixed flag texts, shapes).
    const { redaction: _redaction, ...content } = trace as Record<string, unknown>;
    walk(content, false);
  }
  return findings;
}
