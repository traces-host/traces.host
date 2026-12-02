// The npm packages Traces Code is published as: @traces-host/code (the `traces-code` command, a small Node launcher)
// and one @traces-host/code-<target> package per platform holding the compiled binary, installed as an optional
// dependency. Pure functions only, so the release script and the tests share them. Node built-ins only.

export const MAIN_PACKAGE = "@traces-host/code";
export const BINARY = "traces-code";
export const REPOSITORY = {
  type: "git",
  url: "git+https://github.com/traces-host/traces.host.git",
  directory: "apps/agent",
};
export const HOMEPAGE = "https://traces.host";

/**
 * Every target upstream's packages/cli/script/build.ts compiles, in its order. `suffix` matches the directory the
 * build writes (`dist/cli-<suffix>`), so the release script can find each binary.
 */
export const TARGETS = [
  { os: "linux", arch: "arm64" },
  { os: "linux", arch: "x64" },
  { os: "linux", arch: "x64", baseline: true },
  { os: "linux", arch: "arm64", musl: true },
  { os: "linux", arch: "x64", musl: true },
  { os: "linux", arch: "x64", baseline: true, musl: true },
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "x64" },
  { os: "darwin", arch: "x64", baseline: true },
  { os: "win32", arch: "arm64" },
  { os: "win32", arch: "x64" },
  { os: "win32", arch: "x64", baseline: true },
].map((target) => ({
  ...target,
  suffix: [
    target.os === "win32" ? "windows" : target.os,
    target.arch,
    target.baseline ? "baseline" : undefined,
    target.musl ? "musl" : undefined,
  ]
    .filter(Boolean)
    .join("-"),
}));

export const platformPackageName = (target) => `${MAIN_PACKAGE}-${target.suffix}`;
export const executableName = (target) => (target.os === "win32" ? `${BINARY}.exe` : BINARY);
/** Where upstream's build script leaves a target's binary, relative to packages/cli. */
export const buildOutput = (target) => `dist/cli-${target.suffix}/bin/${executableName(target)}`;
/** The target `process.platform`/`process.arch` can run natively without the baseline or musl variants. */
export const hostTarget = (platform = process.platform, arch = process.arch) =>
  TARGETS.find((t) => t.os === platform && t.arch === arch && !t.baseline && !t.musl);

/**
 * Whether `--version` output names exactly `version`. The CLI prints `traces-code v1.2.3`, so a
 * whitespace-separated word must be the version, optionally prefixed with `v`.
 */
export const reportsVersion = (output, version) =>
  output.split(/\s+/).some((word) => word === version || word === `v${version}`);

/** The npm tarball name `npm pack` writes for a package. */
export const tarballName = (name, version) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

export function platformManifest(target, version) {
  const variant = [
    target.baseline ? "for x64 CPUs without AVX2" : undefined,
    target.musl ? "for musl libc" : undefined,
  ].filter(Boolean);
  return {
    name: platformPackageName(target),
    version,
    description:
      `The ${target.suffix} binary of Traces Code${variant.length ? ` (${variant.join(", ")})` : ""}. ` +
      `Install ${MAIN_PACKAGE} instead.`,
    license: "MIT",
    homepage: HOMEPAGE,
    repository: REPOSITORY,
    os: [target.os],
    cpu: [target.arch],
    files: ["bin", "README.md", "LICENSE"],
    publishConfig: { access: "public", provenance: true },
  };
}

export function mainManifest(version) {
  return {
    name: MAIN_PACKAGE,
    version,
    description:
      "Traces Code: a coding agent forked from OpenCode, with free inference through traces.host.",
    license: "MIT",
    homepage: HOMEPAGE,
    repository: REPOSITORY,
    keywords: ["traces", "traces.host", "coding-agent", "opencode", "ai", "cli"],
    bin: { [BINARY]: `bin/${BINARY}.cjs` },
    files: ["bin", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(TARGETS.map((t) => [platformPackageName(t), version])),
    publishConfig: { access: "public", provenance: true },
  };
}

/** Our MIT license followed by upstream OpenCode's, which the binaries must carry. */
export function combinedLicense(ours, upstream) {
  return `${ours.trimEnd()}\n\n${"-".repeat(78)}\n\nTraces Code is a fork of OpenCode (https://github.com/anomalyco/opencode), used under this license:\n\n${upstream.trimEnd()}\n`;
}
