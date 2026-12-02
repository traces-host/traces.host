import type { RedactionCategory } from "@traces-host/format";
import type { IdentityHints } from "../types.js";
import { type Detection, PRIORITY } from "./common.js";
import { COMMON_WORDS, GENERIC_HOSTNAMES, PUBLIC_EMAIL_DOMAINS, TECH_TERMS } from "./words.js";

/**
 * Compiles identity hints into matchers that find every encoding a hint shows up in:
 * plain and case variants, slug forms (`-Users-jmarlow-…`, `--Users-jmarlow-…--`), JSON-escaped
 * and URL-encoded paths, Windows forms (`C:\Users\jmarlow`, `C:\\Users\\jmarlow`, `C:/Users/jmarlow`,
 * `/c/Users/jmarlow`, `/mnt/c/Users/jmarlow`) and `~jmarlow`.
 */

export interface HintTerm {
  label: string;
  category: RedactionCategory;
  /** Placeholder identity: all variants of one hint share it. */
  key: string;
  rule: string;
  /** The uploader's own identity (name, emails, usernames). */
  persona?: true;
}

interface PathVariant {
  replacement: string;
  slug: boolean;
  rule: string;
  label: string;
  priority: number;
  /** Username whose home this is (for confidence). */
}

export interface CompiledHints {
  /** Lowercased usernames (any length) used for slug/home-path contexts. */
  readonly usernames: ReadonlySet<string>;
  readonly allow: ReadonlySet<string>;
  /** Project root rewrite target (`/workspace/project` or `/workspace/<name>`). */
  readonly projectTarget: string | null;
  /** Finds project-root and home-dir paths in every encoding. */
  detectPaths(text: string, out: Detection[]): void;
  /** Finds free-standing identity terms (names, usernames, hostnames, emails, deny list). */
  detectTerms(text: string, out: Detection[]): void;
  /** Hint term for an exact value (case-insensitive), e.g. to label NER entities or git owners. */
  termFor(value: string): HintTerm | undefined;
  isAllowed(value: string): boolean;
}

const ESC_RE = /[.*+?^${}()|[\]\\/]/g;
const esc = (s: string) => s.replace(ESC_RE, "\\$&");

/** Claude-style slug: every non-alphanumeric character becomes `-`. */
export function claudeSlug(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, "-");
}

/** Pi-style slug: `--` + path without leading separator, separators -> `-`, + `--`. */
export function piSlug(p: string): string {
  return `--${p.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`;
}

function trimPath(p: string): string {
  const t = p.trim();
  if (t === "/" || /^[A-Za-z]:[\\/]?$/.test(t)) return t;
  return t.replace(/[\\/]+$/, "");
}

function pathVariantStrings(
  p: string,
  replacement: string,
): { text: string; replacement: string; slug: boolean }[] {
  const out: { text: string; replacement: string; slug: boolean }[] = [];
  const add = (text: string, rep: string, slug = false) => {
    if (text.length >= 3) out.push({ text, replacement: rep, slug });
  };
  const win = /^[A-Za-z]:[\\/]/.test(p);
  const repEscaped = replacement.replace(/\//g, "\\/");
  const repUrl = replacement.replace(/\//g, "%2F");
  const repSlug = replacement === "~" ? null : claudeSlug(replacement);
  const repPi = replacement === "~" ? null : piSlug(replacement);
  if (win) {
    const drive = p[0]!;
    const rest = p.slice(2).replace(/[\\/]+/g, "/"); // "/Users/jmarlow/x"
    add(`${drive}:${rest.replace(/\//g, "\\")}`, replacement);
    add(`${drive}:${rest.replace(/\//g, "\\\\")}`, replacement);
    add(`${drive}:${rest}`, replacement);
    add(`/${drive.toLowerCase()}${rest}`, replacement);
    add(`/mnt/${drive.toLowerCase()}${rest}`, replacement);
    add(encodeURIComponent(`${drive}:${rest.replace(/\//g, "\\")}`), repUrl);
    add(encodeURIComponent(`${drive}:${rest}`), repUrl);
  } else {
    add(p, replacement);
    add(p.replace(/\//g, "\\/"), repEscaped);
    add(encodeURIComponent(p), repUrl);
    if (encodeURI(p) !== p) add(encodeURI(p), replacement);
    // WSL view of a Windows home: /mnt/c/Users/x -> C:\Users\x
    const wsl = /^\/mnt\/([a-z])(\/.*)$/.exec(p);
    if (wsl) {
      add(`${wsl[1]!.toUpperCase()}:${wsl[2]!.replace(/\//g, "\\")}`, replacement);
      add(`${wsl[1]!.toUpperCase()}:${wsl[2]!.replace(/\//g, "\\\\")}`, replacement);
    }
  }
  if (repSlug && repPi) {
    add(claudeSlug(p), repSlug, true);
    add(piSlug(p), repPi, true);
    // Pi keeps characters other than separators.
    const piClaude = `--${claudeSlug(p.replace(/^[\\/]+/, ""))}--`;
    if (piClaude !== piSlug(p)) add(piClaude, repPi, true);
  }
  return out;
}

function nameJoins(parts: string[]): string[] {
  const joiners = [" ", "-", "_", ".", "", "%20", "+"];
  const out = new Set<string>();
  for (const j of joiners) out.add(parts.join(j));
  if (parts.length >= 2) {
    const last = parts[parts.length - 1]!;
    const rest = parts.slice(0, -1).join(" ");
    out.add(`${last}, ${rest}`);
    out.add(`${last} ${rest}`);
  }
  return [...out];
}

/** "Jmarlow's MacBook Pro" -> "Jmarlows-MacBook-Pro" (how macOS derives LocalHostName). */
function computerNameToHost(name: string): string {
  return name
    .replace(/['’]/g, "")
    .trim()
    .replace(/[^A-Za-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const NAME_CHAR = /[A-Za-z0-9]/;

function pathSegments(p: string): string[] {
  return p.split(/[\\/]/).filter(Boolean);
}

/** True when `child` is `parent` or inside it (case-insensitive, either separator). */
function within(child: string, parent: string): boolean {
  const c = pathSegments(child.toLowerCase());
  const p = pathSegments(parent.toLowerCase());
  return p.length > 0 && p.length <= c.length && p.every((s, i) => c[i] === s);
}

/**
 * Extra working directories worth their own rewrite target: at least two segments, not a home
 * directory, and not inside the project root or an earlier extra root (those paths are already
 * rewritten by the enclosing root).
 */
export function usableExtraRoots(hints: IdentityHints): string[] {
  const kept: string[] = [];
  const project = hints.projectRoot ? trimPath(hints.projectRoot) : null;
  const homes = hints.homeDirs.map((h) => pathSegments(trimPath(h).toLowerCase()).join("/"));
  const candidates = [...new Set((hints.extraRoots ?? []).map(trimPath))];
  // Shallowest first, so a root nested in another is dropped whatever the order.
  const byDepth = [...candidates].sort((a, b) => pathSegments(a).length - pathSegments(b).length);
  for (const r of byDepth) {
    if (pathSegments(r).length < 2) continue;
    if (homes.includes(pathSegments(r.toLowerCase()).join("/"))) continue;
    if (project && project.length > 1 && within(r, project)) continue;
    if (kept.some((k) => within(r, k))) continue;
    kept.push(r);
  }
  // Numbered in the order the session used them.
  return candidates.filter((r) => kept.includes(r));
}

class HintMatcher implements CompiledHints {
  readonly usernames = new Set<string>();
  readonly allow: Set<string>;
  readonly projectTarget: string | null;
  private readonly terms = new Map<string, HintTerm>();
  private readonly freeVariants = new Map<string, HintTerm>();
  private readonly pathVariants = new Map<string, PathVariant>();
  private termRe: RegExp | null = null;
  private pathRe: RegExp | null = null;
  private slugUserRe: RegExp | null = null;

  constructor(hints: IdentityHints, keepProjectName: boolean) {
    this.allow = new Set(hints.allow.map((a) => a.trim().toLowerCase()).filter(Boolean));
    const allowed = (v: string) => this.allow.has(v.trim().toLowerCase());

    // --- paths -----------------------------------------------------------
    const root = hints.projectRoot ? trimPath(hints.projectRoot) : null;
    if (root && root.length > 1 && !allowed(root)) {
      const base = root.split(/[\\/]/).filter(Boolean).pop() ?? "project";
      const safeBase = base.replace(/[^A-Za-z0-9._-]/g, "-") || "project";
      this.projectTarget = keepProjectName ? `/workspace/${safeBase}` : "/workspace/project";
      for (const v of pathVariantStrings(root, this.projectTarget)) {
        this.addPath(v.text, {
          replacement: v.replacement,
          slug: v.slug,
          rule: "project-root",
          label: "PROJECT_ROOT",
          priority: PRIORITY.pathRoot,
        });
      }
    } else {
      this.projectTarget = null;
    }
    const targets = new Set(this.projectTarget ? [this.projectTarget] : []);
    for (const extra of usableExtraRoots(hints)) {
      if (allowed(extra)) continue;
      let target: string;
      if (keepProjectName) {
        const base = extra.split(/[\\/]/).filter(Boolean).pop() ?? "project";
        const safeBase = base.replace(/[^A-Za-z0-9._-]/g, "-") || "project";
        target = `/workspace/${safeBase}`;
        for (let n = 2; targets.has(target); n++) target = `/workspace/${safeBase}-${n}`;
      } else {
        let n = 2;
        while (targets.has(`/workspace/project-${n}`)) n++;
        target = `/workspace/project-${n}`;
      }
      targets.add(target);
      for (const v of pathVariantStrings(extra, target)) {
        this.addPath(v.text, {
          replacement: v.replacement,
          slug: v.slug,
          rule: "extra-root",
          label: "PROJECT_ROOT",
          priority: PRIORITY.pathRoot,
        });
      }
    }
    for (const h of hints.homeDirs) {
      const home = trimPath(h);
      if (home.length < 3 || allowed(home)) continue;
      for (const v of pathVariantStrings(home, "~")) {
        this.addPath(v.text, {
          replacement: v.replacement,
          slug: v.slug,
          rule: "home-dir",
          label: "HOME_PATH",
          priority: PRIORITY.homePath,
        });
      }
      const user = home.split(/[\\/]/).filter(Boolean).pop();
      if (user) this.usernames.add(user.toLowerCase());
    }

    // --- free terms (precedence: earlier wins) ---------------------------
    for (const raw of hints.fullNames) {
      const name = raw.trim().replace(/\s+/g, " ");
      if (name.length < 3 || allowed(name)) continue;
      const key = name.toLowerCase();
      const term: HintTerm = {
        label: "PERSON",
        category: "person",
        key,
        rule: "hint-full-name",
        persona: true,
      };
      const parts = name.split(" ");
      this.addTerm(
        name,
        term,
        parts.length > 1 ? nameJoins(parts) : [name],
        parts.length > 1 || this.freeOk(name),
      );
    }
    for (const raw of hints.emails) {
      const email = raw.trim();
      if (!email.includes("@") || allowed(email)) continue;
      const key = email.toLowerCase();
      this.addTerm(
        email,
        { label: "EMAIL", category: "email", key, rule: "hint-email", persona: true },
        [email, email.replace("@", "%40")],
        true,
      );
    }
    for (const raw of [
      ...hints.usernames,
      ...(hints.githubUsername ? [hints.githubUsername] : []),
    ]) {
      const u = raw.trim();
      if (!u || allowed(u)) continue;
      this.usernames.add(u.toLowerCase());
      this.addTerm(
        u,
        {
          label: "USERNAME",
          category: "username",
          key: u.toLowerCase(),
          rule: "hint-username",
          persona: true,
        },
        [u],
        this.freeOk(u),
      );
    }
    for (const u of [...this.usernames]) {
      if (!this.terms.has(u) && !allowed(u))
        this.addTerm(
          u,
          { label: "USERNAME", category: "username", key: u, rule: "hint-username", persona: true },
          [u],
          this.freeOk(u),
        );
    }
    // Individual name parts (surname alone, etc.) share the full name's placeholder.
    for (const raw of hints.fullNames) {
      const name = raw.trim().replace(/\s+/g, " ");
      const parts = name.split(" ");
      if (parts.length < 2) continue;
      const term = this.terms.get(name.toLowerCase());
      if (!term) continue;
      for (const part of parts) {
        if (part.length >= 3 && this.freeOk(part) && !allowed(part))
          this.addTerm(part, term, [part], true);
      }
    }
    // Email local parts and private email domains.
    for (const raw of hints.emails) {
      const [local, domain] = raw.trim().toLowerCase().split("@");
      if (
        local &&
        local.length >= 4 &&
        this.freeOk(local) &&
        !/^\d+$/.test(local) &&
        !allowed(local)
      ) {
        const t = this.terms.get(local) ?? {
          label: "USERNAME",
          category: "username" as const,
          key: local,
          rule: "hint-email-local",
          persona: true as const,
        };
        this.addTerm(local, t, [local], true);
      }
      if (
        domain?.includes(".") &&
        !PUBLIC_EMAIL_DOMAINS.has(domain) &&
        !domain.endsWith(".noreply.github.com") &&
        !allowed(domain)
      ) {
        this.addTerm(
          domain,
          { label: "DOMAIN", category: "hostname", key: domain, rule: "hint-email-domain" },
          [domain],
          true,
        );
      }
    }
    for (const raw of hints.gitOwners) {
      const o = raw.trim();
      if (!o || allowed(o)) continue;
      const lower = o.toLowerCase();
      const existing = this.terms.get(lower);
      if (existing) continue;
      const free = o.length >= 4 && this.freeOk(o) && !TECH_TERMS.has(lower);
      this.addTerm(
        o,
        {
          label: "GIT_OWNER",
          category: "git_remote",
          key: lower,
          rule: "hint-git-owner",
          ...(this.usernames.has(lower) ? { persona: true as const } : {}),
        },
        [o],
        free,
      );
    }
    for (const raw of hints.hostnames) {
      const h = raw.trim();
      if (!h || allowed(h)) continue;
      const variants = new Set<string>([h]);
      const short = h.split(".")[0]!;
      variants.add(short);
      const derived = computerNameToHost(h);
      if (derived) variants.add(derived);
      for (const v of [...variants]) {
        const lower = v.toLowerCase();
        if (v.length < 3 || GENERIC_HOSTNAMES.has(lower) || COMMON_WORDS.has(lower))
          variants.delete(v);
      }
      if (variants.size === 0) continue;
      const key = computerNameToHost(short).toLowerCase() || short.toLowerCase();
      this.addTerm(
        h,
        { label: "HOST", category: "hostname", key, rule: "hint-hostname" },
        [...variants],
        true,
      );
    }
    for (const raw of hints.deny) {
      const d = raw.trim().replace(/\s+/g, " ");
      if (d.length < 2 || allowed(d)) continue;
      const parts = d.split(" ");
      const variants = parts.length > 1 ? [...nameJoins(parts).slice(0, 7)] : [d];
      this.addTerm(
        d,
        { label: "CUSTOM", category: "custom", key: d.toLowerCase(), rule: "hint-deny" },
        variants,
        true,
      );
    }
    this.compile();
  }

  private freeOk(v: string): boolean {
    const lower = v.toLowerCase();
    return v.length >= 3 && !COMMON_WORDS.has(lower);
  }

  private addPath(text: string, v: PathVariant) {
    const lower = text.toLowerCase();
    if (!this.pathVariants.has(lower)) this.pathVariants.set(lower, v);
  }

  private addTerm(value: string, term: HintTerm, variants: string[], free: boolean) {
    const lower = value.toLowerCase();
    if (!this.terms.has(lower)) this.terms.set(lower, term);
    if (!free) return;
    for (const v of variants) {
      const vl = v.toLowerCase();
      if (vl.length < 2 || this.freeVariants.has(vl)) continue;
      this.freeVariants.set(vl, term);
    }
  }

  private compile() {
    const byLen = (a: string, b: string) => b.length - a.length;
    const free = [...this.freeVariants.keys()].sort(byLen);
    if (free.length)
      this.termRe = new RegExp(
        `(?<![A-Za-z0-9])(?:${free.map(esc).join("|")})(?![A-Za-z0-9])`,
        "gi",
      );
    const paths = [...this.pathVariants.keys()].sort(byLen);
    if (paths.length) this.pathRe = new RegExp(paths.map(esc).join("|"), "gi");
    const users = [...this.usernames].filter((u) => u.length >= 1).sort(byLen);
    if (users.length) {
      const alt = users.map((u) => esc(claudeSlug(u))).join("|");
      // -Users-jmarlow-…, --home-jmarlow-…, ~jmarlow/
      this.slugUserRe = new RegExp(
        `(?<=(?:^|[^A-Za-z0-9])-{1,2}(?:Users|home)-)(?:${alt})(?=-|$|[^A-Za-z0-9-])|(?<=(?:^|[^A-Za-z0-9_~\\]])~)(?:${users.map(esc).join("|")})(?=[\\\\/]|$|[\\s"'\`])`,
        "gi",
      );
    }
  }

  detectPaths(text: string, out: Detection[]): void {
    const re = this.pathRe;
    if (re) {
      re.lastIndex = 0;
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const v = this.pathVariants.get(m[0].toLowerCase());
        if (!v) continue;
        const start = m.index;
        const end = start + m[0].length;
        const prev = text[start - 1];
        if (prev !== undefined && NAME_CHAR.test(prev) && !v.slug) continue;
        if (v.slug && prev !== undefined && NAME_CHAR.test(prev)) continue;
        const next = text[end];
        if (next !== undefined) {
          if (NAME_CHAR.test(next) || next === "_") continue;
          if (next === "-" && !v.slug) continue;
          if (next === "." && /[A-Za-z0-9_]/.test(text[end + 1] ?? "")) continue;
        }
        out.push({
          category: "path",
          rule: v.rule,
          label: v.label,
          start,
          end,
          confidence: "high",
          priority: v.priority,
          rewrite: v.replacement,
        });
      }
    }
    const su = this.slugUserRe;
    if (su) {
      su.lastIndex = 0;
      for (const m of text.matchAll(su)) {
        const isTilde = text[m.index - 1] === "~";
        if (isTilde) {
          out.push({
            category: "path",
            rule: "tilde-user",
            label: "HOME_PATH",
            start: m.index - 1,
            end: m.index + m[0].length,
            confidence: "high",
            priority: PRIORITY.homePath,
            rewrite: "~",
          });
        } else {
          const term = this.termFor(m[0]);
          out.push({
            category: "username",
            rule: "hint-username-slug",
            label: term?.label ?? "USERNAME",
            start: m.index,
            end: m.index + m[0].length,
            confidence: "high",
            priority: PRIORITY.hint,
            key: term?.key ?? m[0].toLowerCase(),
            persona: true,
          });
        }
      }
    }
  }

  detectTerms(text: string, out: Detection[]): void {
    const re = this.termRe;
    if (!re) return;
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const term = this.freeVariants.get(m[0].toLowerCase());
      if (!term) continue;
      out.push({
        category: term.category,
        rule: term.rule,
        label: term.label,
        start: m.index,
        end: m.index + m[0].length,
        confidence: "high",
        priority: PRIORITY.hint,
        key: term.key,
        ...(term.persona ? { persona: true } : {}),
      });
    }
  }

  termFor(value: string): HintTerm | undefined {
    const lower = value.trim().toLowerCase();
    return this.terms.get(lower) ?? this.freeVariants.get(lower);
  }

  isAllowed(value: string): boolean {
    return this.allow.size > 0 && this.allow.has(value.trim().toLowerCase());
  }
}

const cache = new Map<string, CompiledHints>();
const CACHE_MAX = 16;

/** Compiles (and memoizes by value) the matchers for a set of hints. */
export function compileHints(hints: IdentityHints, keepProjectName = false): CompiledHints {
  const key = `${keepProjectName ? 1 : 0}${JSON.stringify(hints)}`;
  let c = cache.get(key);
  if (!c) {
    c = new HintMatcher(hints, keepProjectName);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, c);
  }
  return c;
}
