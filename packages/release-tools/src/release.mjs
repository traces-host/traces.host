// The release flow of AGENTS.md §5 (docs/plans/BETA_READINESS_PLAN.md A1, I5), run by each published package's
// scripts/release.mjs with an adapter that knows how to check, build and pack that package:
//
//   prepare <bump>   the release PR: bump the version files, move the changelog's Unreleased section, run every
//                    check and `npm publish --dry-run`. Publishes nothing, commits nothing.
//   detect           CI: should this push (or manual run) release? Writes GitHub Actions outputs.
//   pack --dir       CI, unprivileged job: check, build and pack the version in the checkout; write the tarballs
//                    and release.json (their integrity, the commit) to --dir.
//   publish --dir    CI, the job on the protected `release` environment: require GitHub Actions OIDC, publish
//                    exactly the tarballs in --dir with provenance through npm trusted publishing.
//   notes [version]  print a version's changelog section (the GitHub release notes).
//   --local-publish  emergency laptop release: on main == origin/main, bump → pack → commit + tag → publish →
//                    `git push --atomic origin main <tag>`, undoing the commit and tag if nothing got published.
//
// The adapter (see packages/cli/scripts/release.mjs, apps/agent/scripts/release.mjs):
//   name            npm package the version belongs to; tagPrefix  `cli-v`, `code-v`; short  `cli`, `code`
//   workspace       pnpm workspace name; repoRoot; packageJson  holds the version; changelog
//   versionFiles    [{ file, pattern, replacement(version) }] edits that set the version
//   usage           --help text; options  extra parseArgs options (allowed in prepare, pack and --local-publish)
//   packageNames(version)  every npm package of a release, in publish order (the main package last)
//   env()           environment for commands (optional)
//   preflight(ctx)  push to ctx.problems (optional); build(ctx)  checks, build, smoke test
//   pack(ctx, dir)  write and inspect the tarballs in dir; return [{ name, tarball }] in publish order
//   prepareNotes(ctx)  extra lines for the release PR description (optional)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  applyRelease,
  BASE_ENV,
  bold,
  bumpVersion,
  changelogSection,
  commitAndTag,
  createShell,
  dim,
  distTagFor,
  fileAtRevision,
  gitState,
  green,
  integrityOf,
  localPublishProblems,
  MANIFEST,
  manifestProblems,
  npmVersionProblems,
  oidcProblems,
  packedManifest,
  publishedIntegrity,
  pushRelease,
  REGISTRY,
  ReleaseError,
  red,
  registryInfo,
  releaseManifest,
  resolveBase,
  step,
  today,
  undoRelease,
  versionChange,
  versionProblems,
  warn,
} from "./lib.mjs";

const COMMON_OPTIONS = {
  "dry-run": { type: "boolean", default: false },
  yes: { type: "boolean", short: "y", default: false },
  tag: { type: "string" },
  otp: { type: "string" },
  "allow-dirty": { type: "boolean", default: false },
  "local-publish": { type: "boolean", default: false },
  resume: { type: "boolean", default: false },
  dir: { type: "string" },
  base: { type: "string" },
  manual: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

/** Which common flags each mode accepts; the adapter's own options go with prepare, pack and --local-publish. */
const MODE_FLAGS = {
  prepare: ["allow-dirty"],
  pack: ["dir", "allow-dirty"],
  publish: ["dir", "dry-run"],
  detect: ["base", "manual", "dry-run"],
  notes: [],
  "local-publish": ["local-publish", "yes", "tag", "otp", "resume"],
};
const ADAPTER_FLAG_MODES = new Set(["prepare", "pack", "local-publish"]);

/** The usage text shared by every release script; `adapter.usage` goes above it. */
export function commonUsage({ workspace, short, tagPrefix }) {
  const cmd = `pnpm --filter ${workspace} release`;
  return `Release flow (AGENTS.md §5):

  ${cmd} prepare <patch|minor|major|x.y.z[-pre.n]> [--allow-dirty]
      For the release PR, on a branch t3/release-${short}-<version>: bump the version, move the changelog's
      Unreleased section into "## <version> - <date>", run every check, build, pack and \`npm publish --dry-run\`.
      Publishes and commits nothing; restores every file if a step fails.

  CI only (.github/workflows/release-${short === "cli" ? "cli" : "agent"}.yml):
  ${cmd} detect (--base <sha> | --manual) [--dry-run]
      Whether to release the version in the checkout; writes release, version, dist_tag and git_tag to
      $GITHUB_OUTPUT.
  ${cmd} pack --dir <dir>
      Check, build and pack the version in the checkout into <dir>, with ${MANIFEST} (integrity, commit).
  ${cmd} publish --dir <dir> [--dry-run]
      Publish exactly the tarballs in <dir> with provenance through npm trusted publishing. Requires a GitHub
      Actions job with \`id-token: write\` and npm 11.5.1+; never calls \`npm whoami\`. A version already on npm
      with the same tarball is skipped, so a re-run finishes a partial publish.
  ${cmd} notes [version]
      Print a version's changelog section (the GitHub release notes).

  Emergencies only, by the owner:
  ${cmd} --local-publish [<bump>] [--yes] [--tag <dist-tag>] [--otp <code>] [--resume]
      On main with HEAD == origin/main (after a fetch) and \`npm login\`: bump the version and changelog (without
      <bump>, release the version already on main), check, build and pack, commit and tag ${tagPrefix}<version>,
      publish (without provenance), then \`git push --atomic origin main <tag>\`. If publishing fails before any
      package is on npm, the commit and tag are undone. If it stops part-way, they stay unpushed and
      \`--local-publish --resume\` publishes the rest and pushes.

Tags are ${tagPrefix}<version>. Prereleases are published under the dist-tag \`next\`, everything else under
\`latest\`.`;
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

function throwProblems(problems) {
  if (!problems.length) return;
  throw new ReleaseError(
    `Cannot release yet (${problems.length} problem${problems.length > 1 ? "s" : ""}):\n\n` +
      problems.map((p) => `• ${p}`).join("\n\n"),
  );
}

function setOutputs(values) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  for (const line of lines) console.log(`  ${line}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.map((l) => `${l}\n`).join(""));
  }
}

const readVersion = (adapter) => JSON.parse(fs.readFileSync(adapter.packageJson, "utf8")).version;
const rel = (adapter, file) => path.relative(adapter.repoRoot, file) || ".";

function header(ctx, extra = "") {
  const { adapter, current, version, distTag } = ctx;
  const arrow = current && current !== version ? `${current} → ` : "";
  console.log(
    `${bold(adapter.name)}: ${arrow}${bold(version)}  ${dim(`(${ctx.mode}, dist-tag ${distTag}${extra})`)}`,
  );
}

/** Problems with publishing ctx.version from a laptop or a release PR: any of the release's packages on npm. */
function registryProblems(ctx, { skipPublished = false } = {}) {
  const { adapter, sh, version, distTag } = ctx;
  const registry = registryInfo(sh, adapter.name);
  console.log(`  registry ${adapter.name} latest ${registry.latest ?? "(unpublished)"}`);
  const problems = versionProblems({ name: adapter.name, version, distTag, registry });
  ctx.alreadyPublished = new Set();
  for (const name of adapter.packageNames(version)) {
    if (name === adapter.name) continue;
    if (registryInfo(sh, name).versions.includes(version)) ctx.alreadyPublished.add(name);
  }
  if (ctx.alreadyPublished.size) {
    const list = [...ctx.alreadyPublished].map((n) => `${n}@${version}`).join(", ");
    if (skipPublished) console.log(`  resuming: ${list} already on npm`);
    else problems.push(`already published: ${list}.`);
  }
  return problems;
}

/** Runs the adapter's pack into dir and checks what it returns; adds each tarball's integrity. */
async function packInto(ctx, dir) {
  const { adapter, sh, version } = ctx;
  const packed = await adapter.pack(ctx, dir);
  const expected = adapter.packageNames(version);
  const names = packed.map((p) => p.name);
  if (names.join("\n") !== expected.join("\n")) {
    throw new ReleaseError(`pack produced ${names.join(", ")}; expected ${expected.join(", ")}`);
  }
  return packed.map((p) => {
    const manifest = packedManifest(sh, p.tarball);
    if (manifest.name !== p.name || manifest.version !== version) {
      throw new ReleaseError(
        `${p.tarball} holds ${manifest.name}@${manifest.version}, expected ${p.name}@${version}`,
      );
    }
    return { ...p, file: path.basename(p.tarball), integrity: integrityOf(p.tarball) };
  });
}

/**
 * Publishes the tarballs in order and records each name in `published`. A version already on npm with the same
 * integrity is skipped (a re-run after a partial publish); with other contents it stops the release, or with
 * `skipPublished` (laptop --resume, whose rebuilt binaries differ) is skipped with a warning.
 */
async function publishAll(ctx, packages, { provenance, interactive, skipPublished, published }) {
  const { sh, version, distTag, dryRun } = ctx;
  let otp = ctx.flags.otp;
  for (const p of packages) {
    const existing = publishedIntegrity(sh, p.name, version);
    if (existing) {
      if (existing === p.integrity) {
        console.log(`  ${p.name}@${version} is already on npm with this exact tarball; skipped`);
        continue;
      }
      if (skipPublished) {
        warn(`${p.name}@${version} is already on npm from an earlier run; skipped`);
        continue;
      }
      const message = `${p.name}@${version} is already on npm with other contents (npm ${existing}, this build ${p.integrity})`;
      if (dryRun) {
        warn(`${message}; a real publish would stop here`);
        continue;
      }
      throw new ReleaseError(message);
    }
    for (;;) {
      const args = [
        "publish",
        p.tarball,
        `--registry=${REGISTRY}`,
        `--tag=${distTag}`,
        "--access=public",
      ];
      if (provenance === true) args.push("--provenance");
      if (provenance === false) args.push("--provenance=false");
      if (otp) args.push(`--otp=${otp}`);
      if (dryRun) args.push("--dry-run");
      try {
        sh.run("npm", args, { cwd: path.dirname(p.tarball) });
        break;
      } catch (error) {
        if (dryRun) throw error;
        // A publish can fail after the registry accepted it (a timeout on the response).
        if (publishedIntegrity(sh, p.name, version) === p.integrity) break;
        if (!interactive) throw error;
        const answer = await ask(
          red(`\n  Publishing ${p.name} failed.`) +
            " Enter a new one-time password to retry (or press enter to retry without one), or type q to stop: ",
        );
        if (answer === undefined || answer.toLowerCase() === "q") throw error;
        otp = answer || undefined;
      }
    }
    if (!dryRun) published.push(p.name);
  }
}

// ---------------------------------------------------------------- modes

async function prepare(ctx, bump) {
  const { adapter, sh, flags } = ctx;
  ctx.current = readVersion(adapter);
  ctx.version = bumpVersion(ctx.current, bump);
  ctx.distTag = distTagFor(ctx.version);
  ctx.dryRun = true;
  const { version } = ctx;
  if (version === ctx.current) throw new ReleaseError(`the version is already ${version}`);
  header(ctx);

  step("Preflight");
  const problems = ctx.problems;
  const state = gitState(sh);
  console.log(`  git      ${state.branch} @ ${state.commit.slice(0, 12)}`);
  const branch = `t3/release-${adapter.short}-${version}`;
  if (state.branch !== branch) warn(`release PRs use the branch ${branch}`);
  if (state.dirty) {
    const message = `working tree has uncommitted changes:\n${state.dirty.replace(/^/gm, "    ")}`;
    if (flags["allow-dirty"]) warn(message);
    else problems.push(`${message}\n  Commit them first (or pass --allow-dirty).`);
  }
  problems.push(...registryProblems(ctx));
  await adapter.preflight?.(ctx);
  throwProblems(problems);

  step(`Set the version to ${version} and move the changelog's Unreleased section`);
  const release = applyRelease({
    versionFiles: adapter.versionFiles,
    changelog: adapter.changelog,
    version,
    date: today(),
  });
  for (const file of release.files) console.log(`  updated ${rel(adapter, file)}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `traces-${adapter.short}-release-`));
  try {
    await adapter.build(ctx);
    step("Pack");
    const packages = await packInto(ctx, tmp);
    step("Publish (dry run)");
    await publishAll(ctx, packages, { published: [] });
  } catch (error) {
    release.restore();
    console.log(dim(`\n  restored ${release.files.map((f) => rel(adapter, f)).join(", ")}`));
    throw error;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const section = changelogSection(fs.readFileSync(adapter.changelog, "utf8"), version);
  const files = release.files.map((f) => rel(adapter, f));
  console.log(
    green(`\n✔ ${adapter.name}@${version} is prepared. Nothing was published or committed.`),
  );
  console.log(`\nCommit it on ${branch} and open the release PR:`);
  if (state.branch !== branch) console.log(`  git switch -c ${branch}`);
  console.log(`  git add ${files.join(" ")}`);
  console.log(`  git commit -m "Release ${adapter.name} v${version}"`);
  console.log("\nFor the PR description:");
  console.log(`  Changelog (${version}):\n${section.replace(/^/gm, "    ")}`);
  for (const line of (await adapter.prepareNotes?.(ctx)) ?? []) console.log(`  ${line}`);
  console.log(
    "  Minimum versions: say whether MIN_* in .railway/railway.ts should follow once npm's latest shows this\n" +
      "  release (only when older clients are unsafe or incompatible; AGENTS.md §5 step 4).",
  );
  console.log(
    dim(
      `\n  After the owner merges, .github/workflows/release-${adapter.short === "cli" ? "cli" : "agent"}.yml publishes it once the release environment is approved.`,
    ),
  );
}

async function pack(ctx) {
  const { adapter, sh, flags } = ctx;
  if (!flags.dir) throw new ReleaseError("pack needs --dir <dir>");
  ctx.version = readVersion(adapter);
  ctx.distTag = distTagFor(ctx.version);
  header(ctx);

  step("Preflight");
  const state = gitState(sh);
  console.log(`  git      ${state.branch} @ ${state.commit.slice(0, 12)}`);
  if (state.dirty) {
    const message = `working tree has uncommitted changes:\n${state.dirty.replace(/^/gm, "    ")}`;
    if (flags["allow-dirty"]) warn(message);
    else ctx.problems.push(message);
  }
  const dir = path.resolve(flags.dir);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    ctx.problems.push(`${dir} is not empty`);
  }
  await adapter.preflight?.(ctx);
  throwProblems(ctx.problems);

  await adapter.build(ctx);
  step("Pack");
  fs.mkdirSync(dir, { recursive: true });
  const packages = await packInto(ctx, dir);
  const manifest = releaseManifest({
    name: adapter.name,
    version: ctx.version,
    commit: state.commit,
    packages,
  });
  fs.writeFileSync(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(green(`\n✔ Packed ${packages.length} package(s) at ${ctx.version} into ${dir}`));
}

async function publish(ctx) {
  const { adapter, sh, flags } = ctx;
  if (!flags.dir) throw new ReleaseError("publish needs --dir <dir>");
  ctx.version = readVersion(adapter);
  ctx.distTag = distTagFor(ctx.version);
  ctx.dryRun = flags["dry-run"];
  const { version } = ctx;
  header(ctx, ctx.dryRun ? ", dry run" : "");

  step("Preflight");
  const problems = [...oidcProblems(process.env)];
  const npmVersion = sh.capture("npm", ["--version"]).stdout;
  console.log(`  npm      ${npmVersion}`);
  problems.push(...npmVersionProblems(npmVersion));
  const state = gitState(sh);
  console.log(`  git      ${state.commit.slice(0, 12)}`);

  const dir = path.resolve(flags.dir);
  const manifestFile = path.join(dir, MANIFEST);
  if (!fs.existsSync(manifestFile)) throw new ReleaseError(`no ${MANIFEST} in ${dir}`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const names = adapter.packageNames(version);
  problems.push(
    ...manifestProblems(manifest, {
      name: adapter.name,
      version,
      commit: state.commit,
      packageNames: names,
    }),
  );
  throwProblems(problems);

  const packages = manifest.packages.map((p) => {
    const tarball = path.join(dir, p.file);
    if (!fs.existsSync(tarball)) problems.push(`${p.file} is missing from ${dir}`);
    else if (integrityOf(tarball) !== p.integrity) {
      problems.push(`${p.file} doesn't match the integrity recorded when it was packed`);
    } else {
      const packed = packedManifest(sh, tarball);
      if (packed.name !== p.name || packed.version !== version) {
        problems.push(
          `${p.file} holds ${packed.name}@${packed.version}, expected ${p.name}@${version}`,
        );
      }
    }
    return { ...p, tarball };
  });
  const registry = registryInfo(sh, adapter.name);
  console.log(`  registry ${adapter.name} latest ${registry.latest ?? "(unpublished)"}`);
  if (ctx.distTag === "latest" && registry.latest && !registry.versions.includes(version)) {
    problems.push(...versionProblems({ name: adapter.name, version, distTag: "latest", registry }));
  }
  throwProblems(problems);
  for (const p of packages) console.log(`  ${p.name.padEnd(42)} ${dim(p.integrity.slice(0, 22))}…`);

  step(ctx.dryRun ? "Publish (dry run)" : "Publish with provenance");
  await publishAll(ctx, packages, { provenance: true, interactive: false, published: [] });
  setOutputs({ version, dist_tag: ctx.distTag, git_tag: `${adapter.tagPrefix}${version}` });
  console.log(
    green(
      ctx.dryRun
        ? `\n✔ Dry run complete. ${adapter.name}@${version} is ready to publish.`
        : `\n✔ Published ${adapter.name}@${version} (dist-tag ${ctx.distTag}).`,
    ),
  );
}

function detect(ctx) {
  const { adapter, sh, flags } = ctx;
  ctx.version = readVersion(adapter);
  ctx.distTag = distTagFor(ctx.version);
  const { version } = ctx;
  header(ctx);
  let changed;
  if (flags.base !== undefined) {
    const base = resolveBase(sh, flags.base);
    const before = fileAtRevision(sh, base, rel(adapter, adapter.packageJson));
    const change = versionChange(before, fs.readFileSync(adapter.packageJson, "utf8"));
    changed = change.changed;
    console.log(
      `  version  ${change.before ?? "(none)"} at ${base.slice(0, 12)} → ${change.after}${changed ? "" : " (unchanged)"}`,
    );
  } else if (flags.manual) {
    changed = true;
    const ref = process.env.GITHUB_REF ?? `refs/heads/${gitState(sh).branch}`;
    console.log(`  manual run on ${ref}`);
    if (!flags["dry-run"] && ref !== "refs/heads/main") {
      throw new ReleaseError(`a manual release that publishes runs only on main, not ${ref}`);
    }
  } else {
    throw new ReleaseError("detect needs --base <sha> (a push) or --manual");
  }
  const published = registryInfo(sh, adapter.name).versions.includes(version);
  console.log(`  npm      ${adapter.name}@${version} ${published ? "is" : "is not"} published`);
  let release;
  if (flags["dry-run"]) {
    release = true;
    if (published) warn("already on npm: the dry run will report it instead of publishing");
  } else {
    release = changed && !published;
  }
  setOutputs({
    release,
    version,
    dist_tag: ctx.distTag,
    git_tag: `${adapter.tagPrefix}${version}`,
    prerelease: ctx.distTag !== "latest",
  });
}

function notes(ctx, version) {
  const { adapter } = ctx;
  process.stdout.write(
    changelogSection(fs.readFileSync(adapter.changelog, "utf8"), version ?? readVersion(adapter)),
  );
}

async function localPublish(ctx, bump) {
  const { adapter, sh, flags } = ctx;
  const resume = flags.resume;
  if (resume && bump) {
    throw new ReleaseError(
      "--resume publishes the version already committed; drop the version argument",
    );
  }
  ctx.current = readVersion(adapter);
  ctx.version = bump ? bumpVersion(ctx.current, bump) : ctx.current;
  ctx.distTag = flags.tag ?? distTagFor(ctx.version);
  const { version, distTag } = ctx;
  const tag = `${adapter.tagPrefix}${version}`;
  const message = `Release ${adapter.name} v${version}`;
  header(ctx, resume ? ", resume" : "");

  step("Preflight");
  const problems = ctx.problems;
  problems.push(...localPublishProblems(sh, { tag, resume }));
  const whoami = sh.capture("npm", ["whoami", `--registry=${REGISTRY}`]);
  if (whoami.status === 0) console.log(`  npm      logged in as ${whoami.stdout}`);
  else problems.push(`not logged in to npm. Run: npm login --registry=${REGISTRY}`);
  if (resume) {
    if (registryInfo(sh, adapter.name).versions.includes(version)) {
      problems.push(`${adapter.name}@${version} is already published; there is nothing to resume.`);
    }
    registryProblems(ctx, { skipPublished: true });
  } else {
    problems.push(...registryProblems(ctx));
  }
  await adapter.preflight?.(ctx);
  throwProblems(problems);
  warn("laptop releases carry no npm provenance; releases from the CI workflow do");

  const published = [];
  let release;
  let before;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `traces-${adapter.short}-release-`));
  try {
    if (version !== ctx.current) {
      step(`Set the version to ${version} and move the changelog's Unreleased section`);
      release = applyRelease({
        versionFiles: adapter.versionFiles,
        changelog: adapter.changelog,
        version,
        date: today(),
      });
      for (const file of release.files) console.log(`  updated ${rel(adapter, file)}`);
    }
    await adapter.build(ctx);
    step("Pack");
    const packages = await packInto(ctx, tmp);

    if (!resume) {
      step(`Commit and tag ${tag}`);
      if (release) {
        const files = release.files.map((f) => rel(adapter, f));
        before = commitAndTag(sh, { files, message, tag });
      } else {
        before = gitState(sh).commit;
        sh.run("git", ["tag", "-a", tag, "-m", message]);
      }
    }

    if (!flags.yes) {
      const toPublish = packages.filter((p) => !ctx.alreadyPublished?.has(p.name)).length;
      const ok = await confirm(
        `\nPublish ${toPublish} package(s) at ${bold(version)} to ${REGISTRY} with dist-tag ${bold(distTag)}, then push main and ${tag}?`,
      );
      if (!ok) throw new ReleaseError("aborted; nothing was published.");
    }
    step("Publish");
    await publishAll(ctx, packages, {
      provenance: false,
      interactive: true,
      skipPublished: resume,
      published,
    });
  } catch (error) {
    if (!resume && published.length === 0) {
      if (before) {
        undoRelease(sh, { before, tag });
        console.log(dim(`\n  undid the release commit and deleted tag ${tag}`));
      } else if (release) {
        release.restore();
        console.log(dim(`\n  restored ${release.files.map((f) => rel(adapter, f)).join(", ")}`));
      }
    } else {
      console.error(
        red(
          `\n  ${version} is partly published. The release commit and tag ${tag} stay, unpushed.\n` +
            `  Fix the problem, then finish with: pnpm --filter ${adapter.workspace} release --local-publish --resume`,
        ),
      );
    }
    throw error;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  step("Push");
  try {
    pushRelease(sh, { tag });
  } catch (error) {
    throw new ReleaseError(
      `${adapter.name}@${version} is published, but the push failed (${error.message}).\n` +
        `  Push by hand: git push --atomic origin main refs/tags/${tag}`,
    );
  }
  console.log(
    green(`\n✔ Published ${adapter.name}@${version} (dist-tag ${distTag}) and pushed ${tag}.`),
  );
  console.log(`  https://www.npmjs.com/package/${adapter.name}/v/${version}`);
  console.log(
    dim(
      `  Create the GitHub release from the changelog: gh release create ${tag} --notes "$(pnpm --silent --filter ${adapter.workspace} release notes ${version})"`,
    ),
  );
}

// ---------------------------------------------------------------- entry

function checkFlags(mode, flags, adapterOptions) {
  const allowed = new Set([
    "help",
    ...MODE_FLAGS[mode],
    ...(ADAPTER_FLAG_MODES.has(mode) ? Object.keys(adapterOptions) : []),
  ]);
  const given = Object.entries(flags)
    .filter(([key, value]) => value !== undefined && value !== false && !allowed.has(key))
    .map(([key]) => `--${key}`);
  if (given.length) throw new ReleaseError(`${given.join(", ")} can't be used with ${mode}`);
}

export async function main(adapter, argv = process.argv.slice(2)) {
  const adapterOptions = adapter.options ?? {};
  const { values: flags, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { ...COMMON_OPTIONS, ...adapterOptions },
  });
  if (flags.help) {
    console.log(`${adapter.usage}\n\n${commonUsage(adapter)}`);
    return;
  }
  const sh = createShell({ cwd: adapter.repoRoot, env: adapter.env ?? (() => BASE_ENV) });
  const [first, ...rest] = positionals;
  const mode = flags["local-publish"] ? "local-publish" : first;
  if (!mode || !(mode in MODE_FLAGS)) {
    throw new ReleaseError(
      `${first ? `unknown mode "${first}"` : "no mode given"}. Releases go through a release PR:\n` +
        `  pnpm --filter ${adapter.workspace} release prepare <patch|minor|x.y.z>\n` +
        "and CI publishes after the owner merges (AGENTS.md §5). Emergency laptop releases use --local-publish.\n" +
        `See: pnpm --filter ${adapter.workspace} release --help`,
    );
  }
  checkFlags(mode, flags, adapterOptions);
  const ctx = { adapter, flags, sh, mode, problems: [], dryRun: false };
  if (mode === "local-publish") {
    if (positionals.length > 1) throw new ReleaseError(`expected at most one version argument`);
    return localPublish(ctx, first);
  }
  const arity = { prepare: [1, 1], pack: [0, 0], publish: [0, 0], detect: [0, 0], notes: [0, 1] }[
    mode
  ];
  if (rest.length < arity[0] || rest.length > arity[1]) {
    throw new ReleaseError(
      mode === "prepare"
        ? "prepare needs one version argument: patch, minor, major or x.y.z"
        : `unexpected arguments for ${mode}: ${rest.join(" ")}`,
    );
  }
  if (mode === "prepare") return prepare(ctx, rest[0]);
  if (mode === "pack") return pack(ctx);
  if (mode === "publish") return publish(ctx);
  if (mode === "detect") return detect(ctx);
  return notes(ctx, rest[0]);
}

/** Runs `main` and exits 1 with the message on failure; what each package's release.mjs calls. */
export function runRelease(adapter, argv) {
  return main(adapter, argv).catch((err) => {
    if (err instanceof ReleaseError) console.error(red(`\n✖ ${err.message}`));
    else console.error(err);
    process.exit(1);
  });
}
