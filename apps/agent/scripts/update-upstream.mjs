#!/usr/bin/env node
// Moves the upstream pin to a new commit (default: the tip of upstream's `dev`), re-prepares the tree and reports which
// patches no longer apply. upstream.json changes only when every patch applies, unless --force.
//
//   node scripts/update-upstream.mjs [<commit> | origin/dev] [--from <clone>] [--dry-run] [--force]
import fs from "node:fs";
import path from "node:path";
import { fail, git, parseArgs, readUpstream, upstreamDir, writeUpstream } from "./lib.mjs";
import { checkout, prepare } from "./prepare.mjs";
import { sessionSchemaProblem } from "./session-schema.mjs";

const args = parseArgs(process.argv.slice(2), {
  from: "string",
  deps: "string",
  "no-deps": "boolean",
  "agent-core-dist": "string",
  "skip-agent-core": "boolean",
  "dry-run": "boolean",
  force: "boolean",
});
const target = args._[0] ?? "origin/dev";
const upstream = readUpstream();
const from = args.from ? path.resolve(args.from) : undefined;

// Make sure .upstream exists (at the current pin) so there is a repository to fetch into.
if (!fs.existsSync(path.join(upstreamDir, ".git"))) checkout(upstream.ref, upstream, from);

function resolveTarget() {
  const branch = target.match(/^origin\/(.+)$/)?.[1];
  if (branch) {
    // From a local clone, its remote-tracking branch is what the user last fetched; otherwise ask GitHub.
    const sources = from
      ? [
          [from, `refs/remotes/origin/${branch}`],
          [from, `refs/heads/${branch}`],
        ]
      : [[upstream.repo, `refs/heads/${branch}`]];
    for (const [source, refspec] of sources) {
      if (git(["fetch", "--quiet", source, refspec], { allowFailure: true }).status === 0)
        return git(["rev-parse", "FETCH_HEAD"]).stdout.trim();
    }
    fail(`could not fetch ${target} from ${from ?? upstream.repo}`);
  }
  if (git(["cat-file", "-e", `${target}^{commit}`], { allowFailure: true }).status !== 0) {
    const fetched = git(["fetch", "--quiet", from ?? upstream.repo, target], {
      allowFailure: true,
    });
    if (fetched.status !== 0 && from) git(["fetch", "--quiet", upstream.repo, target]);
    else if (fetched.status !== 0) fail(`could not fetch ${target}:\n${fetched.stderr.trim()}`);
  }
  return git(["rev-parse", `${target}^{commit}`]).stdout.trim();
}

const ref = resolveTarget();
const version = JSON.parse(git(["show", `${ref}:packages/core/package.json`]).stdout).version;
console.log(
  `upstream ${upstream.ref.slice(0, 12)} (${upstream.version}) → ${ref.slice(0, 12)} (${version})`,
);
if (ref === upstream.ref) console.log("already pinned to this commit");

const result = prepare({
  ref,
  from,
  deps: args.deps,
  noDeps: args["no-deps"],
  agentCoreDist: args["agent-core-dist"],
  skipAgentCore: args["skip-agent-core"],
  keepGoing: true,
});

if (result.failed.length > 0) {
  console.error(`\n${result.failed.length} patch(es) no longer apply to ${ref.slice(0, 12)}:`);
  for (const name of result.failed) console.error(`  - ${name}`);
  console.error(
    "\n.upstream is at the new commit with the other patches applied. Redo each failed change there, regenerate the\n" +
      "patch with `git -C apps/agent/.upstream diff -- <files> > apps/agent/patches/<name>`, then run this again.",
  );
}
// The CLI's traces-code adapter reads upstream's session tables; check.mjs fails until a change to them is reviewed.
const schema = sessionSchemaProblem();
if (schema) console.warn(`\nwarning: ${schema}\n`);
if (args["dry-run"]) console.log("dry run: upstream.json unchanged");
else if (result.failed.length > 0 && !args.force)
  console.log("upstream.json unchanged (use --force to write anyway)");
else {
  writeUpstream({ ...upstream, ref, version });
  console.log(`upstream.json now pins ${ref} (${version}); run \`node scripts/check.mjs\` next`);
}
process.exit(result.failed.length > 0 ? 1 : 0);
