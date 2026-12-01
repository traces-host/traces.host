// Shared helpers for the Traces Code fork scripts. Node built-ins only.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const agentDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = path.resolve(agentDir, "../..");
export const upstreamDir = path.join(agentDir, ".upstream");
export const patchesDir = path.join(agentDir, "patches");
export const overlayDir = path.join(agentDir, "overlay");
export const upstreamJson = path.join(agentDir, "upstream.json");
export const agentCoreDir = path.join(repoRoot, "packages/agent-core");
export const vendorDir = path.join(upstreamDir, "packages/core/src/plugin/traces/vendor");
/** Marks a node_modules tree made of symlinks by `linkDependencies`, so later runs may replace it. */
export const mirrorMarker = ".traces-code-mirror";

export function readUpstream() {
  return JSON.parse(fs.readFileSync(upstreamJson, "utf8"));
}

export function writeUpstream(value) {
  fs.writeFileSync(upstreamJson, `${JSON.stringify(value, null, 2)}\n`);
}

export function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** Runs a command; returns { status, stdout, stderr }. Throws on spawn errors only. */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    cwd: options.cwd,
    env: options.env ?? process.env,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Runs git and exits with its output on failure, unless `allowFailure` is set. */
export function git(args, options = {}) {
  const result = run("git", args, { cwd: options.cwd ?? upstreamDir });
  if (result.status !== 0 && !options.allowFailure)
    fail(`git ${args.join(" ")} failed:\n${result.stderr.trim() || result.stdout.trim()}`);
  return result;
}

export function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split("=", 2);
    if (!(name in spec)) fail(`unknown option --${name}`);
    if (spec[name] === "boolean") out[name] = true;
    else {
      const value = inline ?? argv[++i];
      if (value === undefined) fail(`--${name} needs a value`);
      out[name] = value;
    }
  }
  return out;
}

export function patchFiles() {
  if (!fs.existsSync(patchesDir)) return [];
  return fs
    .readdirSync(patchesDir)
    .filter((name) => /^\d{4}-.+\.patch$/.test(name))
    .sort()
    .map((name) => path.join(patchesDir, name));
}

/** Upstream packages (e.g. "core", "cli") a patch or the overlay touches. */
export function touchedPackages() {
  const packages = new Set();
  for (const file of patchFiles()) {
    for (const match of fs
      .readFileSync(file, "utf8")
      .matchAll(/^diff --git a\/packages\/([^/]+)\//gm))
      packages.add(match[1]);
  }
  const overlayPackages = path.join(overlayDir, "packages");
  if (fs.existsSync(overlayPackages))
    for (const name of fs.readdirSync(overlayPackages)) packages.add(name);
  return [...packages].sort();
}

/**
 * TypeScript looks up `/// <reference types>` in every ancestor's node_modules/@types before the referencing package's
 * own dependencies. .upstream sits inside this pnpm workspace, so our root @types (e.g. a newer @types/node, which
 * dropped exports upstream imports) would win over the versions upstream installed. Linking upstream's hoisted copies
 * (Bun's node_modules/.bun/node_modules) into .upstream/node_modules/@types keeps the lookup inside the upstream tree.
 * Works on a `bun install` and on a `prepare.mjs --deps` mirror alike; `bun install` leaves the links in place.
 * Returns the names it linked.
 */
export function shadowWorkspaceTypes(dir = upstreamDir) {
  const types = path.join(dir, "node_modules", "@types");
  const hoisted = path.join(dir, "node_modules", ".bun", "node_modules", "@types");
  if (!fs.existsSync(hoisted)) return [];
  const names = new Set();
  for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
    const ancestor = path.join(parent, "node_modules", "@types");
    if (fs.existsSync(ancestor)) for (const name of fs.readdirSync(ancestor)) names.add(name);
    if (path.dirname(parent) === parent) break;
  }
  const linked = [];
  for (const name of [...names].sort()) {
    if (!fs.existsSync(path.join(hoisted, name))) continue;
    const link = path.join(types, name);
    const existing = fs.lstatSync(link, { throwIfNoEntry: false });
    if (existing) {
      // Upstream depends on it directly, or an earlier run linked it.
      if (!existing.isSymbolicLink() || fs.existsSync(link)) continue;
      fs.unlinkSync(link); // dangling
    }
    fs.mkdirSync(types, { recursive: true });
    fs.symlinkSync(path.join("..", ".bun", "node_modules", "@types", name), link);
    linked.push(name);
  }
  return linked;
}

export function resolveBun() {
  if (process.env.BUN) return process.env.BUN;
  const found = run(process.platform === "win32" ? "where" : "which", ["bun"]);
  if (found.status === 0 && found.stdout.trim()) return found.stdout.trim().split(/\r?\n/)[0];
  fail(
    "bun not found: put it on PATH or set BUN=/path/to/bun (upstream pins its version in package.json)",
  );
}
