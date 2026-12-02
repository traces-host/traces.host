// Building blocks of the release flow (AGENTS.md §5, docs/plans/BETA_READINESS_PLAN.md I5), shared by
// packages/cli/scripts/release.mjs and apps/agent/scripts/release.mjs. Node built-ins only. Everything here is
// either pure or takes the shell it runs commands through, so the tests drive it on fixtures and temp repos.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

export const REGISTRY = "https://registry.npmjs.org/";
/** npm trusted publishing (OIDC) needs npm 11.5.1 or later. */
export const MIN_NPM_FOR_TRUSTED_PUBLISHING = "11.5.1";
export const UNRELEASED = "## Unreleased";
/** The file `pack` writes next to the tarballs and `publish` reads back. */
export const MANIFEST = "release.json";

export class ReleaseError extends Error {}

// ---------------------------------------------------------------- output

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);

export function step(title) {
  console.log(`\n${bold(`▸ ${title}`)}`);
}

export function warn(message) {
  console.log(yellow(`  ! ${message}`));
}

// ---------------------------------------------------------------- shell

/**
 * pnpm exports its own settings as npm_config_* when it runs a package script; npm doesn't know these keys and
 * warns about each one. They're dropped from every child's environment.
 */
const PNPM_ONLY_CONFIG =
  /^npm_config_(npm_globalconfig|recursive|verify_deps_before_run|_jsr_registry)$/i;
export const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !PNPM_ONLY_CONFIG.test(key)),
);

/**
 * `run` inherits stdio and throws on a non-zero exit; `capture` returns { status, stdout, stderr } and never throws
 * on an exit code. Both run in `cwd` unless the call passes another, with `env()` merged under the call's `env`.
 */
export function createShell({ cwd, env = () => BASE_ENV, quiet = false }) {
  const label = (opts) => (opts.cwd && opts.cwd !== cwd ? `  (in ${opts.cwd})` : "");
  function run(cmd, args, opts = {}) {
    if (!quiet) console.log(dim(`$ ${[cmd, ...args].join(" ")}${label(opts)}`));
    const res = spawnSync(cmd, args, {
      stdio: quiet ? "ignore" : "inherit",
      cwd,
      ...opts,
      env: { ...env(), ...opts.env },
    });
    if (res.error) throw new ReleaseError(`${cmd} failed to start: ${res.error.message}`);
    if (res.status !== 0) {
      throw new ReleaseError(
        `${cmd} ${args[0] ?? ""} exited with ${res.signal ?? `code ${res.status}`}`,
      );
    }
  }
  function capture(cmd, args, opts = {}) {
    const res = spawnSync(cmd, args, {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      cwd,
      ...opts,
      env: { ...env(), ...opts.env },
    });
    if (res.error) throw new ReleaseError(`${cmd} failed to start: ${res.error.message}`);
    return {
      status: res.status,
      stdout: (res.stdout ?? "").trim(),
      stderr: (res.stderr ?? "").trim(),
    };
  }
  return { run, capture, cwd };
}

// ---------------------------------------------------------------- versions

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(v) {
  const m = SEMVER.exec(v);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
}

/** Semver precedence: negative if a < b, 0 if equal, positive if a > b. */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new ReleaseError(`cannot compare versions ${a} and ${b}`);
  for (const k of ["major", "minor", "patch"]) if (pa[k] !== pb[k]) return pa[k] - pb[k];
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length; // release > prerelease
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && +x !== +y) return +x - +y;
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** `patch`, `minor`, `major` or an explicit version (`1.2.3`, `v1.2.3-beta.1`) applied to `current`. */
export function bumpVersion(current, bump) {
  const p = parseSemver(current);
  if (!p) throw new ReleaseError(`the current version "${current}" is not valid semver`);
  if (bump === "major") return `${p.major + 1}.0.0`;
  if (bump === "minor") return `${p.major}.${p.minor + 1}.0`;
  if (bump === "patch")
    return p.pre.length
      ? `${p.major}.${p.minor}.${p.patch}`
      : `${p.major}.${p.minor}.${p.patch + 1}`;
  const explicit = String(bump).replace(/^v/, "");
  if (!parseSemver(explicit)) {
    throw new ReleaseError(`"${bump}" is not patch, minor, major or a semver version like 1.2.3`);
  }
  return explicit;
}

/** The npm dist-tag a version is published under: prereleases go to `next`, never to `latest`. */
export const distTagFor = (version) => (parseSemver(version)?.pre.length ? "next" : "latest");

/** Whether the version of a package.json changed between two revisions (`before` is null when the file is new). */
export function versionChange(beforeText, afterText) {
  const before = beforeText == null ? null : (JSON.parse(beforeText).version ?? null);
  const after = JSON.parse(afterText).version ?? null;
  if (!after) throw new ReleaseError("package.json has no version");
  return { changed: before !== after, before, after };
}

// ---------------------------------------------------------------- files

/** Replaces exactly one regex match in `text`; `file` names it in the error. */
export function replaceOnce(text, pattern, replacement, file) {
  const matches =
    text.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? [];
  if (matches.length !== 1) {
    throw new ReleaseError(
      `expected exactly one match for ${pattern} in ${file}, found ${matches.length}`,
    );
  }
  return text.replace(pattern, replacement);
}

/** A package.json `"version": "…"` edit, for `applyRelease`'s `versionFiles`. */
export const packageJsonVersion = (file) => ({
  file,
  pattern: /^(\s*"version":\s*)"[^"]*"/m,
  replacement: (version) => `$1"${version}"`,
});

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const versionHeading = (version) => new RegExp(`^## ${escapeRegExp(version)}(?: - .*)?$`);
const isSectionHeading = (line) => line.startsWith("## ");

/** Lines between a heading at `start` and the next `## ` heading, without blank lines at either end. */
function sectionBody(lines, start) {
  let end = lines.findIndex((line, i) => i > start && isSectionHeading(line));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end);
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  return { body, end };
}

/**
 * Moves the changelog's `## Unreleased` entries into a new `## <version> - <date>` section right below it and
 * leaves `## Unreleased` empty. Refuses when Unreleased is empty or the version already has a section.
 */
export function releaseChangelog(text, version, date) {
  if (!parseSemver(version)) throw new ReleaseError(`"${version}" is not a semver version`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ReleaseError(`"${date}" is not YYYY-MM-DD`);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const starts = lines.flatMap((line, i) => (line.trimEnd() === UNRELEASED ? [i] : []));
  if (starts.length !== 1) {
    throw new ReleaseError(
      `the changelog needs exactly one "${UNRELEASED}" heading, found ${starts.length}`,
    );
  }
  if (lines.some((line) => versionHeading(version).test(line.trimEnd()))) {
    throw new ReleaseError(`the changelog already has a section for ${version}`);
  }
  const start = starts[0];
  const { body, end } = sectionBody(lines, start);
  if (!body.some((line) => line.trim())) {
    throw new ReleaseError(
      `"${UNRELEASED}" in the changelog is empty: add the user-visible changes before releasing`,
    );
  }
  const rest = lines.slice(end);
  while (rest.length && !rest[rest.length - 1].trim()) rest.pop();
  const out = [
    ...lines.slice(0, start),
    UNRELEASED,
    "",
    `## ${version} - ${date}`,
    "",
    ...body,
    ...(rest.length ? ["", ...rest] : []),
  ];
  return `${out.join("\n")}\n`;
}

/** The entries of `## <version>` (with or without a date), for the GitHub release notes. */
export function changelogSection(text, version) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => versionHeading(version).test(line.trimEnd()));
  if (start === -1) throw new ReleaseError(`the changelog has no section for ${version}`);
  const { body } = sectionBody(lines, start);
  if (!body.length) throw new ReleaseError(`the changelog section for ${version} is empty`);
  return `${body.join("\n")}\n`;
}

/** Today in UTC as YYYY-MM-DD, the date a changelog section gets. */
export const today = (now = new Date()) => now.toISOString().slice(0, 10);

/**
 * Writes `version` into every version file and moves the changelog's Unreleased section. Returns `restore()`, which
 * puts every file back as it was; nothing is written when any edit would fail.
 */
export function applyRelease({ versionFiles, changelog, version, date }) {
  const originals = new Map();
  const edits = new Map();
  for (const { file, pattern, replacement } of versionFiles) {
    const text = edits.get(file) ?? fs.readFileSync(file, "utf8");
    if (!originals.has(file)) originals.set(file, text);
    edits.set(file, replaceOnce(text, pattern, replacement(version), file));
  }
  if (changelog) {
    const text = fs.readFileSync(changelog, "utf8");
    originals.set(changelog, text);
    edits.set(changelog, releaseChangelog(text, version, date));
  }
  for (const [file, text] of edits) fs.writeFileSync(file, text);
  let restored = false;
  return {
    files: [...edits.keys()],
    restore() {
      if (restored) return;
      restored = true;
      for (const [file, text] of originals) fs.writeFileSync(file, text);
    },
  };
}

// ---------------------------------------------------------------- tarballs and npm

/** npm's `dist.integrity` for a tarball: sha512 over its bytes, base64. */
export const integrityOf = (file) =>
  `sha512-${createHash("sha512").update(fs.readFileSync(file)).digest("base64")}`;

/** The package.json inside an npm tarball. */
export function packedManifest(sh, tarball) {
  const out = sh.capture("tar", ["-xzOf", tarball, "package/package.json"]);
  if (out.status !== 0) throw new ReleaseError(`cannot read package.json from ${tarball}`);
  return JSON.parse(out.stdout);
}

/** Published versions and dist-tags of a package; empty when it was never published. */
export function registryInfo(sh, name) {
  const view = sh.capture("npm", [
    "view",
    name,
    "dist-tags",
    "versions",
    "--json",
    `--registry=${REGISTRY}`,
  ]);
  if (view.status !== 0) {
    if (/E404/.test(view.stderr)) return { versions: [], latest: null };
    throw new ReleaseError(`npm view ${name} failed:\n${view.stderr}`);
  }
  const info = JSON.parse(view.stdout);
  const versions = Array.isArray(info.versions) ? info.versions : [info.versions].filter(Boolean);
  return { versions, latest: info["dist-tags"]?.latest ?? null };
}

/** The integrity npm has for name@version, or null when that version isn't published. */
export function publishedIntegrity(sh, name, version) {
  const view = sh.capture("npm", [
    "view",
    `${name}@${version}`,
    "dist.integrity",
    `--registry=${REGISTRY}`,
  ]);
  if (view.status !== 0) {
    if (/E404/.test(view.stderr)) return null;
    throw new ReleaseError(`npm view ${name}@${version} failed:\n${view.stderr}`);
  }
  return view.stdout || null;
}

/**
 * Problems with publishing `version` of `name`: already published, not newer than `latest`, or a prerelease
 * headed for `latest`.
 */
export function versionProblems({ name, version, distTag, registry }) {
  const problems = [];
  if (registry.versions.includes(version)) {
    problems.push(`${name}@${version} is already published; choose another version.`);
  } else if (
    distTag === "latest" &&
    registry.latest &&
    compareSemver(version, registry.latest) <= 0
  ) {
    problems.push(`${version} is not newer than the latest published version ${registry.latest}.`);
  }
  if (distTag === "latest" && parseSemver(version)?.pre.length) {
    problems.push(`refusing to tag prerelease ${version} as latest.`);
  }
  return problems;
}

/**
 * Why this environment can't publish through npm trusted publishing: it must be a GitHub Actions job that can
 * request an OIDC token (`permissions: id-token: write`).
 */
export function oidcProblems(env) {
  const problems = [];
  if (env.GITHUB_ACTIONS !== "true") {
    problems.push(
      "publish runs only in the GitHub Actions release workflow. For an emergency laptop release use --local-publish.",
    );
  } else if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    problems.push(
      "no GitHub Actions OIDC token: the job needs `permissions: id-token: write` for npm trusted publishing.",
    );
  }
  return problems;
}

/** Problems with the npm on PATH for trusted publishing. */
export function npmVersionProblems(npmVersion) {
  const v = parseSemver(npmVersion ?? "");
  if (!v) return [`cannot tell the npm version ("${npmVersion}")`];
  if (compareSemver(npmVersion, MIN_NPM_FOR_TRUSTED_PUBLISHING) < 0) {
    return [
      `npm ${npmVersion} can't use trusted publishing; it needs npm ${MIN_NPM_FOR_TRUSTED_PUBLISHING} or later.`,
    ];
  }
  return [];
}

/**
 * The manifest `pack` writes: what was built, from which commit, and each tarball's integrity in publish order.
 * `publish` refuses tarballs that don't match it.
 */
export function releaseManifest({ name, version, commit, packages }) {
  return {
    schema: 1,
    name,
    version,
    distTag: distTagFor(version),
    commit,
    packages: packages.map((p) => ({
      name: p.name,
      file: p.file,
      integrity: p.integrity,
    })),
  };
}

/**
 * Checks a manifest read back by `publish` against the checkout and the expected package names; returns the problems.
 */
export function manifestProblems(manifest, { name, version, commit, packageNames }) {
  const problems = [];
  if (manifest?.schema !== 1) return [`unknown ${MANIFEST} schema ${manifest?.schema}`];
  if (manifest.name !== name) problems.push(`${MANIFEST} is for ${manifest.name}, not ${name}`);
  if (manifest.version !== version) {
    problems.push(`${MANIFEST} is for version ${manifest.version}, the checkout has ${version}`);
  }
  if (manifest.commit !== commit) {
    problems.push(`${MANIFEST} was built from ${manifest.commit}, the checkout is ${commit}`);
  }
  if (manifest.distTag !== distTagFor(version)) {
    problems.push(`${MANIFEST} has dist-tag ${manifest.distTag}, expected ${distTagFor(version)}`);
  }
  const names = (manifest.packages ?? []).map((p) => p.name);
  if (names.join("\n") !== packageNames.join("\n")) {
    problems.push(
      `${MANIFEST} lists ${names.join(", ") || "no packages"}; expected ${packageNames.join(", ")} in that order`,
    );
  }
  for (const p of manifest.packages ?? []) {
    if (typeof p.file !== "string" || p.file.includes("/") || p.file.includes("\\")) {
      problems.push(`${MANIFEST}: bad file name for ${p.name}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- git

export const git = (sh, args, opts) => sh.capture("git", args, opts);

export function gitOrThrow(sh, args) {
  const res = git(sh, args);
  if (res.status !== 0) throw new ReleaseError(`git ${args.join(" ")} failed:\n${res.stderr}`);
  return res.stdout;
}

/** Branch, short commit, full commit and `git status --porcelain` of the checkout. */
export function gitState(sh) {
  const status = git(sh, ["status", "--porcelain"]);
  if (status.status !== 0) throw new ReleaseError(`git status failed: ${status.stderr}`);
  return {
    branch: gitOrThrow(sh, ["rev-parse", "--abbrev-ref", "HEAD"]),
    commit: gitOrThrow(sh, ["rev-parse", "HEAD"]),
    dirty: status.stdout,
  };
}

/**
 * A file's content at a revision, or null when it didn't exist there. Throws when the revision itself is unknown.
 */
export function fileAtRevision(sh, rev, file) {
  if (git(sh, ["cat-file", "-e", `${rev}^{commit}`]).status !== 0) {
    throw new ReleaseError(`unknown revision ${rev}`);
  }
  const res = git(sh, ["show", `${rev}:${file}`]);
  return res.status === 0 ? res.stdout : null;
}

/** The revision a push started from: `before` unless it's missing or all zeros (new branch), else HEAD's parent. */
export function resolveBase(sh, before) {
  if (
    before &&
    !/^0+$/.test(before) &&
    git(sh, ["cat-file", "-e", `${before}^{commit}`]).status === 0
  ) {
    return before;
  }
  if (git(sh, ["cat-file", "-e", "HEAD^{commit}"]).status === 0) {
    const parent = git(sh, ["rev-parse", "HEAD^"]);
    if (parent.status === 0) return parent.stdout;
  }
  throw new ReleaseError(
    `cannot find the commit before this push (${before || "none given"}); check out with fetch-depth: 0`,
  );
}

/**
 * Preconditions of an emergency laptop release: on `main`, a clean tree and, after fetching, HEAD == origin/main.
 * With `resume`, HEAD must instead be the unpushed release commit (tagged `tag`) right on top of origin/main.
 */
export function localPublishProblems(sh, { remote = "origin", tag, resume = false } = {}) {
  const problems = [];
  const { branch, commit, dirty } = gitState(sh);
  if (branch !== "main")
    problems.push(`--local-publish runs only on main; you are on "${branch}".`);
  if (dirty) {
    problems.push(
      `working tree has uncommitted changes:\n${dirty.replace(/^/gm, "    ")}\n  Commit them or move them aside first.`,
    );
  }
  const fetch = git(sh, ["fetch", "--quiet", remote, "main"]);
  if (fetch.status !== 0) {
    problems.push(`git fetch ${remote} main failed:\n${fetch.stderr}`);
    return problems;
  }
  const upstream = git(sh, ["rev-parse", `${remote}/main`]).stdout;
  if (!resume) {
    if (commit !== upstream) {
      problems.push(
        `HEAD (${commit.slice(0, 12)}) is not ${remote}/main (${upstream.slice(0, 12)}); pull or push first.`,
      );
    }
    if (tag && git(sh, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]).status === 0) {
      problems.push(`tag ${tag} already exists locally.`);
    }
    return problems;
  }
  const parent = git(sh, ["rev-parse", "HEAD^"]).stdout;
  if (parent !== upstream) {
    problems.push(
      `--resume expects HEAD to be the unpushed release commit right on top of ${remote}/main.`,
    );
  }
  const tagged = git(sh, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  if (tagged.status !== 0 || tagged.stdout !== commit) {
    problems.push(`--resume expects tag ${tag} on HEAD.`);
  }
  return problems;
}

/** Commits `files` and creates the annotated release tag; returns the commit it started from, for `undoRelease`. */
export function commitAndTag(sh, { files, message, tag }) {
  const before = gitOrThrow(sh, ["rev-parse", "HEAD"]);
  sh.run("git", ["add", "--", ...files]);
  sh.run("git", ["commit", "--quiet", "-m", message, "--", ...files]);
  sh.run("git", ["tag", "-a", tag, "-m", message]);
  return before;
}

/** Deletes the tag and moves main back to `before`, restoring the files the release commit changed. */
export function undoRelease(sh, { before, tag }) {
  git(sh, ["tag", "-d", tag]);
  sh.run("git", ["reset", "--quiet", "--keep", before]);
}

/** Pushes main and the tag in one atomic push: both land or neither does. */
export function pushRelease(sh, { remote = "origin", tag }) {
  sh.run("git", ["push", "--atomic", remote, "main", `refs/tags/${tag}`]);
}
