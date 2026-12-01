#!/usr/bin/env node
// Runs upstream's own typecheck (`bun check`) for every upstream package our patches or overlay touch, in the tree
// prepare.mjs made, and checks that upstream's session tables still match the schema the traces CLI reads
// (session-schema.mjs). Needs bun on PATH or BUN=/path/to/bun, and node_modules in .upstream (see prepare.mjs --deps).
//
//   node scripts/check.mjs [--packages core,cli]
import fs from "node:fs";
import path from "node:path";
import {
  fail,
  git,
  parseArgs,
  readUpstream,
  resolveBun,
  run,
  shadowWorkspaceTypes,
  touchedPackages,
  upstreamDir,
  vendorDir,
} from "./lib.mjs";
import { sessionSchemaProblem } from "./session-schema.mjs";

const args = parseArgs(process.argv.slice(2), { packages: "string" });
if (!fs.existsSync(path.join(upstreamDir, ".git")))
  fail("no prepared tree; run `node scripts/prepare.mjs` first");
if (!fs.existsSync(path.join(vendorDir, "agent-core.d.ts")))
  fail("agent-core is not vendored; run prepare.mjs without --skip-agent-core");
if (!fs.existsSync(path.join(upstreamDir, "node_modules")))
  fail(
    "no node_modules in .upstream; run prepare.mjs with --deps <installed checkout>, or `bun install` there",
  );
// Needed after a plain `bun install` too, which prepare.mjs never sees (lib.mjs explains why).
for (const name of shadowWorkspaceTypes())
  console.log(`linked upstream's @types/${name} over the workspace's`);

const head = git(["rev-parse", "HEAD"]).stdout.trim();
const ref = readUpstream().ref;
if (head !== ref)
  console.warn(`warning: .upstream is at ${head}, upstream.json pins ${ref}; re-run prepare.mjs`);

const bun = resolveBun();
const env = {
  ...process.env,
  PATH: `${path.dirname(bun)}${path.delimiter}${process.env.PATH ?? ""}`,
};
const packages = args.packages ? args.packages.split(",").filter(Boolean) : touchedPackages();
const results = packages.map((name) => {
  const dir = path.join(upstreamDir, "packages", name);
  const manifest = path.join(dir, "package.json");
  if (!fs.existsSync(manifest)) fail(`packages/${name} does not exist upstream`);
  const script = JSON.parse(fs.readFileSync(manifest, "utf8")).scripts?.typecheck;
  if (!script) {
    console.log(`packages/${name}: no typecheck script, skipped`);
    return { name, ok: true };
  }
  console.log(`\n▶ packages/${name}: ${script}`);
  return {
    name,
    ok: run(bun, ["run", "typecheck"], { cwd: dir, env, inherit: true }).status === 0,
  };
});

const failed = results.filter((result) => !result.ok).map((result) => result.name);
const schema = sessionSchemaProblem();
if (failed.length > 0) {
  if (schema) console.error(`\nerror: ${schema}`);
  fail(`typecheck failed for: ${failed.join(", ")}`);
}
console.log(`\ntypecheck passed for: ${results.map((result) => result.name).join(", ")}`);
if (schema) fail(schema);
console.log("session schema matches the one the traces CLI reads");
