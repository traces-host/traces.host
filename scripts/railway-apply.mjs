#!/usr/bin/env node
/**
 * The only way to apply `.railway/railway.ts` (AGENTS.md §9, docs/DEPLOY.md; plan:
 * docs/plans/BETA_READINESS_PLAN.md §I1). Production's first bucket was lost on 2026-11-29, and
 * the file owns the whole environment, so this refuses to apply unless:
 *
 *   1. the working tree is clean and HEAD is origin/main (no stray worktree edits get applied);
 *   2. every change in the plan is positively known to be harmless (a variable set, an in-place
 *      update, or a new service or group), except ones named with `--allow=<name>`. Creating,
 *      deleting or replacing a bucket, database or volume, deleting or replacing anything, any
 *      change the plan flags destructive, and any change the guard can't read are refused. A plan
 *      that wants to *create* the bucket means the bucket is gone; see docs/DEPLOY.md,
 *      Troubleshooting, before doing anything.
 *   3. the plan file has the shape this script knows; anything else is refused (fail closed).
 *
 * The fixtures in scripts/test/fixtures are hand-written from that shape: railway/iac 3.17.0 only
 * ships the authoring SDK (the plan engine is in the Rust CLI), so no real plan output was read.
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

/**
 * Resource kinds a plan may create without `--allow`, unless the name is one the file declares as
 * a bucket, database or volume. Together with PROTECTED_KINDS these are railway/iac's
 * `ResourceType`s (3.17.0); anything else a plan creates is refused until someone reads it.
 */
export const SAFE_CREATE_KINDS = ["service", "group"];

const RESOURCE_KINDS = [...PROTECTED_KINDS, ...SAFE_CREATE_KINDS];

/** Database engines the plan may name instead of "database". */
const ENGINE_WORDS = ["postgres", "postgresql", "redis", "mysql", "mongo", "mongodb"];

/**
 * The verbs the guard understands, in a change's `kind` or at the start of its summary or a diff
 * line. Any other verb makes the change unclassifiable, which refuses it.
 * @type {Map<string, Action>}
 */
const VERBS = new Map([
  ["create", "create"],
  ["add", "create"],
  ["set", "update"],
  ["update", "update"],
  ["change", "update"],
  ["modify", "update"],
  ["delete", "delete"],
  ["destroy", "delete"],
  ["remove", "delete"],
  ["unset", "delete"],
  ["drop", "delete"],
  ["detach", "delete"],
  ["replace", "replace"],
  ["recreate", "replace"],
]);

/** When a change's `kind` and summary disagree, the more dangerous reading wins. */
const SEVERITY = { update: 0, create: 1, delete: 2, replace: 3, unknown: 4 };

/**
 * `<sign> <Verb> <rest>`, as the CLI words a change summary or a diff line:
 * `+ Create bucket traces-blobs`, `- Delete volume pg-data`, `~ Set variable BUCKET on web`,
 * `-/+ Replace service web`.
 */
const LINE_RE = /^\s*(?:(-\/\+|\+\/-|[+~-])\s*)?([A-Za-z]+)\b\s*(.*)$/;

/** `Plan: 1 to add, 0 to change, 0 to destroy`. */
const HEADER_RE = /(\d+)\s+to\s+add\D+(\d+)\s+to\s+change\D+(\d+)\s+to\s+destroy/i;

/**
 * @typedef {"create" | "update" | "delete" | "replace" | "unknown"} Action
 * @typedef {{ action: Action, target: "resource" | "variable" | "unknown", kind: string | undefined, name: string | undefined, destructive: boolean, source: string }} PlanChange
 * @typedef {PlanChange & { reason: string }} BlockedChange
 * @typedef {{ changes: Array<Record<string, unknown>>, diffLines: string[], destructive: boolean, environmentId: unknown, configEtag: unknown, sourceTree: unknown }} ParsedPlan
 */

/**
 * Validates the pinned plan written by `railway config plan --out` (the format
 * railwayapp/config reads: `changeSet.changes[]` with `kind`/`summary`, `diff`, `destructive`,
 * `configEtag`, `sourceTree`, `environmentId`; the CLI's JSON envelope also carries `ok` and
 * `diagnostics`). Throws on anything else, so a format change stops the apply instead of
 * slipping past the guard.
 * @param {unknown} json
 * @returns {ParsedPlan}
 */
export function parsePlan(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("plan is not a JSON object");
  }
  const plan = /** @type {Record<string, any>} */ (json);
  if (plan.ok === false) throw new Error("the plan reports ok: false");
  if (plan.diagnostics !== undefined && plan.diagnostics !== null) {
    if (!Array.isArray(plan.diagnostics)) {
      throw new Error("plan diagnostics is not an array (unrecognised format)");
    }
    const errors = plan.diagnostics.filter(
      (/** @type {any} */ d) => !d || typeof d !== "object" || d.severity !== "warning",
    );
    if (errors.length > 0) {
      throw new Error(`the plan has ${errors.length} diagnostic(s) that aren't warnings`);
    }
  }
  const changes = plan.changeSet?.changes;
  if (!Array.isArray(changes)) {
    throw new Error("plan has no changeSet.changes array (unrecognised format)");
  }
  if (typeof plan.destructive !== "boolean") {
    throw new Error("plan has no boolean destructive flag (unrecognised format)");
  }
  if (plan.diff !== undefined && plan.diff !== null && typeof plan.diff !== "string") {
    throw new Error("plan diff is not a string (unrecognised format)");
  }
  const diffLines = (plan.diff ?? "").split("\n").filter((/** @type {string} */ l) => l.trim());
  for (const [i, change] of changes.entries()) {
    if (!change || typeof change !== "object" || Array.isArray(change)) {
      throw new Error(`change ${i} is not an object`);
    }
    if (typeof change.kind !== "string" && typeof change.summary !== "string") {
      throw new Error(`change ${i} has neither a kind nor a summary (unrecognised format)`);
    }
  }
  return {
    changes,
    diffLines,
    destructive: plan.destructive,
    environmentId: plan.environmentId,
    configEtag: plan.configEtag,
    sourceTree: plan.sourceTree,
  };
}

/**
 * Reads one summary or diff line. Returns undefined when it doesn't start with a verb the guard
 * knows.
 * @param {string} text
 * @returns {{ action: Action, target: PlanChange["target"], kind: string | undefined, name: string | undefined } | undefined}
 */
function parseLine(text) {
  const m = LINE_RE.exec(text);
  const action = m ? VERBS.get((m[2] ?? "").toLowerCase()) : undefined;
  if (!m || !action) return undefined;
  const words = (m[3] ?? "").split(/\s+/).map(cleanWord).filter(Boolean);
  const first = (words[0] ?? "").toLowerCase();
  if (first === "variable" || first === "variables") {
    return { action, target: "variable", kind: "variable", name: words[1] };
  }
  const kind = normaliseKind(first);
  if (RESOURCE_KINDS.includes(kind)) return { action, target: "resource", kind, name: words[1] };
  // A verb the guard knows, applied to something it doesn't: keep the words so `--allow` can
  // name it, but never treat it as harmless.
  return { action, target: "unknown", kind: first || undefined, name: words[1] };
}

/** @param {string} word */
function cleanWord(word) {
  return word.replace(/^["'`(]+|["'`,:;()]+$/g, "");
}

/** @param {string} word */
function normaliseKind(word) {
  const lower = word.toLowerCase();
  return ENGINE_WORDS.includes(lower) ? "database" : lower;
}

/**
 * The first field that holds a graph address such as `bucket.traces-blobs`.
 * @param {Record<string, unknown>} change
 * @returns {string | undefined}
 */
function resourceAddress(change) {
  const found = Object.values(change).find(
    (v) => typeof v === "string" && /^(bucket|database|volume|service|group)\.\S+$/.test(v),
  );
  return typeof found === "string" ? found : undefined;
}

/**
 * Reads one entry of `changeSet.changes`. The change's `kind`, its summary and its address are
 * read separately and the most dangerous reading wins; a kind or summary the guard can't read
 * makes the action "unknown".
 * @param {Record<string, unknown>} change
 * @param {number} index
 * @returns {PlanChange}
 */
export function classifyChange(change, index) {
  /** @type {Action[]} */
  const actions = [];
  if (typeof change.kind === "string") {
    actions.push(VERBS.get(change.kind.toLowerCase()) ?? "unknown");
  }
  const summary = typeof change.summary === "string" ? change.summary : undefined;
  const parsed = summary === undefined ? undefined : parseLine(summary);
  if (summary !== undefined) actions.push(parsed?.action ?? "unknown");
  const action = actions.reduce(
    (worst, a) => (SEVERITY[a] > SEVERITY[worst] ? a : worst),
    /** @type {Action} */ (actions.length > 0 ? "update" : "unknown"),
  );

  /** @type {Pick<PlanChange, "target" | "kind" | "name">} */
  let what = { target: "unknown", kind: parsed?.kind, name: parsed?.name };
  if (parsed && parsed.target !== "unknown") {
    what = { target: parsed.target, kind: parsed.kind, name: parsed.name };
  } else {
    const address = resourceAddress(change);
    if (address) {
      const [type = "", ...rest] = address.split(".");
      what = { target: "resource", kind: type, name: rest.join(".") };
    }
  }
  const label = summary ?? [change.kind, resourceAddress(change)].filter(Boolean).join(" ");
  return {
    action,
    ...what,
    destructive: change.destructive === true || action === "delete" || action === "replace",
    source: `change ${index}: ${label}`,
  };
}

/**
 * Why a change needs `--allow`, or undefined when it is positively known to be harmless: a
 * variable set, an in-place update, or the creation of a service or group whose name isn't a
 * declared bucket, database or volume.
 * @param {PlanChange} c
 * @param {Set<string>} protectedNames lower-cased
 * @returns {string | undefined}
 */
function blockReason(c, protectedNames) {
  if (c.action === "unknown") return "the guard can't tell what this change does";
  if (c.target === "unknown") {
    return c.kind
      ? `the guard doesn't know what a "${c.kind}" is`
      : "the guard can't tell what this change touches";
  }
  const declared = c.name !== undefined && protectedNames.has(c.name.toLowerCase());
  if (c.target === "resource") {
    if (c.action === "delete") return `deletes a ${c.kind}`;
    if (c.action === "replace") return `replaces a ${c.kind}`;
    if (c.action === "create") {
      if (!c.name) return `creates a ${c.kind} the guard can't name`;
      if (PROTECTED_KINDS.includes(c.kind ?? "")) {
        return `creates a ${c.kind}; if it already existed, it was deleted`;
      }
      if (declared)
        return `creates ${c.name}, which the file declares as a bucket, database or volume`;
      if (!SAFE_CREATE_KINDS.includes(c.kind ?? "")) return `creates a ${c.kind}`;
    }
  } else if (c.action === "delete" || c.action === "replace") {
    return `${c.action === "delete" ? "deletes" : "replaces"} a variable`;
  }
  if (c.destructive) return "the plan flags this change as destructive";
  return undefined;
}

/**
 * Every change in the plan that needs `--allow`, plus problems no `--allow` can clear (the plan
 * claims more than the guard can see). The structured `changeSet` is the source of truth, and
 * every entry must be positively classified as harmless; signed diff lines the guard can read
 * are checked the same way, so a change missing from `changeSet` still counts.
 * @param {ParsedPlan} plan
 * @param {{ allow?: Iterable<string>, protectedNames?: Iterable<string> }} [options]
 * @returns {{ blocked: BlockedChange[], allowed: BlockedChange[], problems: string[] }}
 */
export function guardPlan(plan, options = {}) {
  const allow = new Set([...(options.allow ?? [])].map((n) => n.toLowerCase()));
  const names = new Set([...(options.protectedNames ?? [])].map((n) => n.toLowerCase()));

  /** @type {PlanChange[]} */
  const changes = plan.changes.map((c, i) => classifyChange(c, i));
  const key = (/** @type {PlanChange} */ c) =>
    `${c.action}:${c.target}:${c.kind ?? ""}:${c.name ?? ""}`.toLowerCase();
  const seen = new Set(changes.map(key));
  for (const line of plan.diffLines) {
    if (!/^\s*[+~-]/.test(line)) continue;
    const parsed = parseLine(line);
    if (!parsed) continue;
    const change = {
      ...parsed,
      destructive: parsed.action === "delete" || parsed.action === "replace",
      source: `diff: ${line.trim()}`,
    };
    if (seen.has(key(change))) continue;
    seen.add(key(change));
    changes.push(change);
  }

  /** @type {BlockedChange[]} */
  const blocked = [];
  /** @type {BlockedChange[]} */
  const allowed = [];
  for (const c of changes) {
    const reason = blockReason(c, names);
    if (reason === undefined) continue;
    const entry = { ...c, reason };
    if (c.name !== undefined && allow.has(c.name.toLowerCase())) allowed.push(entry);
    else blocked.push(entry);
  }

  /** @type {string[]} */
  const problems = [];
  if (plan.destructive && !changes.some((c) => c.destructive)) {
    problems.push(
      "the plan is flagged destructive, but the guard can't find the change that makes it so",
    );
  }
  const header = plan.diffLines.map((l) => HEADER_RE.exec(l)).find(Boolean);
  if (header) {
    const resources = changes.filter((c) => c.target === "resource");
    const count = (/** @type {Action[]} */ actions) =>
      resources.filter((c) => actions.includes(c.action)).length;
    const toAdd = Number(header[1]);
    const toDestroy = Number(header[3]);
    if (toAdd > count(["create", "replace"])) {
      problems.push(`the plan adds ${toAdd} resource(s), but the guard can only see what some are`);
    }
    if (toDestroy > count(["delete", "replace"])) {
      problems.push(
        `the plan destroys ${toDestroy} resource(s), but the guard can only see what some are`,
      );
    }
  }
  return { blocked, allowed, problems };
}

/**
 * What to print for a guard result, and whether the apply may go ahead.
 * @param {ReturnType<typeof guardPlan>} result
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function guardReport({ blocked, allowed, problems }) {
  const lines = [
    ...allowed.map((c) => `allowed by --allow=${c.name}: ${c.source} (${c.reason})`),
    ...blocked.map(
      (c) =>
        `refusing: ${c.source} (${c.reason}${c.name ? `; --allow=${c.name} to apply it` : ""})`,
    ),
    ...problems.map((p) => `refusing: ${p}`),
  ];
  if (blocked.length > 0 || problems.length > 0) {
    lines.push(
      "the plan does something the guard can't prove harmless. A create of an existing bucket, " +
        "database or volume means it was deleted (docs/DEPLOY.md, Troubleshooting). Read the plan; " +
        "if every refused change is intended, re-run with --allow=<name> for each. A change the " +
        "guard can't name, or a problem above, means the plan format changed: update this script " +
        "and its fixtures rather than applying by hand.",
    );
  }
  return { ok: blocked.length === 0 && problems.length === 0, lines };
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
 * Names of the buckets, databases and volumes a compiled project declares, including volumes
 * declared inline on a service (`volumeMounts: { "/backups": volume(...) }`), which railway/iac
 * puts in the service's `volumeAttachments` rather than in `resources`.
 * @param {{ resources?: unknown[] }} def
 * @returns {string[]}
 */
export function protectedNamesOf(def) {
  /** @type {Array<{ type: string, name: string, volumeAttachments?: Record<string, { volume: string }> }>} */
  const all = /** @type {any} */ ((def.resources ?? []).flat());
  const names = new Set(all.filter((r) => PROTECTED_KINDS.includes(r.type)).map((r) => r.name));
  for (const r of all) {
    for (const [name, attachment] of Object.entries(r.volumeAttachments ?? {})) {
      names.add(name);
      if (attachment.volume.startsWith("volume.")) names.add(attachment.volume.slice(7));
    }
  }
  return [...names];
}

/**
 * Names of the buckets, databases and volumes the file declares for an environment.
 * @param {string} environment
 * @returns {Promise<string[]>}
 */
export async function declaredProtectedNames(environment) {
  const { createRailwayContext, project } = await import("railway/iac");
  const mod = await import("../.railway/railway.ts");
  return protectedNamesOf(await mod.default(createRailwayContext({ environment }), project));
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
      process.exitCode = plan.status ?? 1;
      return;
    }

    const parsed = parsePlan(JSON.parse(readFileSync(planFile, "utf8")));
    const report = guardReport(
      guardPlan(parsed, {
        allow: args.allow,
        protectedNames: await declaredProtectedNames(args.environment),
      }),
    );
    for (const line of report.lines) console.error(`railway-apply: ${line}`);
    if (!report.ok) {
      process.exitCode = 1;
      return;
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
