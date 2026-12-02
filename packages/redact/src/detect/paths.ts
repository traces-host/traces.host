import { type Detection, lineAt, PRIORITY } from "./common.js";
import type { CompiledHints } from "./hints.js";

/**
 * Paths and infrastructure: home directories of any user, internal hostnames, git
 * remotes and commit SHAs. Project-root and hint-specific paths live in hints.ts.
 */

// ---------------------------------------------------------------------------
// Home paths of any user -> ~
// ---------------------------------------------------------------------------

const HOME_RE =
  /(?<![A-Za-z0-9_])(?:(?:\/|\\\/|%2F)(?:Users|home|export(?:\/|\\\/|%2F)home)(?:\/|\\\/|%2F)|[A-Za-z]:(?:\\\\|\\|\/)(?:Users|Documents and Settings)(?:\\\\|\\|\/))([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?![A-Za-z0-9._-]*[A-Za-z0-9_-])/gi;
export const NON_USER_HOMES: ReadonlySet<string> = new Set([
  "shared",
  "linuxbrew",
  "user",
  "username",
  "yourname",
  "your_name",
  "your-name",
  "you",
  "me",
  "name",
  "example",
  "someone",
  "somebody",
  "foo",
  "default",
  "public",
  "all users",
  "<user>",
  "runner",
  "node",
]);

export function detectHomePaths(text: string, hints: CompiledHints, out: Detection[]): void {
  if (!/Users|home|Documents and Settings/i.test(text)) return;
  for (const m of text.matchAll(HOME_RE)) {
    const user = m[1]!.replace(/\.+$/, "");
    const lower = user.toLowerCase();
    if (NON_USER_HOMES.has(lower)) continue;
    const end = m.index + m[0].length - (m[1]!.length - user.length);
    out.push({
      category: "path",
      rule: "home-path",
      label: "HOME_PATH",
      start: m.index,
      end,
      confidence: hints.usernames.has(lower) ? "high" : "medium",
      priority: PRIORITY.homePath,
      rewrite: "~",
    });
  }
}

const TILDE_USER_RE = /(?<![A-Za-z0-9_~\]])~([a-z_][a-z0-9_.-]{0,31})(?=[\\/])/g;

export function detectTildeUsers(text: string, out: Detection[]): void {
  if (!text.includes("~")) return;
  for (const m of text.matchAll(TILDE_USER_RE)) {
    out.push({
      category: "path",
      rule: "tilde-user",
      label: "HOME_PATH",
      start: m.index,
      end: m.index + m[0].length,
      confidence: "medium",
      priority: PRIORITY.homePath,
      rewrite: "~",
    });
  }
}

// ---------------------------------------------------------------------------
// Internal hostnames
// ---------------------------------------------------------------------------

const INTERNAL_HOST_RE =
  /(?<![A-Za-z0-9_.@%-])((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:local|internal|corp|lan|intranet|localdomain|home\.arpa|private))(?![A-Za-z0-9_-]|\.[A-Za-z0-9_]|\s*\()/gi;
const ALLOWED_INTERNAL = new Set([
  "host.docker.internal",
  "gateway.docker.internal",
  "kubernetes.docker.internal",
  "metadata.google.internal",
  "cluster.local",
  "svc.cluster.local",
  "default.svc.cluster.local",
  "kubernetes.default.svc.cluster.local",
  "localhost.localdomain",
  "compute.internal",
  "ec2.internal",
  "us-east-1.compute.internal",
]);
/** `obj.local`, `chrome.storage.local`, `this.private` and friends are code, not hosts. */
const CODE_RECEIVERS = new Set(
  "this self window globalthis global process env config settings storage chrome browser document module exports os app ctx context req res request response props state options opts params args data item obj object cache session store vars scope root parent node el element event e f x y i j k t s r n v m p o c d a b fs path util utils lib api client server db conn connection tx sql model models schema type types user users ui mod pkg super cls instance target source result results value values the my our your its local private internal".split(
    " ",
  ),
);

export function detectInternalHosts(text: string, out: Detection[]): void {
  if (!/\.(?:local|internal|corp|lan|intranet|localdomain|arpa|private)\b/i.test(text)) return;
  for (const m of text.matchAll(INTERNAL_HOST_RE)) {
    const host = m[1]!;
    const lower = host.toLowerCase();
    if (ALLOWED_INTERNAL.has(lower)) continue;
    const labels = lower.split(".");
    if (labels.length === 2 && CODE_RECEIVERS.has(labels[0]!)) continue;
    // camelCase receivers (`fooBar.local`) are code.
    if (labels.length === 2 && /[a-z][A-Z]/.test(host.split(".")[0]!)) continue;
    if (/_/.test(host)) continue;
    out.push({
      category: "hostname",
      rule: "internal-host",
      label: "HOST",
      start: m.index,
      end: m.index + host.length,
      confidence: "medium",
      priority: PRIORITY.hostname,
      key: lower,
    });
  }
}

// ---------------------------------------------------------------------------
// Git remotes
// ---------------------------------------------------------------------------

const PUBLIC_FORGES = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "gitea.com",
  "sr.ht",
  "git.sr.ht",
  "dev.azure.com",
  "ssh.dev.azure.com",
  "vs-ssh.visualstudio.com",
  "huggingface.co",
  "gist.github.com",
  "ssh.github.com",
  "altssh.gitlab.com",
  "source.developers.google.com",
  "git-codecommit.us-east-1.amazonaws.com",
]);
const URL_REMOTE_RE =
  /\b(https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:([^@/\s'"`<>]+)@)?([A-Za-z0-9.-]+)(?::\d+)?\/(~?[A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi;
const SCP_REMOTE_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/\/|\d+(?:\/|\b))(~?[A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/g;
const GIT_LINE_CONTEXT_RE =
  /(?:\bremote\b|\borigin\b|\bupstream\b|\bclone\b|\bfetch\b|\bpush\b|\bpull\b|\bsubmodule\b|\burl\s*=|^To\s|^From\s|Fetch URL|Push\s+URL|\bgit\b)/i;

export function detectGitRemotes(text: string, hints: CompiledHints, out: Detection[]): void {
  if (!text.includes("/")) return;
  const emit = (
    host: string,
    hostStart: number,
    owner: string,
    ownerStart: number,
    repoRaw: string,
    repoStart: number,
    user: string | null,
    userStart: number,
  ) => {
    const repo = repoRaw.replace(/\.git$/i, "");
    const ownerTerm = hints.termFor(owner.replace(/^~/, ""));
    const ownerOffset = owner.startsWith("~") ? 1 : 0;
    const hostLower = host.toLowerCase();
    if (!hints.isAllowed(owner)) {
      out.push({
        category: ownerTerm?.category ?? "git_remote",
        rule: "git-remote-owner",
        label: ownerTerm?.label ?? "GIT_OWNER",
        start: ownerStart + ownerOffset,
        end: ownerStart + owner.length,
        confidence: "high",
        priority: PRIORITY.gitRemote,
        key: ownerTerm?.key ?? owner.replace(/^~/, "").toLowerCase(),
        ...(ownerTerm?.persona ? { persona: true } : {}),
      });
    }
    if (repo && !hints.isAllowed(repo) && !hints.isAllowed(`${owner}/${repo}`)) {
      out.push({
        category: "git_remote",
        rule: "git-remote-repo",
        label: "GIT_REPO",
        start: repoStart,
        end: repoStart + repo.length,
        confidence: "high",
        priority: PRIORITY.gitRemote,
        key: `${owner}/${repo}`.toLowerCase(),
      });
    }
    if (
      !PUBLIC_FORGES.has(hostLower) &&
      !/\.(?:github|gitlab|bitbucket)\.(?:com|org|io)$/.test(hostLower) &&
      !hints.isAllowed(host)
    ) {
      out.push({
        category: "hostname",
        rule: "git-remote-host",
        label: "HOST",
        start: hostStart,
        end: hostStart + host.length,
        confidence: "medium",
        priority: PRIORITY.gitRemote,
        key: hostLower,
      });
    }
    if (
      user &&
      !/^(?:git|ssh|x-access-token|oauth2|x-oauth-basic|token)$/i.test(user) &&
      user.length < 40 &&
      !hints.isAllowed(user)
    ) {
      const t = hints.termFor(user);
      out.push({
        category: t?.category ?? "username",
        rule: "git-remote-user",
        label: t?.label ?? "USERNAME",
        start: userStart,
        end: userStart + user.length,
        confidence: "high",
        priority: PRIORITY.gitRemote,
        key: t?.key ?? user.toLowerCase(),
        ...(t?.persona ? { persona: true } : {}),
      });
    }
  };

  if (text.includes("://")) {
    for (const m of text.matchAll(URL_REMOTE_RE)) {
      const scheme = m[1]!.toLowerCase();
      const userinfo = m[2] ?? null;
      const host = m[3]!;
      const owner = m[4]!;
      const repo = m[5]!;
      const hostLower = host.toLowerCase();
      const isForge =
        PUBLIC_FORGES.has(hostLower) || /git(?:hub|lab|ea)|bitbucket|forgejo/.test(hostLower);
      const endsGit = /\.git$/i.test(repo);
      const line = lineAt(text, m.index);
      const lineCtx =
        GIT_LINE_CONTEXT_RE.test(text.slice(line.start, m.index)) ||
        /\((?:fetch|push)\)/.test(text.slice(m.index, line.end));
      const ownerTerm = hints.termFor(owner.replace(/^~/, ""));
      const gitish = endsGit || (scheme !== "http" && scheme !== "https") || (isForge && lineCtx);
      if (!ownerTerm && !gitish) continue;
      if (!isForge && !endsGit && !ownerTerm && !lineCtx) continue;
      // Offsets inside the match.
      let pos = m.index + m[1]!.length + 3;
      let user: string | null = null;
      let userStart = -1;
      if (userinfo) {
        user = userinfo.split(":")[0] ?? null;
        userStart = pos;
        pos += userinfo.length + 1;
      }
      const hostStart = pos;
      const ownerStart = m.index + m[0].length - repo.length - 1 - owner.length;
      const repoStart = m.index + m[0].length - repo.length;
      emit(host, hostStart, owner, ownerStart, repo, repoStart, user, userStart);
    }
  }
  if (text.includes("@")) {
    for (const m of text.matchAll(SCP_REMOTE_RE)) {
      const user = m[1]!;
      const host = m[2]!;
      const owner = m[3]!;
      const repo = m[4]!;
      const hostLower = host.toLowerCase();
      const isGit =
        user.toLowerCase() === "git" || PUBLIC_FORGES.has(hostLower) || /\.git$/i.test(repo);
      if (!isGit) continue;
      const hostStart = m.index + user.length + 1;
      const ownerStart = hostStart + host.length + 1;
      const repoStart = ownerStart + owner.length + 1;
      emit(host, hostStart, owner, ownerStart, repo, repoStart, user, m.index);
    }
  }
}

// ---------------------------------------------------------------------------
// Commit SHAs
// ---------------------------------------------------------------------------

const LONG_SHA_RE = /(?<![0-9A-Za-z_])(?:[0-9a-f]{40}|[0-9A-F]{40})(?![0-9A-Za-z_])/g;
const SHORT_HEX_RE = /(?<![0-9A-Za-z_#/\\-])[0-9a-f]{7,12}(?![0-9A-Za-z_/-])/g;
const GIT_LINE_RE =
  /\b(?:commit|commits|sha|sha1|revision|rev|hash|cherry-pick(?:ed)?|revert(?:ed|s)?|checkout|reset|rebase|fixup!?|squash!?|merge|merged|parent|amend(?:ed)?|bisect|blame|git|HEAD|head is now at|branch|tag(?:ged)?)\b|\[[\w./-]+ (?:\(root-commit\) )?[0-9a-f]{7,12}\]|[0-9a-f]{7,40}\.\.\.?[0-9a-f]{7,40}/i;

function hexMixed(s: string): boolean {
  return /[0-9]/.test(s) && /[a-fA-F]/.test(s);
}

/**
 * @param gitContext the whole string comes from a git command (e.g. `git log` output);
 *   otherwise short SHAs are only taken from lines that mention git concepts.
 */
export function detectShas(text: string, gitContext: boolean, out: Detection[]): void {
  if (!/[0-9a-f]{7}/i.test(text)) return;
  const push = (start: number, value: string) =>
    out.push({
      category: "git_sha",
      rule: value.length === 40 ? "git-sha" : "git-short-sha",
      label: "GIT_SHA",
      start,
      end: start + value.length,
      confidence: "medium",
      priority: PRIORITY.gitSha,
      fakeSha: true,
      key: value.toLowerCase(),
    });
  const longStarts = new Set<number>();
  for (const m of text.matchAll(LONG_SHA_RE)) {
    if (!hexMixed(m[0])) continue;
    longStarts.add(m.index);
    push(m.index, m[0]);
  }
  let lineCache: { start: number; end: number; git: boolean } | null = null;
  for (const m of text.matchAll(SHORT_HEX_RE)) {
    const v = m[0];
    if (!hexMixed(v) || longStarts.has(m.index)) continue;
    // `v1.2.abc1234` / `x.abc1234` are not SHAs; `a..b` ranges are.
    const prev = text[m.index - 1];
    if (prev === "." && text[m.index - 2] !== ".") continue;
    if (
      /^0x/i.test(text.slice(m.index - 2, m.index + 0)) ||
      text.slice(m.index - 2, m.index) === "0x"
    )
      continue;
    if (!gitContext) {
      if (!lineCache || m.index < lineCache.start || m.index > lineCache.end) {
        const l = lineAt(text, m.index);
        lineCache = { ...l, git: GIT_LINE_RE.test(text.slice(l.start, l.end)) };
      }
      if (!lineCache.git) continue;
    }
    push(m.index, v);
  }
}
