#!/usr/bin/env node
/**
 * Releases @traces-host/cli to npmjs through the flow in AGENTS.md §5 (packages/release-tools/src/release.mjs).
 *
 *   pnpm --filter @traces-host/cli release prepare patch     # the release PR
 *   pnpm --filter @traces-host/cli release --help
 *
 * What this package adds to the shared flow:
 *   versions  package.json and src/version.ts (kept in sync, see test/version.test.ts); changelog CHANGELOG.md
 *   checks    biome on packages/cli, then typecheck and test the CLI and every workspace package bundled into it
 *   build     tsdown; smoke test: `node dist/index.js --version` must print the new version
 *   pack      `pnpm pack` (rewrites workspace:* specifiers), then the tarball's manifest and files are inspected
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dim, packageJsonVersion, ReleaseError, step } from "../../release-tools/src/lib.mjs";
import { runRelease } from "../../release-tools/src/release.mjs";

const PKG_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(PKG_DIR, "../..");
const NAME = "@traces-host/cli";
const REQUIRED_FILES = [
  "package/package.json",
  "package/dist/index.js",
  "package/README.md",
  "package/LICENSE",
];

const usage = readFileSync(fileURLToPath(import.meta.url), "utf8")
  .split("*/")[0]
  .replace(/^#!.*\n\/\*\*\n/, "")
  .replace(/^ \* ?/gm, "")
  .trimEnd();

/** The redactor version this CLI bundles, for the release PR description. */
function redactorVersion() {
  const text = readFileSync(join(REPO_ROOT, "packages/redact/src/version.ts"), "utf8");
  return /REDACTOR_VERSION\s*=\s*"([^"]+)"/.exec(text)?.[1] ?? "(unknown)";
}

export const adapter = {
  name: NAME,
  workspace: NAME,
  short: "cli",
  tagPrefix: "cli-v",
  repoRoot: REPO_ROOT,
  packageJson: join(PKG_DIR, "package.json"),
  changelog: join(PKG_DIR, "CHANGELOG.md"),
  versionFiles: [
    packageJsonVersion(join(PKG_DIR, "package.json")),
    {
      file: join(PKG_DIR, "src/version.ts"),
      pattern: /(export const CLI_VERSION = )"[^"]*"/,
      replacement: (version) => `$1"${version}"`,
    },
  ],
  usage,
  packageNames: () => [NAME],

  build({ sh, version }) {
    step("Lint");
    sh.run("pnpm", ["exec", "biome", "check", "packages/cli"]);

    step("Typecheck and test the CLI and the workspace packages bundled into it");
    sh.run("pnpm", ["exec", "turbo", "run", "typecheck", "test", `--filter=${NAME}...`]);

    step("Build");
    sh.run("pnpm", ["--filter", NAME, "build"]);

    step("Smoke test");
    const smoke = sh.capture(process.execPath, [join(PKG_DIR, "dist/index.js"), "--version"]);
    if (smoke.status !== 0 || smoke.stdout !== version) {
      throw new ReleaseError(
        `dist/index.js --version printed "${smoke.stdout}" (exit ${smoke.status}), expected "${version}"\n${smoke.stderr}`,
      );
    }
    console.log(`  traces --version → ${smoke.stdout}`);
  },

  pack({ sh, version }, dir) {
    sh.run("pnpm", ["pack", "--pack-destination", dir], { cwd: PKG_DIR });
    const tarball = join(dir, `${NAME.replace(/^@/, "").replace("/", "-")}-${version}.tgz`);
    if (!existsSync(tarball)) throw new ReleaseError(`expected tarball not found: ${tarball}`);

    const listing = sh.capture("tar", ["-tzf", tarball]);
    if (listing.status !== 0) throw new ReleaseError(`tar -tzf failed: ${listing.stderr}`);
    const files = listing.stdout.split("\n").filter(Boolean);
    const missing = REQUIRED_FILES.filter((f) => !files.includes(f));
    if (missing.length) throw new ReleaseError(`tarball is missing ${missing.join(", ")}`);

    const packedText = sh.capture("tar", ["-xzOf", tarball, "package/package.json"]).stdout;
    const packed = JSON.parse(packedText);
    if (packed.version !== version) {
      throw new ReleaseError(
        `packed package.json has version ${packed.version}, expected ${version}`,
      );
    }
    if (packedText.includes("workspace:")) {
      throw new ReleaseError("packed package.json still contains workspace: specifiers");
    }
    if (packed.publishConfig?.provenance !== true) {
      throw new ReleaseError("packed package.json must set publishConfig.provenance: true");
    }
    const entry = sh.capture("tar", ["-xzOf", tarball, "package/dist/index.js"]).stdout;
    if (!entry.startsWith("#!/usr/bin/env node")) {
      throw new ReleaseError("packed dist/index.js is missing its #!/usr/bin/env node line");
    }
    for (const f of files) console.log(`  ${f.replace(/^package\//, "")}`);
    console.log(dim(`  ${tarball}`));
    return [{ name: NAME, tarball }];
  },

  prepareNotes: () => [`Redactor: ships ${redactorVersion()} (packages/redact/src/version.ts).`],
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runRelease(adapter);
}
