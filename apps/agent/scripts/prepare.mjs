#!/usr/bin/env node
// Materializes the Traces Code tree in apps/agent/.upstream: upstream OpenCode at the pinned ref, our patches, the
// overlay and the vendored @traces-host/agent-core bundle. Safe to re-run; each run starts from a clean checkout.
//
//   node scripts/prepare.mjs [--from <clone>] [--deps <checkout>] [--no-deps]
//                            [--agent-core-dist <dir>] [--skip-agent-core] [--keep-going]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  agentCoreDir,
  fail,
  git,
  mirrorMarker,
  overlayDir,
  parseArgs,
  patchFiles,
  readUpstream,
  repoRoot,
  run,
  upstreamDir,
  vendorDir,
} from "./lib.mjs";

const options = {
  from: "string",
  deps: "string",
  "no-deps": "boolean",
  "agent-core-dist": "string",
  "skip-agent-core": "boolean",
  "keep-going": "boolean",
  help: "boolean",
};

const usage = `Usage: node scripts/prepare.mjs [options]

  --from <clone>           Share git objects with a local OpenCode clone instead of fetching from GitHub.
  --deps <checkout>        Link node_modules from an upstream checkout that ran \`bun install\` (default: --from,
                           when it has node_modules). Needed only to typecheck or run upstream tooling.
  --no-deps                Don't link node_modules.
  --agent-core-dist <dir>  Vendor agent-core.js and agent-core.d.ts from <dir> instead of packages/agent-core/dist.
  --skip-agent-core        Don't vendor agent-core (the tree won't typecheck without it).
  --keep-going             Try every patch and report all failures instead of stopping at the first.`;

/** Creates `.upstream` if needed and leaves it at `ref` with no local changes. */
export function checkout(ref, upstream, from) {
  if (!fs.existsSync(path.join(upstreamDir, ".git"))) {
    if (fs.existsSync(upstreamDir) && fs.readdirSync(upstreamDir).length > 0)
      fail(`${upstreamDir} exists but is not a git checkout; remove it and run again`);
    if (from) {
      // Objects stay in the source clone (git alternates): no network and no second copy of the history.
      console.log(`cloning ${from} (shared) into .upstream`);
      git(["clone", "--quiet", "--shared", "--no-checkout", path.resolve(from), upstreamDir], {
        cwd: repoRoot,
      });
    } else {
      console.log(`initializing .upstream for ${upstream.repo}`);
      fs.mkdirSync(upstreamDir, { recursive: true });
      git(["init", "--quiet"]);
    }
  }
  if (git(["cat-file", "-e", `${ref}^{commit}`], { allowFailure: true }).status !== 0) {
    const source = from ? path.resolve(from) : upstream.repo;
    console.log(`fetching ${ref} from ${source}`);
    const fetched = git(["fetch", "--quiet", "--depth=1", source, ref], { allowFailure: true });
    if (fetched.status !== 0 && from) git(["fetch", "--quiet", "--depth=1", upstream.repo, ref]);
    else if (fetched.status !== 0) fail(`could not fetch ${ref}:\n${fetched.stderr.trim()}`);
  }
  git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", ref]);
  git(["reset", "--quiet", "--hard", ref]);
  // Removes the previous overlay, vendor files and patch leftovers; ignored files such as node_modules stay.
  git(["clean", "--quiet", "-fd"]);
}

/** Applies the patches in order. Returns the names of patches that failed (only more than one with keepGoing). */
export function applyPatches(keepGoing) {
  const failed = [];
  for (const file of patchFiles()) {
    const name = path.basename(file);
    const check = git(["apply", "--check", "--whitespace=nowarn", file], { allowFailure: true });
    if (check.status !== 0) {
      console.error(`\npatch ${name} does not apply:\n${check.stderr.trim()}`);
      failed.push(name);
      if (!keepGoing) break;
      continue;
    }
    git(["apply", "--whitespace=nowarn", file]);
    console.log(`applied ${name}`);
  }
  return failed;
}

function newestMtime(entry) {
  if (!fs.existsSync(entry)) return 0;
  const stat = fs.statSync(entry);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(
    stat.mtimeMs,
    ...fs.readdirSync(entry).map((name) => newestMtime(path.join(entry, name))),
  );
}

/** The packages agent-core leaves external and loads lazily, treating a missing one as "NER unavailable". */
const optionalRuntimes = ["onnxruntime-node", "onnxruntime-web", "@huggingface/tokenizers"];

/**
 * Upstream bundles core with Bun (the release build, the import-boundary tests), and Bun fails on a literal
 * `import("onnxruntime-node")` it can't resolve. Wrapping the specifier in String() makes the import opaque to the
 * bundler, so it stays a runtime import that fails softly when the package isn't installed, as agent-core expects.
 */
function hideOptionalRuntimes(source) {
  let count = 0;
  const names = optionalRuntimes.map((name) => name.replace(/[/.-]/g, "\\$&")).join("|");
  const pattern = new RegExp(`\\bimport\\(\\s*(["'])(${names})\\1\\s*\\)`, "g");
  const result = source.replace(pattern, (_, quote, name) => {
    count++;
    return `import(String(${quote}${name}${quote}))`;
  });
  return { source: result, count };
}

/** Copies the agent-core bundle into the overlay's vendor directory, building it first when it is missing or stale. */
export function vendorAgentCore(distOverride) {
  const dist = distOverride ? path.resolve(distOverride) : path.join(agentCoreDir, "dist");
  const js = path.join(dist, "agent-core.js");
  const dts = path.join(dist, "agent-core.d.ts");
  if (!distOverride) {
    const sources = ["src", "package.json", "tsdown.config.ts"].map((name) =>
      path.join(agentCoreDir, name),
    );
    const built =
      fs.existsSync(js) && fs.existsSync(dts) ? Math.min(newestMtime(js), newestMtime(dts)) : 0;
    if (built < Math.max(...sources.map(newestMtime))) {
      console.log("building @traces-host/agent-core");
      const result = run("pnpm", ["--filter", "@traces-host/agent-core", "build"], {
        cwd: repoRoot,
        inherit: true,
      });
      if (result.status !== 0) fail("pnpm --filter @traces-host/agent-core build failed");
    }
  }
  for (const file of [js, dts]) if (!fs.existsSync(file)) fail(`${file} is missing`);
  fs.mkdirSync(vendorDir, { recursive: true });
  const { source, count } = hideOptionalRuntimes(fs.readFileSync(js, "utf8"));
  fs.writeFileSync(path.join(vendorDir, "agent-core.js"), source);
  fs.copyFileSync(dts, path.join(vendorDir, "agent-core.d.ts"));
  if (count > 0) console.log(`hid ${count} optional NER runtime import(s) from bundlers`);
  if (/from\s+["']@traces-host\//.test(fs.readFileSync(dts, "utf8")))
    console.warn(
      "warning: agent-core.d.ts imports @traces-host/* packages, which don't resolve in the upstream tree",
    );
  console.log(
    `vendored agent-core from ${dist.startsWith(repoRoot) ? path.relative(repoRoot, dist) : dist}`,
  );
}

function findNodeModules(root, dir = root, depth = 0) {
  if (depth > 3) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || entry.name === ".git") return [];
    const full = path.join(dir, entry.name);
    if (entry.name === "node_modules") return [full];
    if (entry.name.startsWith(".")) return [];
    return findNodeModules(root, full, depth + 1);
  });
}

function mirror(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      // Bun links workspace packages and its store relatively, so a verbatim link resolves inside .upstream.
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else if (entry.isDirectory() && entry.name.startsWith("@")) {
      mirror(from, to);
    } else {
      fs.symlinkSync(from, to);
    }
  }
}

/**
 * Mirrors every node_modules directory of an installed upstream checkout as symlinks, so .upstream typechecks without
 * a second multi-gigabyte install. Workspace links stay relative and so point at .upstream's own (patched) packages;
 * everything else, including Bun's package store, points into the source checkout.
 */
export function linkDependencies(source) {
  const root = path.resolve(source);
  let linked = 0;
  for (const dir of findNodeModules(root)) {
    const target = path.join(upstreamDir, path.relative(root, dir));
    if (!fs.existsSync(path.dirname(target))) continue;
    if (fs.existsSync(target)) {
      if (!fs.existsSync(path.join(target, mirrorMarker))) {
        console.log(`keeping ${path.relative(upstreamDir, target)} (not a mirror)`);
        continue;
      }
      fs.rmSync(target, { recursive: true, force: true });
    }
    mirror(dir, target);
    fs.writeFileSync(path.join(target, mirrorMarker), `${dir}\n`);
    linked++;
  }
  shadowAncestorTypes(root);
  console.log(`linked ${linked} node_modules directories from ${root}`);
}

/**
 * TypeScript looks up `/// <reference types>` in every ancestor's node_modules/@types before the referencing package's
 * own dependencies. .upstream sits inside this pnpm workspace, so our root @types (e.g. a newer @types/node) would win
 * over the versions upstream installed. Linking upstream's hoisted copies into .upstream/node_modules/@types keeps
 * the lookup inside the upstream tree.
 */
function shadowAncestorTypes(root) {
  const types = path.join(upstreamDir, "node_modules", "@types");
  const hoisted = path.join(root, "node_modules", ".bun", "node_modules", "@types");
  if (
    !fs.existsSync(path.join(upstreamDir, "node_modules", mirrorMarker)) ||
    !fs.existsSync(hoisted)
  )
    return;
  const names = new Set();
  for (let dir = path.dirname(upstreamDir); ; dir = path.dirname(dir)) {
    const ancestor = path.join(dir, "node_modules", "@types");
    if (fs.existsSync(ancestor)) for (const name of fs.readdirSync(ancestor)) names.add(name);
    if (path.dirname(dir) === dir) break;
  }
  for (const name of names) {
    if (fs.existsSync(path.join(types, name)) || !fs.existsSync(path.join(hoisted, name))) continue;
    fs.mkdirSync(types, { recursive: true });
    fs.symlinkSync(path.join(hoisted, name), path.join(types, name));
    console.log(`linked upstream's @types/${name} over the workspace's`);
  }
}

export function prepare(input = {}) {
  const upstream = readUpstream();
  const ref = input.ref ?? upstream.ref;
  checkout(ref, upstream, input.from);
  const failed = applyPatches(input.keepGoing);
  if (failed.length > 0 && !input.keepGoing)
    fail(`patch ${failed[0]} conflicts with ${ref}; see above`);
  fs.cpSync(overlayDir, upstreamDir, { recursive: true });
  console.log("copied overlay");
  if (input.skipAgentCore) console.warn("warning: skipped vendoring agent-core");
  else vendorAgentCore(input.agentCoreDist);
  const deps = input.noDeps
    ? undefined
    : (input.deps ??
      (input.from && fs.existsSync(path.join(input.from, "node_modules"))
        ? input.from
        : undefined));
  if (deps) linkDependencies(deps);
  else if (!input.noDeps && !fs.existsSync(path.join(upstreamDir, "node_modules")))
    console.log(
      "note: no node_modules; pass --deps <installed checkout> or run `bun install` in .upstream to typecheck",
    );
  return { ref, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2), options);
  if (args.help) {
    console.log(usage);
    process.exit(0);
  }
  const result = prepare({
    from: args.from,
    deps: args.deps,
    noDeps: args["no-deps"],
    agentCoreDist: args["agent-core-dist"],
    skipAgentCore: args["skip-agent-core"],
    keepGoing: args["keep-going"],
  });
  if (result.failed.length > 0)
    fail(`patches that don't apply to ${result.ref}: ${result.failed.join(", ")}`);
  console.log(
    `prepared ${path.relative(process.cwd(), upstreamDir) || upstreamDir} at ${result.ref}`,
  );
}
