#!/usr/bin/env node
/**
 * Publishes a new version of @traces-host/cli to npmjs.
 *
 *   pnpm --filter @traces-host/cli release <patch|minor|major|x.y.z[-pre.n]>
 *        [--dry-run] [--yes] [--tag <dist-tag>] [--otp <code>] [--allow-dirty]
 *
 *   pnpm --filter @traces-host/cli release            # publish the version already in package.json
 *   pnpm --filter @traces-host/cli release patch --dry-run
 *
 * Steps:
 *   1. Preflight: clean git tree, npm login (`npm whoami`), target version not yet on npm and
 *      newer than the `latest` dist-tag (when publishing to `latest`).
 *   2. Bump the version in package.json and src/version.ts (kept in sync, see test/version.test.ts).
 *   3. Lint, typecheck and test the CLI and every workspace package bundled into it, then build.
 *   4. Smoke test: `node dist/index.js --version` must print the new version.
 *   5. `pnpm pack` (rewrites workspace:* specifiers), then inspect the tarball's manifest and files.
 *   6. Confirm, then `npm publish <tarball>`, so exactly the inspected tarball is uploaded.
 *
 * If anything fails before the publish, the version files are restored. --dry-run runs every step
 * with `npm publish --dry-run` and always restores them. After a real publish the bumped files
 * are left in place for you to commit; the script prints the git commands but never runs them.
 *
 * Provenance: package.json sets publishConfig.provenance, which only works in CI with an OIDC
 * token (GitHub Actions `id-token: write`). Outside CI the script passes --provenance=false.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REGISTRY = "https://registry.npmjs.org/";
const PKG_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(PKG_DIR, "../..");
const PKG_JSON = join(PKG_DIR, "package.json");
const VERSION_TS = join(PKG_DIR, "src/version.ts");
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const REQUIRED_FILES = [
  "package/package.json",
  "package/dist/index.js",
  "package/README.md",
  "package/LICENSE",
];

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

/**
 * pnpm exports its own settings as npm_config_* when it runs a package script; npm does not know
 * these keys and warns about each one. Drop just those so npm output stays readable.
 */
const PNPM_ONLY_CONFIG =
  /^npm_config_(npm_globalconfig|recursive|verify_deps_before_run|_jsr_registry)$/i;
const NPM_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !PNPM_ONLY_CONFIG.test(key)),
);

/** Runs a command with inherited stdio; throws on a non-zero exit. */
function run(cmd, args, opts = {}) {
  console.log(dim(`$ ${[cmd, ...args].join(" ")}`));
  const env = cmd === "npm" ? NPM_ENV : process.env;
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: REPO_ROOT, env, ...opts });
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
    env: cmd === "npm" ? NPM_ENV : process.env,
    ...opts,
  });
  if (res.error) throw new ReleaseError(`${cmd} failed to start: ${res.error.message}`);
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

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

/** Replaces exactly one regex match in a file's text; returns the new text. */
function replaceOnce(text, pattern, replacement, file) {
  const matches =
    text.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? [];
  if (matches.length !== 1) {
    throw new ReleaseError(
      `expected exactly one match for ${pattern} in ${file}, found ${matches.length}`,
    );
  }
  return text.replace(pattern, replacement);
}

function confirm(question) {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((done) => {
    rl.on("SIGINT", () => {
      rl.close();
      console.log();
      done(false);
    });
    rl.question(`${question} ${dim("[y/N]")} `, (answer) => {
      rl.close();
      done(/^y(es)?$/i.test(answer.trim()));
    });
  });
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
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (flags.help) {
    const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0];
    console.log(header.replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""));
    return;
  }
  if (positionals.length > 1)
    throw new ReleaseError(`expected at most one version argument, got: ${positionals.join(" ")}`);
  const dryRun = flags["dry-run"];
  const inCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);

  const pkgText = readFileSync(PKG_JSON, "utf8");
  const versionTsText = readFileSync(VERSION_TS, "utf8");
  const pkg = JSON.parse(pkgText);
  const current = pkg.version;
  const next = positionals[0] ? bumpVersion(current, positionals[0]) : current;
  const tag = flags.tag ?? (parseSemver(next).pre.length ? "next" : "latest");

  console.log(
    `${bold(pkg.name)}: ${current} → ${bold(next)}  ${dim(`(dist-tag ${tag}${dryRun ? ", dry run" : ""})`)}`,
  );

  // 1. Preflight -------------------------------------------------------------
  // Every check runs and all problems are reported together, so one run shows everything to fix.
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

  const view = capture("npm", [
    "view",
    pkg.name,
    "dist-tags",
    "versions",
    "--json",
    `--registry=${REGISTRY}`,
  ]);
  let published = [];
  let latest = null;
  if (view.status === 0) {
    const info = JSON.parse(view.stdout);
    published = info.versions ?? [];
    latest = info["dist-tags"]?.latest ?? null;
  } else if (!/E404/.test(view.stderr)) {
    throw new ReleaseError(`npm view ${pkg.name} failed:\n${view.stderr}`);
  }
  console.log(`  registry latest ${latest ?? "(unpublished)"}`);
  if (published.includes(next)) {
    problems.push(
      positionals[0]
        ? `${pkg.name}@${next} is already published; choose another version.`
        : `${pkg.name}@${next} (the version in package.json) is already published.\n` +
            `  Pass the version to release, e.g.: pnpm --filter ${pkg.name} release patch\n` +
            `  (patch → ${bumpVersion(current, "patch")}, minor → ${bumpVersion(current, "minor")}, ` +
            `major → ${bumpVersion(current, "major")}, or an exact version)`,
    );
  } else if (tag === "latest" && latest && compareSemver(next, latest) <= 0) {
    problems.push(`${next} is not newer than the latest published version ${latest}.`);
  }
  if (tag === "latest" && parseSemver(next).pre.length) {
    problems.push(`refusing to tag prerelease ${next} as latest; pass --tag <name>.`);
  }
  if (problems.length) {
    throw new ReleaseError(
      `Cannot release yet (${problems.length} problem${problems.length > 1 ? "s" : ""}):\n\n` +
        problems.map((p) => `• ${p}`).join("\n\n"),
    );
  }

  // 2. Bump -----------------------------------------------------------------
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    writeFileSync(PKG_JSON, pkgText);
    writeFileSync(VERSION_TS, versionTsText);
  };
  let publishedOk = false;
  const tmp = mkdtempSync(join(tmpdir(), "traces-cli-release-"));

  try {
    if (next !== current) {
      step(`Bump version to ${next}`);
      writeFileSync(
        PKG_JSON,
        replaceOnce(pkgText, /^(\s*"version":\s*)"[^"]*"/m, `$1"${next}"`, "package.json"),
      );
      writeFileSync(
        VERSION_TS,
        replaceOnce(
          versionTsText,
          /(export const CLI_VERSION = )"[^"]*"/,
          `$1"${next}"`,
          "src/version.ts",
        ),
      );
      console.log("  updated package.json and src/version.ts");
    }

    // 3. Verify and build ---------------------------------------------------
    step("Lint");
    run("pnpm", ["exec", "biome", "check", "packages/cli"]);

    step("Typecheck and test the CLI and the workspace packages bundled into it");
    run("pnpm", ["exec", "turbo", "run", "typecheck", "test", `--filter=${pkg.name}...`]);

    step("Build");
    run("pnpm", ["--filter", pkg.name, "build"]);

    // 4. Smoke test ---------------------------------------------------------
    step("Smoke test");
    const smoke = capture(process.execPath, [join(PKG_DIR, "dist/index.js"), "--version"]);
    if (smoke.status !== 0 || smoke.stdout !== next) {
      throw new ReleaseError(
        `dist/index.js --version printed "${smoke.stdout}" (exit ${smoke.status}), expected "${next}"\n${smoke.stderr}`,
      );
    }
    console.log(`  traces --version → ${smoke.stdout}`);

    // 5. Pack and inspect ---------------------------------------------------
    step("Pack");
    run("pnpm", ["pack", "--pack-destination", tmp], { cwd: PKG_DIR });
    const tarball = join(tmp, `${pkg.name.replace(/^@/, "").replace("/", "-")}-${next}.tgz`);
    if (!existsSync(tarball)) throw new ReleaseError(`expected tarball not found: ${tarball}`);

    const listing = capture("tar", ["-tzf", tarball]);
    if (listing.status !== 0) throw new ReleaseError(`tar -tzf failed: ${listing.stderr}`);
    const files = listing.stdout.split("\n").filter(Boolean);
    const missing = REQUIRED_FILES.filter((f) => !files.includes(f));
    if (missing.length) throw new ReleaseError(`tarball is missing ${missing.join(", ")}`);

    const packedText = capture("tar", ["-xzOf", tarball, "package/package.json"]).stdout;
    const packed = JSON.parse(packedText);
    if (packed.version !== next) {
      throw new ReleaseError(`packed package.json has version ${packed.version}, expected ${next}`);
    }
    if (packedText.includes("workspace:")) {
      throw new ReleaseError("packed package.json still contains workspace: specifiers");
    }
    const entry = capture("tar", ["-xzOf", tarball, "package/dist/index.js"]).stdout;
    if (!entry.startsWith("#!/usr/bin/env node")) {
      throw new ReleaseError("packed dist/index.js is missing its #!/usr/bin/env node line");
    }
    for (const f of files) console.log(`  ${f.replace(/^package\//, "")}`);
    console.log(dim(`  ${tarball}`));

    // 6. Publish ------------------------------------------------------------
    const publishArgs = [
      "publish",
      tarball,
      `--registry=${REGISTRY}`,
      `--tag=${tag}`,
      "--access=public",
    ];
    if (!inCI) publishArgs.push("--provenance=false");
    if (flags.otp) publishArgs.push(`--otp=${flags.otp}`);
    if (dryRun) publishArgs.push("--dry-run");

    if (!dryRun && !flags.yes) {
      const ok = await confirm(
        `\nPublish ${bold(`${pkg.name}@${next}`)} to ${REGISTRY} with dist-tag ${bold(tag)}?`,
      );
      if (!ok) throw new ReleaseError("aborted; nothing was published.");
    }

    step(dryRun ? "Publish (dry run)" : "Publish");
    run("npm", publishArgs, { cwd: tmp });
    publishedOk = !dryRun;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (!publishedOk && next !== current) {
      restore();
      console.log(dim(`\n  restored package.json and src/version.ts to ${current}`));
    }
  }

  if (dryRun) {
    console.log(green(`\n✔ Dry run complete. ${pkg.name}@${next} is ready to publish.`));
    return;
  }

  console.log(green(`\n✔ Published ${pkg.name}@${next} (dist-tag ${tag}).`));
  console.log(`  https://www.npmjs.com/package/${pkg.name}/v/${next}`);
  if (next !== current) {
    console.log("\nCommit the version bump:");
    console.log(`  git add packages/cli/package.json packages/cli/src/version.ts`);
    console.log(`  git commit -m "Release ${pkg.name} v${next}"`);
    console.log(`  git tag -a cli-v${next} -m "${pkg.name} v${next}"`);
    console.log("  git push --follow-tags");
  }
}

main().catch((err) => {
  if (err instanceof ReleaseError) {
    console.error(red(`\n✖ ${err.message}`));
  } else {
    console.error(err);
  }
  process.exit(1);
});
