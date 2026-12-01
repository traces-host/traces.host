#!/usr/bin/env node
/**
 * Builds Traces Code for every platform and publishes it to npmjs as @traces-host/code.
 *
 *   pnpm --filter @traces-host/agent release <patch|minor|major|x.y.z[-pre.n]>
 *        [--dry-run] [--yes] [--tag <dist-tag>] [--otp <code>] [--allow-dirty]
 *        [--from <opencode clone>] [--resume] [--skip-build]
 *
 *   pnpm --filter @traces-host/agent release            # publish the version already in package.json
 *   pnpm --filter @traces-host/agent release patch --dry-run
 *
 * What gets published (see scripts/npm-packages.mjs):
 *   @traces-host/code            the `traces-code` command: a Node launcher (npm/launcher.cjs) that runs the binary
 *   @traces-host/code-<target>   one per platform (12), the compiled binary; optional dependencies of the above
 *
 * Steps:
 *   1. Preflight: clean git tree, npm login, bun installed, the version not yet on npm for any of the 13 packages
 *      and newer than the `latest` dist-tag (when publishing to `latest`).
 *   2. Bump the version in apps/agent/package.json, the agent's single source of its version.
 *   3. Lint and test apps/agent, typecheck and test agent-core and the packages bundled into it.
 *   4. Prepare the upstream tree (scripts/prepare.mjs), install its dependencies with bun, run scripts/check.mjs
 *      (upstream typecheck and the session-schema guard), then build all 12 targets with upstream's
 *      packages/cli/script/build.ts (OPENCODE_VERSION=<version>, OPENCODE_CHANNEL=latest, or next for other tags).
 *   5. Smoke test: this machine's binary must print the new version.
 *   6. Stage and `npm pack` every package, then inspect each tarball (files, version, executable bits).
 *   7. Confirm, then `npm publish` the platform packages and finally @traces-host/code, so the launcher never
 *      points at platform packages that aren't on npm yet.
 *
 * Needs git, Node 22+, pnpm and bun (upstream's version, from its package.json packageManager), on PATH, at
 * ~/.bun/bin/bun or as BUN=/path/to/bun. The upstream tree gets a full `bun install`: symlinked node_modules mirrors
 * from `prepare.mjs --deps` are removed first (they point into another checkout, which bun would write into).
 *
 * If a publish fails part-way (network, an expired one-time password), the script asks for a new password and
 * retries when it can. Otherwise the version bump stays in package.json and
 * `pnpm --filter @traces-host/agent release --resume --skip-build` publishes only the packages still missing, from
 * the existing build. If nothing was published the version file is restored. --dry-run runs every step with
 * `npm publish --dry-run` and always restores it. The script prints the git commands but never runs them.
 *
 * Provenance only works in CI with an OIDC token; outside CI the script passes --provenance=false.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildOutput,
  combinedLicense,
  executableName,
  hostTarget,
  MAIN_PACKAGE,
  mainManifest,
  platformManifest,
  platformPackageName,
  reportsVersion,
  TARGETS,
  tarballName,
} from "./npm-packages.mjs";

const REGISTRY = "https://registry.npmjs.org/";
const AGENT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = path.resolve(AGENT_DIR, "../..");
const UPSTREAM_DIR = path.join(AGENT_DIR, ".upstream");
const CLI_DIR = path.join(UPSTREAM_DIR, "packages/cli");
const PKG_JSON = path.join(AGENT_DIR, "package.json");
const NPM_DIR = path.join(AGENT_DIR, "npm");
const MIRROR_MARKER = ".traces-code-mirror";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

class ReleaseError extends Error {}

// ---------------------------------------------------------------- helpers

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint(1);
const dim = paint(2);
const red = paint(31);
const green = paint(32);
const yellow = paint(33);

function step(title) {
  console.log(`\n${bold(`▸ ${title}`)}`);
}

/** pnpm exports its own settings as npm_config_*, which npm warns about; drop just those for npm. */
const PNPM_ONLY_CONFIG =
  /^npm_config_(npm_globalconfig|recursive|verify_deps_before_run|_jsr_registry)$/i;
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !PNPM_ONLY_CONFIG.test(key)),
);
let commandEnv = BASE_ENV;

/** Runs a command with inherited stdio; throws on a non-zero exit. */
function run(cmd, args, opts = {}) {
  console.log(dim(`$ ${[cmd, ...args].join(" ")}${opts.cwd ? `  (in ${rel(opts.cwd)})` : ""}`));
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    cwd: REPO_ROOT,
    ...opts,
    env: { ...commandEnv, ...opts.env },
  });
  if (res.error) throw new ReleaseError(`${cmd} failed to start: ${res.error.message}`);
  if (res.status !== 0) {
    throw new ReleaseError(
      `${cmd} ${args[0] ?? ""} exited with ${res.signal ?? `code ${res.status}`}`,
    );
  }
}

/** Runs a command and returns { status, stdout, stderr } without throwing. */
function capture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    cwd: REPO_ROOT,
    ...opts,
    env: { ...commandEnv, ...opts.env },
  });
  if (res.error) throw new ReleaseError(`${cmd} failed to start: ${res.error.message}`);
  return {
    status: res.status,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

const rel = (p) => path.relative(REPO_ROOT, p) || ".";
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function parseSemver(v) {
  const m = SEMVER.exec(v);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
}

/** Semver precedence: negative if a < b, 0 if equal, positive if a > b. */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new ReleaseError(`cannot compare versions ${a} and ${b}`);
  for (const k of ["major", "minor", "patch"]) if (pa[k] !== pb[k]) return pa[k] - pb[k];
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length;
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

/** `version` satisfies `^wanted` (both plain MAJOR.MINOR.PATCH; build or prerelease tags on `version` ignored). */
function satisfiesCaret(version, wanted) {
  const v = parseSemver(version.replace(/[-+].*$/, ""));
  const w = parseSemver(wanted);
  if (!v || !w) return false;
  const base = `${v.major}.${v.minor}.${v.patch}`;
  if (w.major > 0) return v.major === w.major && compareSemver(base, wanted) >= 0;
  if (w.minor > 0) return v.major === 0 && v.minor === w.minor && compareSemver(base, wanted) >= 0;
  return base === wanted;
}

function bumpVersion(current, bump) {
  const p = parseSemver(current);
  if (!p) throw new ReleaseError(`package.json version "${current}" is not valid semver`);
  if (bump === "major") return `${p.major + 1}.0.0`;
  if (bump === "minor") return `${p.major}.${p.minor + 1}.0`;
  if (bump === "patch")
    return p.pre.length
      ? `${p.major}.${p.minor}.${p.patch}`
      : `${p.major}.${p.minor}.${p.patch + 1}`;
  const explicit = bump.replace(/^v/, "");
  if (!parseSemver(explicit)) {
    throw new ReleaseError(`"${bump}" is not patch, minor, major or a semver version like 1.2.3`);
  }
  return explicit;
}

function ask(question) {
  if (!process.stdin.isTTY) return Promise.resolve(undefined);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((done) => {
    rl.on("SIGINT", () => {
      rl.close();
      console.log();
      done(undefined);
    });
    rl.question(question, (answer) => {
      rl.close();
      done(answer.trim());
    });
  });
}

async function confirm(question) {
  return /^y(es)?$/i.test((await ask(`${question} ${dim("[y/N]")} `)) ?? "");
}

/** bun from BUN, PATH or its default install location; undefined when missing. */
function findBun() {
  if (process.env.BUN) return process.env.BUN;
  const which = capture(process.platform === "win32" ? "where" : "which", ["bun"]);
  if (which.status === 0 && which.stdout) return which.stdout.split(/\r?\n/)[0];
  const home = path.join(
    os.homedir(),
    ".bun",
    "bin",
    process.platform === "win32" ? "bun.exe" : "bun",
  );
  return fs.existsSync(home) ? home : undefined;
}

/** Published versions and dist-tags of a package; empty when it was never published. */
function registryInfo(name) {
  const view = capture("npm", [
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

function isPublished(name, version) {
  const view = capture("npm", ["view", `${name}@${version}`, "version", `--registry=${REGISTRY}`]);
  return view.status === 0 && view.stdout === version;
}

/** Removes symlinked node_modules mirrors (made by `prepare.mjs --deps`) so `bun install` can't write through them. */
function removeMirrors(dir = UPSTREAM_DIR, depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.name === "node_modules") {
      if (fs.existsSync(path.join(full, MIRROR_MARKER))) {
        // Only symlinks live in a mirror; rmSync removes the links, not what they point to.
        fs.rmSync(full, { recursive: true, force: true });
        console.log(`  removed the node_modules mirror at ${rel(full)}`);
      }
      continue;
    }
    if (!entry.name.startsWith(".")) removeMirrors(full, depth + 1);
  }
}

function listTarball(tarball) {
  const listing = capture("tar", ["-tvzf", tarball]);
  if (listing.status !== 0)
    throw new ReleaseError(`tar -tvzf ${tarball} failed: ${listing.stderr}`);
  return listing.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.trim().split(/\s+/);
      return { mode: fields[0], file: fields[fields.length - 1] };
    });
}

/** Checks a packed tarball's manifest and files; returns its file list. */
function inspectTarball(tarball, { name, version, required, executable }) {
  const entries = listTarball(tarball);
  const files = entries.map((e) => e.file);
  const missing = required.filter((f) => !files.includes(`package/${f}`));
  if (missing.length) throw new ReleaseError(`${name}: tarball is missing ${missing.join(", ")}`);
  const packed = JSON.parse(capture("tar", ["-xzOf", tarball, "package/package.json"]).stdout);
  if (packed.name !== name || packed.version !== version) {
    throw new ReleaseError(
      `${name}: packed package.json is ${packed.name}@${packed.version}, expected ${name}@${version}`,
    );
  }
  if (executable) {
    const entry = entries.find((e) => e.file === `package/${executable}`);
    if (!/^-rwx/.test(entry?.mode ?? "")) {
      throw new ReleaseError(
        `${name}: ${executable} is not executable in the tarball (${entry?.mode})`,
      );
    }
  }
  return files;
}

// ---------------------------------------------------------------- main

async function main() {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      yes: { type: "boolean", short: "y", default: false },
      tag: { type: "string" },
      otp: { type: "string" },
      "allow-dirty": { type: "boolean", default: false },
      from: { type: "string" },
      resume: { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (flags.help) {
    const header = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0];
    console.log(header.replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""));
    return;
  }
  if (positionals.length > 1)
    throw new ReleaseError(`expected at most one version argument, got: ${positionals.join(" ")}`);
  const dryRun = flags["dry-run"];
  const inCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);

  const pkgText = fs.readFileSync(PKG_JSON, "utf8");
  const pkg = JSON.parse(pkgText);
  const current = pkg.version;
  const next = positionals[0] ? bumpVersion(current, positionals[0]) : current;
  const tag = flags.tag ?? (parseSemver(next).pre.length ? "next" : "latest");
  // `latest` and `next` both keep sessions in opencode.db (upstream's database-path.ts), where the traces CLI looks.
  const channel = tag === "latest" ? "latest" : "next";

  console.log(
    `${bold(MAIN_PACKAGE)} (${pkg.name}): ${current} → ${bold(next)}  ${dim(
      `(dist-tag ${tag}, channel ${channel}${dryRun ? ", dry run" : ""})`,
    )}`,
  );

  // 1. Preflight -------------------------------------------------------------
  step("Preflight");
  const problems = [];
  const warn = (msg) => console.log(yellow(`  ! ${msg}`));

  const status = capture("git", ["status", "--porcelain"]);
  if (status.status !== 0) throw new ReleaseError(`git status failed: ${status.stderr}`);
  const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]).stdout;
  const commit = capture("git", ["rev-parse", "--short", "HEAD"]).stdout;
  console.log(`  git      ${branch} @ ${commit}`);
  if (branch !== "main") warn(`not on main; you are releasing from "${branch}"`);
  if (status.stdout) {
    const msg = `working tree has uncommitted changes:\n${status.stdout.replace(/^/gm, "    ")}`;
    if (dryRun || flags["allow-dirty"]) warn(msg);
    else problems.push(`${msg}\n  Commit or stash them first (or pass --allow-dirty).`);
  }

  const whoami = capture("npm", ["whoami", `--registry=${REGISTRY}`]);
  if (whoami.status === 0) {
    console.log(`  npm      logged in as ${whoami.stdout}`);
  } else {
    const msg = `not logged in to npm. Run: npm login --registry=${REGISTRY}`;
    if (dryRun) warn(msg);
    else problems.push(msg);
  }

  const bun = findBun();
  let bunVersion;
  if (bun) {
    bunVersion = capture(bun, ["--version"]).stdout;
    console.log(`  bun      ${bunVersion} (${bun})`);
    commandEnv = {
      ...BASE_ENV,
      BUN: bun,
      PATH: `${path.dirname(bun)}${path.delimiter}${BASE_ENV.PATH ?? ""}`,
    };
  } else if (!flags["skip-build"]) {
    problems.push(
      "bun not found: install it (https://bun.sh), put it on PATH or set BUN=/path/to/bun.",
    );
  }

  const host = hostTarget();
  if (!host)
    problems.push(
      `no build target runs on ${process.platform}-${process.arch}; release from macOS, Linux or Windows on arm64 or x64.`,
    );

  const registry = registryInfo(MAIN_PACKAGE);
  console.log(`  registry ${MAIN_PACKAGE} latest ${registry.latest ?? "(unpublished)"}`);
  if (registry.versions.includes(next)) {
    problems.push(
      positionals[0]
        ? `${MAIN_PACKAGE}@${next} is already published; choose another version.`
        : `${MAIN_PACKAGE}@${next} (the version in apps/agent/package.json) is already published.\n` +
            `  Pass the version to release, e.g.: pnpm --filter ${pkg.name} release patch\n` +
            `  (patch → ${bumpVersion(current, "patch")}, minor → ${bumpVersion(current, "minor")}, ` +
            `major → ${bumpVersion(current, "major")}, or an exact version)`,
    );
  } else if (tag === "latest" && registry.latest && compareSemver(next, registry.latest) <= 0) {
    problems.push(`${next} is not newer than the latest published version ${registry.latest}.`);
  }
  if (tag === "latest" && parseSemver(next).pre.length) {
    problems.push(`refusing to tag prerelease ${next} as latest; pass --tag <name>.`);
  }

  const alreadyPublished = new Set();
  for (const target of TARGETS) {
    const name = platformPackageName(target);
    if (registryInfo(name).versions.includes(next)) alreadyPublished.add(name);
  }
  if (alreadyPublished.size) {
    const list = [...alreadyPublished].map((n) => `${n}@${next}`).join(", ");
    if (flags.resume) console.log(`  resuming: skipping ${list}`);
    else
      problems.push(
        `already published: ${list}.\n  A previous release of ${next} stopped part-way; pass --resume to publish the rest.`,
      );
  } else if (flags.resume) {
    warn(`--resume: none of the platform packages of ${next} are published yet`);
  }

  if (flags["skip-build"]) {
    const stale = TARGETS.filter((t) => {
      const manifest = path.join(CLI_DIR, `dist/cli-${t.suffix}/package.json`);
      if (!fs.existsSync(path.join(CLI_DIR, buildOutput(t))) || !fs.existsSync(manifest))
        return true;
      return JSON.parse(fs.readFileSync(manifest, "utf8")).version !== next;
    });
    if (stale.length)
      problems.push(
        `--skip-build: no ${next} build for ${stale.map((t) => t.suffix).join(", ")} in ${rel(CLI_DIR)}/dist; run without it.`,
      );
    else console.log(`  build    reusing ${rel(CLI_DIR)}/dist (${next})`);
  }

  if (problems.length) {
    throw new ReleaseError(
      `Cannot release yet (${problems.length} problem${problems.length > 1 ? "s" : ""}):\n\n` +
        problems.map((p) => `• ${p}`).join("\n\n"),
    );
  }

  // 2. Bump -----------------------------------------------------------------
  const published = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "traces-code-release-"));
  let ok = false;

  try {
    if (next !== current) {
      step(`Bump version to ${next}`);
      fs.writeFileSync(PKG_JSON, `${JSON.stringify({ ...pkg, version: next }, null, 2)}\n`);
      console.log("  updated apps/agent/package.json");
    }

    // 3. Verify our side ----------------------------------------------------
    step("Lint and test apps/agent");
    run("pnpm", ["exec", "biome", "check", "apps/agent"]);
    run("pnpm", ["--filter", pkg.name, "test"]);

    step("Typecheck and test agent-core and the packages bundled into it");
    run("pnpm", [
      "exec",
      "turbo",
      "run",
      "typecheck",
      "test",
      "--filter=@traces-host/agent-core...",
    ]);

    // 4. Prepare, check and build -------------------------------------------
    if (!flags["skip-build"]) {
      step("Prepare the upstream tree");
      run(process.execPath, [
        path.join(AGENT_DIR, "scripts/prepare.mjs"),
        "--no-deps",
        ...(flags.from ? ["--from", flags.from] : []),
      ]);

      const upstreamPkg = JSON.parse(
        fs.readFileSync(path.join(UPSTREAM_DIR, "package.json"), "utf8"),
      );
      const wanted = upstreamPkg.packageManager?.split("@")[1];
      if (!wanted || !satisfiesCaret(bunVersion, wanted)) {
        // Upstream's build script refuses other versions too (packages/script/src/index.ts).
        throw new ReleaseError(
          `upstream needs bun ^${wanted} (packageManager), found ${bunVersion}`,
        );
      }

      step("Install upstream dependencies");
      removeMirrors();
      run(bun, ["install", "--frozen-lockfile"], { cwd: UPSTREAM_DIR });

      step("Check the upstream tree (typecheck, session schema)");
      run(process.execPath, [path.join(AGENT_DIR, "scripts/check.mjs")]);

      step(`Build ${TARGETS.length} targets`);
      run(bun, ["script/build.ts"], {
        cwd: CLI_DIR,
        env: {
          OPENCODE_VERSION: next,
          OPENCODE_CHANNEL: channel,
          // As upstream's release workflow: cross-compile with checksum-verified runtimes of this bun release.
          ...(/^\d+\.\d+\.\d+$/.test(bunVersion)
            ? { BUN_COMPILE_RELEASE: `bun-v${bunVersion}` }
            : {}),
        },
      });
    }

    for (const target of TARGETS) {
      const binary = path.join(CLI_DIR, buildOutput(target));
      if (!fs.existsSync(binary) || fs.statSync(binary).size === 0)
        throw new ReleaseError(`the build left no binary at ${rel(binary)}`);
      const built = JSON.parse(
        fs.readFileSync(path.join(CLI_DIR, `dist/cli-${target.suffix}/package.json`), "utf8"),
      );
      if (built.version !== next)
        throw new ReleaseError(`${target.suffix} was built as ${built.version}, expected ${next}`);
    }

    // 5. Smoke test ---------------------------------------------------------
    step("Smoke test");
    const hostBinary = path.join(CLI_DIR, buildOutput(host));
    const smoke = capture(hostBinary, ["--version"]);
    if (smoke.status !== 0 || !reportsVersion(smoke.stdout, next)) {
      throw new ReleaseError(
        `${rel(hostBinary)} --version printed "${smoke.stdout}" (exit ${smoke.status}), expected ${next}\n${smoke.stderr}`,
      );
    }
    console.log(`  ${host.suffix}: traces-code --version → ${smoke.stdout}`);

    // 6. Stage, pack and inspect --------------------------------------------
    step("Pack");
    const license = combinedLicense(
      fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8"),
      fs.readFileSync(path.join(UPSTREAM_DIR, "LICENSE"), "utf8"),
    );
    const tarballs = path.join(tmp, "tarballs");
    fs.mkdirSync(tarballs);
    const writeJson = (file, value) =>
      fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    const pack = (dir, name) => {
      run("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", tarballs], {
        cwd: dir,
      });
      const tarball = path.join(tarballs, tarballName(name, next));
      if (!fs.existsSync(tarball)) throw new ReleaseError(`expected tarball not found: ${tarball}`);
      return tarball;
    };

    const packages = [];
    for (const target of TARGETS) {
      const manifest = platformManifest(target, next);
      const dir = path.join(tmp, "stage", target.suffix);
      const exe = executableName(target);
      fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
      fs.copyFileSync(path.join(CLI_DIR, buildOutput(target)), path.join(dir, "bin", exe));
      fs.chmodSync(path.join(dir, "bin", exe), 0o755);
      writeJson(path.join(dir, "package.json"), manifest);
      fs.writeFileSync(
        path.join(dir, "README.md"),
        `# ${manifest.name}\n\n${manifest.description}\n\nThis package holds a compiled binary and is installed automatically as an optional dependency of [\`${MAIN_PACKAGE}\`](https://www.npmjs.com/package/${MAIN_PACKAGE}).\n`,
      );
      fs.writeFileSync(path.join(dir, "LICENSE"), license);
      const tarball = pack(dir, manifest.name);
      inspectTarball(tarball, {
        name: manifest.name,
        version: next,
        required: ["package.json", `bin/${exe}`, "README.md", "LICENSE"],
        executable: target.os === "win32" ? undefined : `bin/${exe}`,
      });
      packages.push({ name: manifest.name, tarball });
    }

    const mainDir = path.join(tmp, "stage", "main");
    fs.mkdirSync(path.join(mainDir, "bin"), { recursive: true });
    fs.copyFileSync(path.join(NPM_DIR, "launcher.cjs"), path.join(mainDir, "bin/traces-code.cjs"));
    fs.chmodSync(path.join(mainDir, "bin/traces-code.cjs"), 0o755);
    fs.copyFileSync(path.join(NPM_DIR, "README.md"), path.join(mainDir, "README.md"));
    fs.copyFileSync(
      path.join(NPM_DIR, "THIRD_PARTY_NOTICES.md"),
      path.join(mainDir, "THIRD_PARTY_NOTICES.md"),
    );
    fs.writeFileSync(path.join(mainDir, "LICENSE"), license);
    writeJson(path.join(mainDir, "package.json"), mainManifest(next));
    const mainTarball = pack(mainDir, MAIN_PACKAGE);
    inspectTarball(mainTarball, {
      name: MAIN_PACKAGE,
      version: next,
      required: [
        "package.json",
        "bin/traces-code.cjs",
        "README.md",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
      ],
      executable: "bin/traces-code.cjs",
    });
    if (
      !capture("tar", ["-xzOf", mainTarball, "package/bin/traces-code.cjs"]).stdout.startsWith(
        "#!/usr/bin/env node",
      )
    )
      throw new ReleaseError("the launcher is missing its #!/usr/bin/env node line");
    packages.push({ name: MAIN_PACKAGE, tarball: mainTarball });

    for (const p of packages) {
      const skip = alreadyPublished.has(p.name) ? dim("  (already published, skipped)") : "";
      console.log(
        `  ${p.name.padEnd(42)} ${megabytes(fs.statSync(p.tarball).size).padStart(9)}${skip}`,
      );
    }

    // 7. Publish ------------------------------------------------------------
    const toPublish = packages.filter((p) => !alreadyPublished.has(p.name));
    if (!dryRun && !flags.yes) {
      const yes = await confirm(
        `\nPublish ${toPublish.length} packages at ${bold(next)} to ${REGISTRY} with dist-tag ${bold(tag)}?`,
      );
      if (!yes) throw new ReleaseError("aborted; nothing was published.");
    }

    step(dryRun ? "Publish (dry run)" : "Publish");
    let otp = flags.otp;
    for (const p of toPublish) {
      for (;;) {
        const args = [
          "publish",
          p.tarball,
          `--registry=${REGISTRY}`,
          `--tag=${tag}`,
          "--access=public",
        ];
        if (!inCI) args.push("--provenance=false");
        if (otp) args.push(`--otp=${otp}`);
        if (dryRun) args.push("--dry-run");
        try {
          run("npm", args, { cwd: tmp });
          break;
        } catch (error) {
          if (dryRun) throw error;
          // A publish can fail after the registry accepted it (a timeout on the response).
          if (isPublished(p.name, next)) break;
          const answer = await ask(
            red(`\n  Publishing ${p.name} failed.`) +
              " Enter a new one-time password to retry (or just press enter to retry without one), or type q to stop: ",
          );
          if (answer === undefined || answer.toLowerCase() === "q") throw error;
          otp = answer || undefined;
        }
      }
      if (!dryRun) published.push(p.name);
    }
    ok = true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (
      next !== current &&
      (dryRun || (!ok && published.length === 0 && alreadyPublished.size === 0))
    ) {
      fs.writeFileSync(PKG_JSON, pkgText);
      console.log(dim(`\n  restored apps/agent/package.json to ${current}`));
    } else if (!ok && (published.length || alreadyPublished.size)) {
      console.error(
        yellow(
          `\n  ${next} is partly published (${published.length} package(s) this run). apps/agent/package.json stays at ${next}.\n` +
            `  Finish with: pnpm --filter ${pkg.name} release --resume --skip-build`,
        ),
      );
    }
  }

  if (dryRun) {
    console.log(green(`\n✔ Dry run complete. ${MAIN_PACKAGE}@${next} is ready to publish.`));
    return;
  }

  console.log(
    green(`\n✔ Published ${MAIN_PACKAGE}@${next} and its platform packages (dist-tag ${tag}).`),
  );
  console.log(`  https://www.npmjs.com/package/${MAIN_PACKAGE}/v/${next}`);
  console.log(`  Install: npm install -g ${MAIN_PACKAGE}${tag === "latest" ? "" : `@${tag}`}`);
  console.log("\nCommit the version and tag the release:");
  if (next !== current) {
    console.log(`  git add apps/agent/package.json`);
    console.log(`  git commit -m "Release ${MAIN_PACKAGE} v${next}"`);
  }
  console.log(`  git tag -a agent-v${next} -m "${MAIN_PACKAGE} v${next}"`);
  console.log("  git push --follow-tags");
  console.log(
    dim(
      "\n  To require this version, raise MIN_AGENT_VERSION in .railway/railway.ts (web and the gateway) and deploy.",
    ),
  );
}

main().catch((err) => {
  if (err instanceof ReleaseError) {
    console.error(red(`\n✖ ${err.message}`));
  } else {
    console.error(err);
  }
  process.exit(1);
});
