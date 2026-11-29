/**
 * Node-only identity hint collection (OS user, home, hostnames, full name, git identities,
 * git remote owners). Node built-ins are imported lazily so the rest of the package stays
 * runtime-agnostic. Nothing collected here ever leaves the machine.
 */
import type { IdentityHints } from "../types.js";

export interface CollectHintsOptions {
  projectRoot?: string | null;
  githubUsername?: string | null;
  deny?: string[];
  allow?: string[];
  /** Override for tests. */
  env?: Record<string, string | undefined>;
  home?: string;
  /** Override for tests: runs a command, resolving stdout (trimmed) or null on failure. */
  run?: (cmd: string, args: string[]) => Promise<string | null>;
  /** Override for tests: process.platform. */
  platform?: string;
  /** Override for tests: OS user info. */
  osUser?: { username: string; homedir: string } | null;
  /** Override for tests: os.hostname(). */
  hostname?: string;
  /** Override for tests: /etc/passwd contents (Linux GECOS lookup). */
  passwd?: string | null;
}

async function defaultRun(cmd: string, args: string[]): Promise<string | null> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: 2000, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          resolve(err ? null : String(stdout).trim() || null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/** Owner of a git remote URL (https, ssh, scp-like). */
export function remoteOwner(url: string): string | null {
  const u = url.trim();
  let m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?[^/]+\/(~?[^/]+)\/[^/]+/i.exec(u);
  if (m) return m[1]!.replace(/^~/, "");
  m = /^(?:[^@\s]+@)?[^:\s/]+:(~?[^/\s]+)\/[^/\s]+$/.exec(u);
  if (m) return m[1]!.replace(/^~/, "");
  return null;
}

function uniq(values: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = v?.trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** Full name from a GECOS field ("Jmarlow Q,,," -> "Jmarlow Q"). */
export function gecosName(passwd: string, username: string): string | null {
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f[0] === username && f[4]) {
      const name = f[4].split(",")[0]!.trim();
      return name || null;
    }
  }
  return null;
}

/** Node-only: OS user, home, hostname, full name, git config identities, remotes. */
export async function collectIdentityHints(opts: CollectHintsOptions = {}): Promise<IdentityHints> {
  const os = await import("node:os");
  const env = opts.env ?? process.env;
  const run = opts.run ?? defaultRun;
  const platform = opts.platform ?? process.platform;
  let osUser: { username: string; homedir: string } | null = null;
  if (opts.osUser !== undefined) osUser = opts.osUser;
  else {
    try {
      const u = os.userInfo();
      osUser = { username: u.username, homedir: u.homedir };
    } catch {
      osUser = null;
    }
  }
  const home = opts.home ?? env.HOME ?? env.USERPROFILE ?? osUser?.homedir ?? os.homedir();

  const usernames = uniq([
    osUser?.username,
    env.USER,
    env.LOGNAME,
    env.USERNAME,
    home ? home.split(/[\\/]/).filter(Boolean).pop() : null,
  ]);
  const homeDirs = uniq([home, osUser?.homedir, env.HOME, env.USERPROFILE]);

  const hostnames: (string | null)[] = [
    opts.hostname ?? os.hostname(),
    env.HOSTNAME ?? null,
    env.COMPUTERNAME ?? null,
  ];
  const fullNames: (string | null)[] = [];
  if (platform === "darwin") {
    const [computer, local, idF] = await Promise.all([
      run("scutil", ["--get", "ComputerName"]),
      run("scutil", ["--get", "LocalHostName"]),
      run("id", ["-F"]),
    ]);
    hostnames.push(computer, local);
    fullNames.push(idF);
  } else if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    let passwd = opts.passwd;
    if (passwd === undefined) {
      try {
        const { readFile } = await import("node:fs/promises");
        passwd = await readFile("/etc/passwd", "utf8");
      } catch {
        passwd = null;
      }
    }
    const user = usernames[0];
    if (passwd && user) fullNames.push(gecosName(passwd, user));
    if (!passwd && user) {
      const ent = await run("getent", ["passwd", user]);
      if (ent) fullNames.push(gecosName(ent, user));
    }
  } else if (platform === "win32") {
    const full = await run("powershell", [
      "-NoProfile",
      "-Command",
      '([adsi]"WinNT://$env:USERDOMAIN/$env:USERNAME,user").FullName',
    ]);
    fullNames.push(full);
  }

  const emails: (string | null)[] = [];
  const gitOwners: (string | null)[] = [];
  const [gName, gEmail, gGithub] = await Promise.all([
    run("git", ["config", "--global", "user.name"]),
    run("git", ["config", "--global", "user.email"]),
    run("git", ["config", "--global", "github.user"]),
  ]);
  fullNames.push(gName);
  emails.push(gEmail);
  let githubUsername = opts.githubUsername ?? gGithub ?? null;
  const root = opts.projectRoot ?? null;
  if (root) {
    const [rName, rEmail, remotes] = await Promise.all([
      run("git", ["-C", root, "config", "user.name"]),
      run("git", ["-C", root, "config", "user.email"]),
      run("git", ["-C", root, "remote", "-v"]),
    ]);
    fullNames.push(rName);
    emails.push(rEmail);
    for (const line of (remotes ?? "").split("\n")) {
      const url = line.split(/\s+/)[1];
      if (url) gitOwners.push(remoteOwner(url));
    }
  }
  // GitHub noreply addresses encode the username: 12345+jmarlow@users.noreply.github.com
  for (const e of emails) {
    const m = e ? /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i.exec(e) : null;
    if (m && !githubUsername) githubUsername = m[1]!;
  }
  // A git user.name that is a single token is usually a handle, not a full name.
  const names = uniq(fullNames);
  const realNames = names.filter((n) => /\s/.test(n));
  for (const n of names) if (!/\s/.test(n)) usernames.push(n);

  const allow = uniq(opts.allow ?? []);
  const allowSet = new Set(allow.map((a) => a.toLowerCase()));
  const keep = (v: string) => !allowSet.has(v.toLowerCase());
  return {
    usernames: uniq(usernames).filter(keep),
    homeDirs: homeDirs.filter(keep),
    hostnames: uniq(hostnames).filter(keep),
    fullNames: realNames.filter(keep),
    emails: uniq(emails).filter(keep),
    gitOwners: uniq(gitOwners).filter(keep),
    githubUsername: githubUsername && keep(githubUsername) ? githubUsername : null,
    projectRoot: root,
    deny: uniq(opts.deny ?? []),
    allow,
  };
}
