#!/usr/bin/env node
// The `traces-code` command of the @traces-host/code npm package. It finds the platform package npm installed as an
// optional dependency (@traces-host/code-<os>-<arch>[-baseline][-musl]) and runs its compiled binary with the same
// arguments, stdio and exit status. No install script is needed, so it also works where package managers block them
// (pnpm 10, `--ignore-scripts`). Set TRACES_CODE_BIN_PATH to run another binary. Node built-ins only.
//
// The selection order follows upstream OpenCode's launcher (packages/cli/bin/opencode.cjs): musl builds first on
// musl systems, baseline (no AVX2) builds first on x64 CPUs without AVX2, the other variants as fallbacks.
"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCOPE_PREFIX = "@traces-host/code-";
const BINARY = "traces-code";

/** Platform package names to try, best first. */
function candidates({ platform, arch, musl, avx2 }) {
  const base = `${SCOPE_PREFIX}${platform}-${arch}`;
  const baseline = arch === "x64" && !avx2;
  if (platform === "linux") {
    if (musl) {
      if (arch !== "x64") return [`${base}-musl`, base];
      return baseline
        ? [`${base}-baseline-musl`, `${base}-musl`, `${base}-baseline`, base]
        : [`${base}-musl`, `${base}-baseline-musl`, base, `${base}-baseline`];
    }
    if (arch !== "x64") return [base, `${base}-musl`];
    return baseline
      ? [`${base}-baseline`, base, `${base}-baseline-musl`, `${base}-musl`]
      : [base, `${base}-baseline`, `${base}-musl`, `${base}-baseline-musl`];
  }
  const names =
    arch === "x64" ? (baseline ? [`${base}-baseline`, base] : [base, `${base}-baseline`]) : [base];
  // Windows on ARM64 can run the x64 build under emulation.
  if (platform === "windows" && arch === "arm64")
    names.push(`${SCOPE_PREFIX}windows-x64`, `${SCOPE_PREFIX}windows-x64-baseline`);
  return names;
}

function currentPlatform() {
  return { darwin: "darwin", linux: "linux", win32: "windows" }[os.platform()] || os.platform();
}

function isMusl() {
  if (os.platform() !== "linux") return false;
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
    const report = process.report?.getReport?.();
    if (report?.header?.glibcVersionRuntime) return false;
    const result = childProcess.spawnSync("ldd", ["--version"], { encoding: "utf8" });
    return `${result.stdout || ""}${result.stderr || ""}`.toLowerCase().includes("musl");
  } catch {
    return false;
  }
}

function supportsAvx2(platform, arch) {
  if (arch !== "x64") return false;
  try {
    if (platform === "linux")
      return /(^|\s)avx2(\s|$)/i.test(fs.readFileSync("/proc/cpuinfo", "utf8"));
    if (platform === "darwin") {
      const result = childProcess.spawnSync("sysctl", ["-n", "hw.optional.avx2_0"], {
        encoding: "utf8",
        timeout: 1500,
      });
      return result.status === 0 && (result.stdout || "").trim() === "1";
    }
    if (platform === "windows") {
      // PF_AVX2_INSTRUCTIONS_AVAILABLE (40).
      const script =
        '(Add-Type -MemberDefinition "[DllImport(""kernel32.dll"")] public static extern bool IsProcessorFeaturePresent(int ProcessorFeature);" -Name Kernel32 -Namespace Win32 -PassThru)::IsProcessorFeaturePresent(40)';
      for (const shell of ["powershell.exe", "pwsh.exe"]) {
        const result = childProcess.spawnSync(
          shell,
          ["-NoProfile", "-NonInteractive", "-Command", script],
          { encoding: "utf8", timeout: 3000, windowsHide: true },
        );
        if (result.status !== 0) continue;
        const output = (result.stdout || "").trim().toLowerCase();
        if (output === "true") return true;
        if (output === "false") return false;
      }
    }
  } catch {}
  return false;
}

/**
 * The binary of the first installed candidate whose version matches this package's. Package managers can keep an
 * older platform package when the new one failed to download, which would silently run the previous release.
 */
function findBinary(names, platform, version, from) {
  const executable = platform === "windows" ? `${BINARY}.exe` : BINARY;
  const mismatched = [];
  for (const name of names) {
    const manifest = resolveManifest(name, from);
    if (!manifest) continue;
    const binary = path.join(path.dirname(manifest), "bin", executable);
    if (!fs.existsSync(binary)) continue;
    const found = JSON.parse(fs.readFileSync(manifest, "utf8")).version;
    if (found === version) return { binary };
    mismatched.push(`${name}@${found}`);
  }
  return { mismatched };
}

function resolveManifest(name, from) {
  try {
    return require.resolve(`${name}/package.json`, { paths: [from] });
  } catch {}
  // Fallback for layouts require.resolve misses: walk up looking in every node_modules.
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name, "package.json");
    if (fs.existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) return undefined;
  }
}

const forwardedSignals =
  process.platform === "win32"
    ? ["SIGINT", "SIGTERM", "SIGHUP"]
    : ["SIGINT", "SIGTERM", "SIGHUP", "SIGUSR1"];

function run(binary) {
  const child = childProcess.spawn(binary, process.argv.slice(2), { stdio: "inherit" });
  child.on("error", (error) => {
    console.error(`traces-code: could not start ${binary}: ${error.message}`);
    process.exit(1);
  });
  const forwarders = {};
  for (const signal of forwardedSignals) {
    forwarders[signal] = () => {
      try {
        child.kill(signal);
      } catch {}
    };
    process.on(signal, forwarders[signal]);
  }
  child.on("exit", (code, signal) => {
    for (const s of forwardedSignals) process.removeListener(s, forwarders[s]);
    if (signal) return process.kill(process.pid, signal);
    process.exit(typeof code === "number" ? code : 0);
  });
}

function main() {
  if (process.env.TRACES_CODE_BIN_PATH) return run(process.env.TRACES_CODE_BIN_PATH);
  const packageDir = path.dirname(__dirname);
  const version = JSON.parse(
    fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
  ).version;
  const platform = currentPlatform();
  const arch = os.arch();
  const names = candidates({
    platform,
    arch,
    musl: isMusl(),
    avx2: supportsAvx2(platform, arch),
  });
  const found = findBinary(names, platform, version, fs.realpathSync(packageDir));
  if (found.binary) return run(found.binary);
  const lines = [
    `traces-code: no Traces Code ${version} binary is installed for ${platform}-${arch}.`,
    found.mismatched.length
      ? `Found ${found.mismatched.join(", ")}, which doesn't match. Reinstall @traces-host/code.`
      : `Your package manager may have skipped optional dependencies. Reinstall @traces-host/code with them enabled, or install ${names[0]}@${version}.`,
  ];
  console.error(lines.join("\n"));
  process.exit(1);
}

if (require.main === module) main();

module.exports = { candidates, findBinary };
