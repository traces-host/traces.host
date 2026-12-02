#!/usr/bin/env node
/**
 * Releases Traces Code to npmjs as @traces-host/code through the flow in AGENTS.md §5
 * (packages/release-tools/src/release.mjs).
 *
 *   pnpm --filter @traces-host/agent release prepare patch     # the release PR
 *   pnpm --filter @traces-host/agent release --help
 *
 * What gets published (see scripts/npm-packages.mjs):
 *   @traces-host/code            the `traces-code` command: a Node launcher (npm/launcher.cjs) that runs the binary
 *   @traces-host/code-<target>   one per platform (12), the compiled binary; optional dependencies of the above
 *
 * What this package adds to the shared flow:
 *   versions  apps/agent/package.json, the agent's single source of its version; changelog apps/agent/CHANGELOG.md
 *   checks    biome and tests for apps/agent; typecheck and test agent-core and the packages bundled into it
 *   build     prepare the upstream tree (scripts/prepare.mjs), install its dependencies with bun, run
 *             scripts/check.mjs (upstream typecheck and the session-schema guard), then build all 12 targets with
 *             upstream's packages/cli/script/build.ts (OPENCODE_VERSION=<version>, OPENCODE_CHANNEL=latest, or next
 *             for other dist-tags). Smoke test: this machine's binary must print the new version.
 *   pack      stage and `npm pack` every package, then inspect each tarball (files, version, executable bits).
 *             Platform packages are published before @traces-host/code, so the launcher never points at platform
 *             packages that aren't on npm yet.
 *
 * Options for prepare, pack and --local-publish:
 *   --from <clone>   fetch the pinned upstream commit from a local OpenCode clone
 *   --skip-build     reuse an existing build of this version in .upstream/packages/cli/dist
 *
 * Needs git, Node 22+, pnpm and bun (upstream's version, from its package.json packageManager), on PATH, at
 * ~/.bun/bin/bun or as BUN=/path/to/bun. The upstream tree gets a full `bun install`: symlinked node_modules mirrors
 * from `prepare.mjs --deps` are removed first (they point into another checkout, which bun would write into).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_ENV,
  compareSemver,
  packageJsonVersion,
  parseSemver,
  ReleaseError,
  step,
} from "../../../packages/release-tools/src/lib.mjs";
import { runRelease } from "../../../packages/release-tools/src/release.mjs";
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

const AGENT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = path.resolve(AGENT_DIR, "../..");
const UPSTREAM_DIR = path.join(AGENT_DIR, ".upstream");
const CLI_DIR = path.join(UPSTREAM_DIR, "packages/cli");
const PKG_JSON = path.join(AGENT_DIR, "package.json");
const NPM_DIR = path.join(AGENT_DIR, "npm");
const MIRROR_MARKER = ".traces-code-mirror";

const usage = fs
  .readFileSync(fileURLToPath(import.meta.url), "utf8")
  .split("*/")[0]
  .replace(/^#!.*\n\/\*\*\n/, "")
  .replace(/^ \* ?/gm, "")
  .trimEnd();

const rel = (p) => path.relative(REPO_ROOT, p) || ".";
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
let commandEnv = BASE_ENV;
let bun;
let bunVersion;

/** `version` satisfies `^wanted` (both plain MAJOR.MINOR.PATCH; build or prerelease tags on `version` ignored). */
export function satisfiesCaret(version, wanted) {
  const v = parseSemver(version.replace(/[-+].*$/, ""));
  const w = parseSemver(wanted);
  if (!v || !w) return false;
  const base = `${v.major}.${v.minor}.${v.patch}`;
  if (w.major > 0) return v.major === w.major && compareSemver(base, wanted) >= 0;
  if (w.minor > 0) return v.major === 0 && v.minor === w.minor && compareSemver(base, wanted) >= 0;
  return base === wanted;
}

/** bun from BUN, PATH or its default install location; undefined when missing. */
function findBun(sh) {
  if (process.env.BUN) return process.env.BUN;
  const which = sh.capture(process.platform === "win32" ? "where" : "which", ["bun"]);
  if (which.status === 0 && which.stdout) return which.stdout.split(/\r?\n/)[0];
  const home = path.join(
    os.homedir(),
    ".bun",
    "bin",
    process.platform === "win32" ? "bun.exe" : "bun",
  );
  return fs.existsSync(home) ? home : undefined;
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

function listTarball(sh, tarball) {
  const listing = sh.capture("tar", ["-tvzf", tarball]);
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
function inspectTarball(sh, tarball, { name, version, required, executable }) {
  const entries = listTarball(sh, tarball);
  const files = entries.map((e) => e.file);
  const missing = required.filter((f) => !files.includes(`package/${f}`));
  if (missing.length) throw new ReleaseError(`${name}: tarball is missing ${missing.join(", ")}`);
  const packed = JSON.parse(sh.capture("tar", ["-xzOf", tarball, "package/package.json"]).stdout);
  if (packed.name !== name || packed.version !== version) {
    throw new ReleaseError(
      `${name}: packed package.json is ${packed.name}@${packed.version}, expected ${name}@${version}`,
    );
  }
  if (packed.publishConfig?.provenance !== true) {
    throw new ReleaseError(`${name}: packed package.json must set publishConfig.provenance: true`);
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

/** The OpenCode channel a build reports: `latest` for the latest dist-tag, `next` otherwise. */
const channelFor = (distTag) => (distTag === "latest" ? "latest" : "next");

export const adapter = {
  name: MAIN_PACKAGE,
  workspace: "@traces-host/agent",
  short: "code",
  tagPrefix: "code-v",
  repoRoot: REPO_ROOT,
  packageJson: PKG_JSON,
  changelog: path.join(AGENT_DIR, "CHANGELOG.md"),
  versionFiles: [packageJsonVersion(PKG_JSON)],
  usage,
  options: {
    from: { type: "string" },
    "skip-build": { type: "boolean", default: false },
  },
  env: () => commandEnv,
  packageNames: () => [...TARGETS.map(platformPackageName), MAIN_PACKAGE],

  preflight({ sh, flags, version, problems }) {
    bun = findBun(sh);
    if (bun) {
      bunVersion = sh.capture(bun, ["--version"]).stdout;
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

    if (!hostTarget()) {
      problems.push(
        `no build target runs on ${process.platform}-${process.arch}; release from macOS, Linux or Windows on arm64 or x64.`,
      );
    }

    // In prepare and --local-publish the version files are bumped after the preflight, so a reused build must
    // already carry the new version.
    if (flags["skip-build"]) {
      const stale = TARGETS.filter((t) => {
        const manifest = path.join(CLI_DIR, `dist/cli-${t.suffix}/package.json`);
        if (!fs.existsSync(path.join(CLI_DIR, buildOutput(t))) || !fs.existsSync(manifest))
          return true;
        return JSON.parse(fs.readFileSync(manifest, "utf8")).version !== version;
      });
      if (stale.length)
        problems.push(
          `--skip-build: no ${version} build for ${stale.map((t) => t.suffix).join(", ")} in ${rel(CLI_DIR)}/dist; run without it.`,
        );
      else console.log(`  build    reusing ${rel(CLI_DIR)}/dist (${version})`);
    }
  },

  build({ sh, flags, version, distTag }) {
    step("Lint and test apps/agent");
    sh.run("pnpm", ["exec", "biome", "check", "apps/agent"]);
    sh.run("pnpm", ["--filter", "@traces-host/agent", "test"]);

    step("Typecheck and test agent-core and the packages bundled into it");
    sh.run("pnpm", [
      "exec",
      "turbo",
      "run",
      "typecheck",
      "test",
      "--filter=@traces-host/agent-core...",
    ]);

    if (!flags["skip-build"]) {
      step("Prepare the upstream tree");
      sh.run(process.execPath, [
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
      sh.run(bun, ["install", "--frozen-lockfile"], { cwd: UPSTREAM_DIR });

      step("Check the upstream tree (typecheck, session schema)");
      sh.run(process.execPath, [path.join(AGENT_DIR, "scripts/check.mjs")]);

      step(`Build ${TARGETS.length} targets`);
      sh.run(bun, ["script/build.ts"], {
        cwd: CLI_DIR,
        env: {
          OPENCODE_VERSION: version,
          // `latest` and `next` both keep sessions in opencode.db (upstream's database-path.ts), where the traces
          // CLI looks.
          OPENCODE_CHANNEL: channelFor(distTag),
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
      if (built.version !== version)
        throw new ReleaseError(
          `${target.suffix} was built as ${built.version}, expected ${version}`,
        );
    }

    step("Smoke test");
    const host = hostTarget();
    const hostBinary = path.join(CLI_DIR, buildOutput(host));
    const smoke = sh.capture(hostBinary, ["--version"]);
    if (smoke.status !== 0 || !reportsVersion(smoke.stdout, version)) {
      throw new ReleaseError(
        `${rel(hostBinary)} --version printed "${smoke.stdout}" (exit ${smoke.status}), expected ${version}\n${smoke.stderr}`,
      );
    }
    console.log(`  ${host.suffix}: traces-code --version → ${smoke.stdout}`);
  },

  pack({ sh, version }, dir) {
    const license = combinedLicense(
      fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8"),
      fs.readFileSync(path.join(UPSTREAM_DIR, "LICENSE"), "utf8"),
    );
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "traces-code-stage-"));
    const writeJson = (file, value) =>
      fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    const pack = (stage, name) => {
      sh.run("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", dir], {
        cwd: stage,
      });
      const tarball = path.join(dir, tarballName(name, version));
      if (!fs.existsSync(tarball)) throw new ReleaseError(`expected tarball not found: ${tarball}`);
      return tarball;
    };

    try {
      const packages = [];
      for (const target of TARGETS) {
        const manifest = platformManifest(target, version);
        const stage = path.join(stageRoot, target.suffix);
        const exe = executableName(target);
        fs.mkdirSync(path.join(stage, "bin"), { recursive: true });
        fs.copyFileSync(path.join(CLI_DIR, buildOutput(target)), path.join(stage, "bin", exe));
        fs.chmodSync(path.join(stage, "bin", exe), 0o755);
        writeJson(path.join(stage, "package.json"), manifest);
        fs.writeFileSync(
          path.join(stage, "README.md"),
          `# ${manifest.name}\n\n${manifest.description}\n\nThis package holds a compiled binary and is installed automatically as an optional dependency of [\`${MAIN_PACKAGE}\`](https://www.npmjs.com/package/${MAIN_PACKAGE}).\n`,
        );
        fs.writeFileSync(path.join(stage, "LICENSE"), license);
        const tarball = pack(stage, manifest.name);
        inspectTarball(sh, tarball, {
          name: manifest.name,
          version,
          required: ["package.json", `bin/${exe}`, "README.md", "LICENSE"],
          executable: target.os === "win32" ? undefined : `bin/${exe}`,
        });
        packages.push({ name: manifest.name, tarball });
      }

      const mainStage = path.join(stageRoot, "main");
      fs.mkdirSync(path.join(mainStage, "bin"), { recursive: true });
      fs.copyFileSync(
        path.join(NPM_DIR, "launcher.cjs"),
        path.join(mainStage, "bin/traces-code.cjs"),
      );
      fs.chmodSync(path.join(mainStage, "bin/traces-code.cjs"), 0o755);
      fs.copyFileSync(path.join(NPM_DIR, "README.md"), path.join(mainStage, "README.md"));
      fs.copyFileSync(
        path.join(NPM_DIR, "THIRD_PARTY_NOTICES.md"),
        path.join(mainStage, "THIRD_PARTY_NOTICES.md"),
      );
      fs.writeFileSync(path.join(mainStage, "LICENSE"), license);
      writeJson(path.join(mainStage, "package.json"), mainManifest(version));
      const mainTarball = pack(mainStage, MAIN_PACKAGE);
      inspectTarball(sh, mainTarball, {
        name: MAIN_PACKAGE,
        version,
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
        !sh
          .capture("tar", ["-xzOf", mainTarball, "package/bin/traces-code.cjs"])
          .stdout.startsWith("#!/usr/bin/env node")
      )
        throw new ReleaseError("the launcher is missing its #!/usr/bin/env node line");
      packages.push({ name: MAIN_PACKAGE, tarball: mainTarball });

      for (const p of packages) {
        console.log(`  ${p.name.padEnd(42)} ${megabytes(fs.statSync(p.tarball).size).padStart(9)}`);
      }
      return packages;
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  },

  prepareNotes: () => [
    "Redactor: none bundled; Traces Code uploads through the installed traces CLI.",
    "MIN_AGENT_VERSION: raise it only after the CI publish succeeds and npm's latest shows this version (docs/DEPLOY.md).",
  ],
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runRelease(adapter);
}
