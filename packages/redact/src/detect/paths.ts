import { type Detection, lineAt, PRIORITY } from "./common.js";
import type { CompiledHints } from "./hints.js";
import { BOT_EMAILS } from "./pii.js";

/**
 * Paths and infrastructure: home directories of any user, internal hostnames, git
 * remotes and commit SHAs. Project-root and hint-specific paths live in hints.ts.
 */

// ---------------------------------------------------------------------------
// Home paths of any user -> ~
// ---------------------------------------------------------------------------

const SEP = String.raw`(?:\/|\\\/|%2F)`;
const WIN_SEP = String.raw`(?:\\\\|\\|\/)`;
const SLASH = String.raw`(?:\/|\\\/)`;
/** `\\wsl$\<distro>\home\` and `\\wsl.localhost\<distro>\home\` (also JSON-escaped, or with `/`). */
const WSL_UNC = String.raw`(?:\\{2,4}|\/\/)wsl(?:\$|\.localhost)${WIN_SEP}[\w.-]{1,64}${WIN_SEP}home${WIN_SEP}`;
/**
 * Home directories: `/Users/<x>`, `/home/<x>`, `/export/home/<x>`, a WSL distro's
 * `\\wsl$\<distro>\home\<x>` seen from Windows; Windows `C:\Users\<x>` (and
 * `Documents and Settings`), its WSL form `/mnt/c/Users/<x>`, its Git Bash form `/c/Users/<x>`
 * and its Cygwin form `/cygdrive/c/Users/<x>` (docs/plans/PRODUCTION_READINESS_PLAN.md §R18).
 * Group `win` marks the Windows forms, whose folder names can contain spaces (see
 * `windowsUserTail`).
 */
const HOME_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${WSL_UNC}|${SEP}(?:Users|home|export${SEP}home)${SEP}|(?<win>[A-Za-z]:${WIN_SEP}(?:Users|Documents and Settings)${WIN_SEP}|(?:${SLASH}mnt|${SLASH}cygdrive)?${SLASH}[A-Za-z]${SLASH}Users${SLASH}))(?<user>[\p{L}\p{N}][\p{L}\p{N}._-]{0,63})(?![\p{L}\p{N}._-]*[\p{L}\p{N}_-])`,
  "giu",
);

/**
 * More words of a Windows user folder name with spaces (`C:\Users\Jane Doe\…`), up to three,
 * when a path separator, a closing quote or a prompt's `>` follows (`PS C:\Users\Jane Doe> dir`).
 */
const WIN_USER_TAIL_RE = /^(?: [\p{L}\p{N}][\p{L}\p{N}._-]*){1,3}(?=[\\/"'`>])/u;
/** One more word, then the end of the line or a `,`, `;` or `:` (`… is C:\Users\jane doe.`). */
const WIN_USER_WORD_END_RE = /^ ([\p{L}\p{N}][\p{L}\p{N}'’-]*)(?=[ \t]*(?:[,;:.]|\r?\n|\\[nr]|$))/u;
/** Capitalised words after a capitalised folder name in prose (`C:\Users\Jane Doe and then`). */
const WIN_USER_TITLE_RE =
  /^(?: \p{Lu}[\p{Ll}\p{M}'’-]+(?:-\p{Lu}[\p{Ll}\p{M}'’-]+)?){1,2}(?![\p{L}\p{N}_])/u;
/** Capitalised words that start the sentence after a path rather than continue a name. */
const NOT_NAME_TAIL = new Set(
  "i a an the and or but so then and when if to in on at of for with from into is was are be has had have it its this that there these those we you he she they my your our his her their not no yes also now please here again too first instead only".split(
    " ",
  ),
);

/**
 * The rest of a Windows user folder name with spaces after its first word, or "". Terminated
 * forms (a separator, quote or `>` after up to three words) are taken as they are; at the end
 * of a line or before `,;:.` one more word is taken unless it starts a sentence; in running prose
 * only capitalised words after a capitalised first word are (a folder name is at most its own
 * segment, so `C:\Users\jane and then I ran` keeps `and then I ran`).
 */
function windowsUserTail(text: string, end: number, first: string): string {
  if (text[end] !== " ") return "";
  const rest = text.slice(end, end + 200);
  const tail = WIN_USER_TAIL_RE.exec(rest);
  if (tail) return tail[0];
  const word = WIN_USER_WORD_END_RE.exec(rest);
  if (word && !NOT_NAME_TAIL.has(word[1]!.toLowerCase())) return word[0];
  if (!/^\p{Lu}/u.test(first)) return "";
  const title = WIN_USER_TITLE_RE.exec(rest);
  if (!title) return "";
  let out = "";
  for (const w of title[0].split(" ").slice(1)) {
    if (NOT_NAME_TAIL.has(w.toLowerCase())) break;
    out += ` ${w}`;
  }
  return out;
}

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
  "default user",
  "public",
  "all users",
  "<user>",
  "runner",
  "node",
]);

export function detectHomePaths(text: string, hints: CompiledHints, out: Detection[]): void {
  if (!/Users|home|Documents and Settings/i.test(text)) return;
  for (const m of text.matchAll(HOME_RE)) {
    const raw = m.groups!.user!;
    let user = raw.replace(/\.+$/, "");
    let end = m.index + m[0].length - (raw.length - user.length);
    if (m.groups!.win && user === raw && !NON_USER_HOMES.has(user.toLowerCase())) {
      const tail = windowsUserTail(text, end, user);
      user += tail;
      end += tail.length;
    }
    const lower = user.toLowerCase();
    if (NON_USER_HOMES.has(lower)) continue;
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

const WSL_USER_RE =
  /(?<![\p{L}\p{N}_])\/mnt\/([a-z])\/Users\/([\p{L}\p{N}][\p{L}\p{N}._-]{0,63}(?: [\p{L}\p{N}][\p{L}\p{N}._-]*){0,3})(?=\/)/giu;

/**
 * Windows home folders a WSL session reached through `/mnt/<drive>/Users/<x>/…`, as home
 * directories to add to the hints (§R18): the Windows user is the uploader too.
 */
export function wslWindowsHomes(text: string, into: Set<string>): void {
  if (!text.includes("/mnt/")) return;
  for (const m of text.matchAll(WSL_USER_RE)) {
    const user = m[2]!.replace(/\.+$/, "");
    if (NON_USER_HOMES.has(user.toLowerCase())) continue;
    into.add(`/mnt/${m[1]!.toLowerCase()}/Users/${user}`);
  }
}

// ---------------------------------------------------------------------------
// Server and mount roots: /srv/<client>, /opt/<company>, /Volumes/<disk> …
// ---------------------------------------------------------------------------

/**
 * First segments under the server/mount roots that name software, conventions or system
 * volumes rather than a client, company or person. Compared lowercase.
 */
export const PUBLIC_ROOT_SEGMENTS: ReadonlySet<string> = new Set(
  `
  homebrew linuxbrew local conda miniconda miniconda2 miniconda3 anaconda anaconda3 mamba
  micromamba miniforge miniforge3 mambaforge pipx poetry pyenv venv virtualenvs uv python
  python3 ruby node nodejs nvm go golang rust cargo java jdk openjdk graalvm gradle maven
  android android-sdk flutter dart swift intel google microsoft nvidia cuda rocm amd
  docker containerd cni kubernetes k8s puppetlabs chef ansible salt saltstack aws gcloud
  azure x11 bin lib lib64 share etc var tmp cache logs log run include src build pkg tools
  software apps app application applications plugins zsh oh-my-zsh ros splunk elasticsearch
  kibana kafka zookeeper spark hadoop mssql oracle mongodb postgres postgresql mysql mariadb
  redis nginx apache apache2 httpd tomcat jenkins gitlab gitlab-runner sonarqube buildkite
  hostedtoolcache actions-runner circleci teamcity bamboo atlassian jetbrains vscode
  vscode-server code-server cursor-server firefox chrome chromium google-chrome brave
  libreoffice vagrant virtualbox vmware parallels hgfs
  www http https ftp tftp sftp git svn nfs samba smb cifs web site sites public public_html
  html htdocs default localhost vhosts cgi-bin static assets media uploads
  data db database databases backup backups shared share storage store volume volumes vol
  disk disks drive drives ext external internal usb cdrom dvd floppy ramdisk efs ebs nvme
  ssd hdd raid scratch workspace workspaces work home user users models datasets repo repos
  wsl wslg host mnt root system
  macintosh macintosh-hd macintosh-hd-data recovery preboot vm update untitled time-machine-backups
  time-machine googledrive google-drive onedrive dropbox icloud
`
    .split(/\s+/)
    .filter(Boolean),
);

/** `/Volumes/Macintosh HD` → `macintosh-hd` for the allowlist. */
function rootSegmentKey(seg: string): string {
  return seg
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
}

function publicRootSegment(root: string, seg: string): boolean {
  const key = rootSegmentKey(seg);
  if (PUBLIC_ROOT_SEGMENTS.has(key)) return true;
  // WSL and Linux drive letters (/mnt/c), numbered disks (/data/1, /mnt/disk2, /data01).
  if (/^[a-z]$/.test(key) && /^(?:mnt|media)$/i.test(root)) return true;
  if (/^(?:[a-z-]{1,8})?\d{1,3}$/.test(key) && PUBLIC_ROOT_SEGMENTS.has(key.replace(/\d+$/, "")))
    return true;
  if (/^\d{1,3}$/.test(key)) return true;
  // macOS system volumes: "Macintosh HD - Data", "Install macOS Sequoia", "com.apple.…".
  if (/^(?:macintosh-hd\b|install-macos|com\.apple\.|com\.docker\.)/.test(key)) return true;
  // VirtualBox shared folders (/media/sf_name) are named after the host folder: not public.
  return false;
}

const SERVER_ROOT_RE =
  /(?<![A-Za-z0-9_.~-])(?:\/|\\\/)(srv|opt|data|mnt|media|Volumes|var(?:\/|\\\/)www)(?:\/|\\\/)([A-Za-z0-9][A-Za-z0-9._-]{0,63}(?: [A-Za-z0-9-][A-Za-z0-9._-]{0,31}){0,4})(?=\/|\\|$|[\s"'`:,;)\]}>|])/g;

/**
 * The first segment under `/srv`, `/opt`, `/data`, `/mnt`, `/media`, `/Volumes` and
 * `/var/www`, which often names a client, company or person (`/srv/clientco/app`), unless it's
 * on `PUBLIC_ROOT_SEGMENTS` (docs/plans/BETA_READINESS_PLAN.md R8).
 */
export function detectServerRoots(text: string, out: Detection[]): void {
  if (!/\/(?:srv|opt|data|mnt|media|Volumes|var)/.test(text)) return;
  for (const m of text.matchAll(SERVER_ROOT_RE)) {
    const root = m[1]!.replace(/\\/g, "");
    let seg = m[2]!;
    // Names with spaces only on /Volumes, and only when the path continues after them.
    if (seg.includes(" ")) {
      const after = text[m.index + m[0].length];
      if (root !== "Volumes" || (after !== "/" && after !== "\\")) seg = seg.split(" ")[0]!;
    }
    seg = seg.replace(/\.+$/, "");
    const next = text[m.index + m[0].length - m[2]!.length + seg.length];
    // `/media/logo.png`: a file served from a web root, not a directory named after someone.
    if (seg.includes(".") && next !== "/" && next !== "\\") continue;
    if (!seg || publicRootSegment(root.replace(/\/.*/, ""), seg)) continue;
    const start = m.index + m[0].length - m[2]!.length;
    out.push({
      category: "path",
      rule: "server-root",
      label: "PATH",
      start,
      end: start + seg.length,
      key: seg.toLowerCase(),
      confidence: "medium",
      priority: PRIORITY.serverRoot,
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

// ---------------------------------------------------------------------------
// People in git output
// ---------------------------------------------------------------------------

/** A line start: the string start, a newline, or an escaped `\n` inside JSON-ish text. */
const LINE_START = String.raw`(?<=^|\n|\\n)[ \t]*`;
const GIT_TRAILER_RE = new RegExp(
  `${LINE_START}(?:Author|Commit|Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Reported-by|Suggested-by|Helped-by)[ \\t]*:[ \\t]*([^\\n<>:]{1,80}?)[ \\t]*<([^\\s<>]{0,254})>`,
  "gid",
);
/** `git blame`: `abc1234 (Jamie Doakes 2026-11-20 10:00:00 +0000 12) code`. */
const GIT_BLAME_RE = new RegExp(
  `${LINE_START}\\^?[0-9a-f]{7,40}(?: +[^\\s(]+)? +\\(([^\\n()]{1,80}?) +\\d{4}-\\d{2}-\\d{2}(?: \\d{2}:\\d{2}:\\d{2})? +[+-]\\d{4} +\\d+\\)`,
  "gid",
);
/**
 * `git blame --porcelain` and `git cat-file` headers, `git config --list`, and `git shortlog`
 * (default, -s, -e).
 */
const GIT_CONTEXT_NAME_RES = [
  new RegExp(`${LINE_START}(?:author|committer|tagger) ([^\\n<>]{1,80}?)(?: <[^\\n]*)?$`, "gimd"),
  new RegExp(`${LINE_START}user\\.name=([^\\n]{1,80})$`, "gimd"),
  new RegExp(`${LINE_START}([^\\n\\t()<>]{1,80}?) \\(\\d+\\):$`, "gimd"),
  new RegExp(`${LINE_START}\\d+\\t([^\\n<>]{1,80}?)(?: <[^\\s<>]{0,254}>)?$`, "gimd"),
];
const PERSON_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_'’ .,-]*$/u;
const NOT_PEOPLE = new Set(["github", "dependabot", "renovate", "gitlab", "copilot", "unknown"]);

function isBotEmail(email: string): boolean {
  const e = email.toLowerCase();
  return BOT_EMAILS.has(e) || e.includes("[bot]") || /^noreply@/.test(e);
}

function personName(raw: string): string | null {
  const name = raw.trim();
  if (name.length < 2 || !PERSON_NAME_RE.test(name) || !/\p{L}/u.test(name)) return null;
  const lower = name.toLowerCase();
  if (NOT_PEOPLE.has(lower) || lower.includes("[bot]") || /\bbot$/.test(lower)) return null;
  return name;
}

/**
 * Author and committer names in git output (label PERSON): `Author:`/`Commit:` lines and
 * trailers (`Co-authored-by:`, `Signed-off-by:` and the like) always; with `gitContext` also
 * `git blame`, `git shortlog` and `user.name=` forms. Bots (noreply addresses, `[bot]` accounts,
 * GitHub, dependabot) are kept.
 */
export function detectGitPeople(text: string, gitContext: boolean, out: Detection[]): void {
  const push = (raw: string, start: number) => {
    const name = personName(raw);
    if (!name) return;
    const offset = start + raw.indexOf(name);
    out.push({
      category: "person",
      rule: "git-person",
      label: "PERSON",
      start: offset,
      end: offset + name.length,
      confidence: "high",
      priority: PRIORITY.person,
      key: name.toLowerCase(),
    });
  };
  if (/(?:author|commit|-by)[ \t]*:/i.test(text)) {
    for (const m of text.matchAll(GIT_TRAILER_RE)) {
      if (isBotEmail(m[2]!)) continue;
      push(m[1]!, m.indices![1]![0]);
    }
  }
  if (!gitContext) return;
  if (/\(/.test(text)) for (const m of text.matchAll(GIT_BLAME_RE)) push(m[1]!, m.indices![1]![0]);
  for (const re of GIT_CONTEXT_NAME_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) push(m[1]!, m.indices![1]![0]);
  }
}
