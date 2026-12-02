#!/usr/bin/env node
/**
 * The only way to apply `.railway/railway.ts` (AGENTS.md §9, docs/DEPLOY.md; plan:
 * docs/plans/BETA_READINESS_PLAN.md §I1). Production's first bucket was lost on 2026-11-29, and
 * the file owns the whole environment, so this refuses to apply unless:
 *
 *   1. the working tree is clean and HEAD is origin/main (no stray worktree edits get applied);
 *   2. the plan creates or destroys no bucket, database or volume, except ones named with
 *      `--allow=<name>`. A plan that wants to *create* the bucket means the bucket is gone; see
 *      docs/DEPLOY.md, Troubleshooting, before doing anything.
 *
 * It pins the plan (`railway config plan --out`) and applies exactly that file
 * (`railway config apply --plan`), so what was checked is what is applied.
 *
 *   node scripts/railway-apply.mjs --environment staging --dry-run   # plan + guard only
 *   node scripts/railway-apply.mjs --environment production [--allow=backup-volume]
 *
 * `--yes` and `--confirm-destructive` are passed through to `railway config apply`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Resource kinds whose creation or deletion loses or forks data. */
export const PROTECTED_KINDS = ["bucket", "database", "volume"];

/** Database engines the plan may name instead of "database". */
const ENGINE_WORDS = ["postgres", "postgresql", "redis", "mysql", "mongo", "mongodb"];

/**
 * A whole-resource create or delete, as the CLI words it in a change summary or a diff line:
 * `+ Create bucket traces-blobs`, `- Delete volume pg-data`, `Create service backup`.
 * Variable-level changes (`~ Set variable BUCKET on web`) never match: the word after the verb
 * must be a resource kind.
 */
const RESOURCE_LINE_RE =
  /^\s*([+~-])?\s*(create|add|delete|destroy|remove)\s+(bucket|database|volume|service|postgres(?:ql)?|redis|mysql|mongo(?:db)?)\b\s*["'`]?([^\s"'`,:()]+)?/i;

/**
 * @typedef {{ action: "create" | "delete", kind: string, name: string | undefined, source: string }} ResourceChange
 * @typedef {{ changes: Array<Record<string, unknown>>, diffLines: string[], destructive: boolean, environmentId: unknown, configEtag: unknown, sourceTree: unknown }} ParsedPlan
 */

/**
 * Validates the pinned plan written by `railway config plan --out` (the format
 * railwayapp/config reads: `changeSet.changes[]` with `kind`/`summary`, `diff`, `destructive`,
 * `configEtag`, `sourceTree`, `environmentId`). Throws on anything else, so a format change
 * stops the apply instead of slipping past the guard.
 * @param {unknown} json
 * @returns {ParsedPlan}
 */
export function parsePlan(json) {
  if (!json || typeof json !== "object") throw new Error("plan is not a JSON object");
  const plan = /** @type {Record<string, any>} */ (json);
  const changes = plan.changeSet?.changes;
  if (!Array.isArray(changes)) {
    throw new Error("plan has no changeSet.changes array (unrecognised format)");
  }
  if (plan.diff !== undefined && typeof plan.diff !== "string") {
    throw new Error("plan diff is not a string (unrecognised format)");
  }
  const diffLines = (plan.diff ?? "").split("\n").filter((/** @type {string} */ l) => l.trim());
  for (const [i, change] of changes.entries()) {
    if (!change || typeof change !== "object") throw new Error(`change ${i} is not an object`);
    // Each change must be readable from its own summary or address, or from the diff.
    if (typeof change.summary !== "string" && !resourceAddress(change) && diffLines.length === 0) {
      throw new Error(`change ${i} has no summary, address or diff line to check`);
    }
  }
  return {
    changes,
    diffLines,
    destructive: plan.destructive === true,
    environmentId: plan.environmentId,
    configEtag: plan.configEtag,
    sourceTree: plan.sourceTree,
  };
}

/**
 * Every whole-resource create/delete the plan contains that touches a protected kind, or a
 * resource whose name the file declares as a bucket, database or volume (Railway runs databases
 * as services, so the plan may call the Postgres "service Postgres").
 * @param {ParsedPlan} plan
 * @param {Iterable<string>} protectedNames
 * @returns {ResourceChange[]}
 */
export function protectedChanges(plan, protectedNames = []) {
  const names = new Set([...protectedNames].map((n) => n.toLowerCase()));
  /** @type {ResourceChange[]} */
  const found = [];
  const seen = new Set();
  const sources = [
    ...plan.changes.map((c) => describeChange(c)),
    ...plan.diffLines.filter((l) => /^\s*[+-]/.test(l)),
  ];
  for (const source of sources) {
    const m = RESOURCE_LINE_RE.exec(source);
    if (!m) continue;
    const [, sign, verb, rawKind, name] = m;
    if (sign === "~") continue;
    const action = /^(create|add)$/i.test(verb ?? "") ? "create" : "delete";
    const kind = normaliseKind(rawKind ?? "");
    const isProtected =
      PROTECTED_KINDS.includes(kind) || (name !== undefined && names.has(name.toLowerCase()));
    if (!isProtected) continue;
    const key = `${action}:${kind}:${name ?? ""}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ action, kind, name, source: source.trim() });
  }
  return found;
}

/** @param {Record<string, unknown>} change */
function describeChange(change) {
  if (typeof change.summary === "string" && RESOURCE_LINE_RE.test(change.summary)) {
    return change.summary;
  }
  // Fall back to "<kind> <address>" shapes such as kind "delete" + address "bucket.traces-blobs".
  const kind = typeof change.kind === "string" ? change.kind : "";
  const address = resourceAddress(change);
  if (address && /^(create|add|delete|destroy|remove)$/i.test(kind)) {
    const [type, ...rest] = address.split(".");
    return `${kind} ${type} ${rest.join(".")}`;
  }
  return typeof change.summary === "string" ? change.summary : kind;
}

/**
 * The first field that holds a graph address such as `bucket.traces-blobs`.
 * @param {Record<string, unknown>} change
 * @returns {string | undefined}
 */
function resourceAddress(change) {
  const found = Object.values(change).find(
    (v) => typeof v === "string" && /^(bucket|database|volume|service)\.[^\s]+$/.test(v),
  );
  return typeof found === "string" ? found : undefined;
}

/** @param {string} word */
function normaliseKind(word) {
  const lower = word.toLowerCase();
  return ENGINE_WORDS.includes(lower) ? "database" : lower;
}

/**
 * @param {ParsedPlan} plan
 * @param {{ allow?: Iterable<string>, protectedNames?: Iterable<string> }} [options]
 * @returns {{ blocked: ResourceChange[], allowed: ResourceChange[] }}
 */
export function guardPlan(plan, options = {}) {
  const allow = new Set([...(options.allow ?? [])].map((n) => n.toLowerCase()));
  const changes = protectedChanges(plan, options.protectedNames);
  return {
    blocked: changes.filter((c) => !c.name || !allow.has(c.name.toLowerCase())),
    allowed: changes.filter((c) => c.name && allow.has(c.name.toLowerCase())),
  };
}

/**
 * @param {{ status: string, head: string, originMain: string }} git
 * @returns {string[]}
 */
export function checkGit(git) {
  const problems = [];
  if (git.status.trim()) {
    problems.push("the working tree has uncommitted or untracked changes (git status --porcelain)");
  }
  if (git.head.trim() !== git.originMain.trim()) {
    problems.push(`HEAD (${git.head.trim()}) is not origin/main (${git.originMain.trim()})`);
  }
  return problems;
}

/**
 * @param {string[]} argv
 * @returns {{ environment?: string, allow: string[], dryRun: boolean, passthrough: string[], help: boolean }}
 */
export function parseArgs(argv) {
  /** @type {{ environment?: string, allow: string[], dryRun: boolean, passthrough: string[], help: boolean }} */
  const out = { allow: [], dryRun: false, passthrough: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--environment" || arg === "-e") out.environment = argv[++i];
    else if (arg.startsWith("--environment=")) out.environment = arg.slice("--environment=".length);
    else if (arg.startsWith("--allow=")) out.allow.push(...arg.slice(8).split(",").filter(Boolean));
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--yes" || arg === "--confirm-destructive") out.passthrough.push(arg);
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

/**
 * Names of the buckets, databases and volumes the file declares for an environment.
 * @param {string} environment
 * @returns {Promise<string[]>}
 */
async function declaredProtectedNames(environment) {
  const { createRailwayContext, project } = await import("railway/iac");
  const mod = await import("../.railway/railway.ts");
  const def = await mod.default(createRailwayContext({ environment }), project);
  return (def.resources ?? [])
    .flat()
    .filter((/** @type {{ type: string }} */ r) => PROTECTED_KINDS.includes(r.type))
    .map((/** @type {{ name: string }} */ r) => r.name);
}

/**
 * The environment to run `railway` with. railway/iac (3.17.0, `assertMinimumIacCliVersion`)
 * finds the CLI to version-check through `$_`, which the shell sets to the program it last
 * started: here that is `node`, so the SDK reads `v26.8.1`, fails to parse it and reports the
 * CLI as too old. Pointing `$_` at `railway` makes it check the CLI we actually run.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function railwayEnv(env) {
  return { ...env, _: "railway" };
}

/** @param {string[]} args */
function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.environment) {
    console.error(
      "usage: node scripts/railway-apply.mjs --environment <name> [--allow=<name>[,<name>]] [--dry-run] [--yes] [--confirm-destructive]",
    );
    process.exit(args.help ? 0 : 2);
  }

  git("fetch", "--quiet", "origin", "main");
  const gitProblems = checkGit({
    status: git("status", "--porcelain"),
    head: git("rev-parse", "HEAD"),
    originMain: git("rev-parse", "origin/main"),
  });
  if (gitProblems.length > 0) {
    for (const p of gitProblems) console.error(`railway-apply: refusing: ${p}`);
    process.exit(1);
  }

  const dir = mkdtempSync(join(tmpdir(), "railway-apply-"));
  const planFile = join(dir, "railway-plan.json");
  try {
    const plan = spawnSync(
      "railway",
      ["config", "plan", "--environment", args.environment, "--out", planFile],
      { stdio: "inherit", env: railwayEnv(process.env) },
    );
    if (plan.status !== 0) {
      console.error("railway-apply: railway config plan failed");
      process.exit(plan.status ?? 1);
    }

    const parsed = parsePlan(JSON.parse(readFileSync(planFile, "utf8")));
    const { blocked, allowed } = guardPlan(parsed, {
      allow: args.allow,
      protectedNames: await declaredProtectedNames(args.environment),
    });
    for (const c of allowed) console.error(`railway-apply: allowed by --allow: ${c.source}`);
    if (blocked.length > 0) {
      for (const c of blocked) console.error(`railway-apply: refusing: ${c.source}`);
      console.error(
        "railway-apply: the plan creates or destroys a bucket, database or volume. A create of an " +
          "existing bucket means it was deleted (docs/DEPLOY.md, Troubleshooting). If this is " +
          "intended, re-run with --allow=<name>.",
      );
      process.exit(1);
    }
    console.error(
      `railway-apply: guard passed (${parsed.changes.length} change(s)${parsed.destructive ? ", destructive" : ""})`,
    );
    if (args.dryRun) return;

    const apply = spawnSync(
      "railway",
      [
        "config",
        "apply",
        "--environment",
        args.environment,
        "--plan",
        planFile,
        ...args.passthrough,
      ],
      { stdio: "inherit", env: railwayEnv(process.env) },
    );
    process.exitCode = apply.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`railway-apply: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
