/**
 * Offline checks on `.railway/railway.ts` ([check-railway] in docs/plans/BETA_READINESS_PLAN.md
 * §I4). Evaluates the file for every environment with the `railway/iac` SDK, the same way the
 * Railway CLI does before it plans, and asserts on the compiled service configs. Never talks to
 * Railway.
 *
 *   node scripts/check-railway.ts            # config checks
 *   node scripts/check-railway.ts --built    # also require the build outputs the start commands run
 *
 * Node ≥ 24 runs it directly (type stripping).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRailwayContext,
  type ProjectDefinition,
  project,
  type ResourceNode,
  type ServiceNode,
  type VariableValue,
} from "railway/iac";
import { isSemver, meetsMinimumVersion } from "../packages/agent-protocol/src/version.ts";

export const ENVIRONMENTS = ["production", "staging"] as const;

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** What each service must declare. Services not listed still get every generic check. */
interface Expectation {
  healthcheckPath?: string;
  /** Exact replica count; processes that keep state in memory must stay at one. */
  numReplicas?: number;
}

export const EXPECTED_SERVICES: Record<string, Expectation> = {
  web: { healthcheckPath: "/api/health" },
  // The watchdog in apps/worker/src/health.ts relies on the restart policy.
  worker: { healthcheckPath: "/healthz", numReplicas: 1 },
  // The per-user in-flight cap is per process (apps/gateway/src/gateway.ts).
  gateway: { healthcheckPath: "/healthz", numReplicas: 1 },
};

/**
 * Files each service's build produces that its start command runs, directly or through a
 * launcher (`apps/web/scripts/start-standalone.mjs` imports the standalone server).
 */
export const BUILD_OUTPUTS: Record<string, string[]> = {
  web: ["apps/web/.next/standalone/apps/web/server.js"],
  worker: ["apps/worker/dist/index.js"],
  gateway: ["apps/gateway/dist/index.js"],
  errors: ["apps/errors/dist/index.js"],
};

/**
 * Data stores every environment must declare. One left out of `.railway/railway.ts` is deleted on
 * the next apply, with everything in it.
 */
export const EXPECTED_DATABASES = {
  /** The app's tables and queue. */
  app: "Postgres",
  /** The error tracker's issues and events. */
  errors: "errors-postgres",
} as const;
export const EXPECTED_BUCKETS = { app: "traces-blobs" } as const;

/** The off-site backup cron job (ops/backup, docs/RUNBOOK.md), declared once its schedule is set. */
export const BACKUP_SERVICE = "backup";
/** Values the owner sets on Railway (docs/RUNBOOK.md); never literals in the file. */
const BACKUP_PRESERVED = [
  "OFFSITE_BUCKET",
  "OFFSITE_ENDPOINT",
  "OFFSITE_ACCESS_KEY_ID",
  "OFFSITE_SECRET_ACCESS_KEY",
  "BACKUP_ALERT_WEBHOOK_URL",
  "BACKUP_HEARTBEAT_URL",
  "BACKUP_MAX_DELETE_PERCENT",
];
/** Variables of the backup job that reference a data store: `[resource address, output]`. */
const BACKUP_REFERENCES: Record<string, readonly [string, string]> = {
  DATABASE_URL: [`database.${EXPECTED_DATABASES.app}`, "DATABASE_URL"],
  ERRORS_DATABASE_URL: [`database.${EXPECTED_DATABASES.errors}`, "DATABASE_URL"],
  BUCKET: [`bucket.${EXPECTED_BUCKETS.app}`, "BUCKET"],
  ACCESS_KEY_ID: [`bucket.${EXPECTED_BUCKETS.app}`, "ACCESS_KEY_ID"],
  SECRET_ACCESS_KEY: [`bucket.${EXPECTED_BUCKETS.app}`, "SECRET_ACCESS_KEY"],
  ENDPOINT: [`bucket.${EXPECTED_BUCKETS.app}`, "ENDPOINT"],
};
/**
 * One-off overrides set by hand for a single run and then removed. Declared in the file, one
 * would outlive that run (preserve()) or switch a safety check off for good (a literal).
 */
const BACKUP_MANUAL_ONLY = ["BACKUP_FORCE_SYNC"];
/** Five cron fields; Railway schedules in UTC. */
const CRON_RE = /^\s*([\d*,/-]+)\s+([\d*,/-]+)\s+([\d*,/-]+)\s+([\d*,/-]+)\s+([\d*,/-]+)\s*$/;

/** Paths that only exist after a build; a start command may point into them only via BUILD_OUTPUTS. */
const BUILD_DIR_RE = /(^|\/)(dist|\.next)\//;

/** Variable names that must never hold a literal value in the file. */
const SECRET_NAME_RE = /SECRET|PASSWORD|TOKEN|PRIVATE|(^|_)KEY(_|$)|CREDENTIAL/;

/** Literal values that look like credentials, whatever the variable is called. */
const SECRET_VALUE_RES: RegExp[] = [
  /\b(sk|rk)_(live|test)_/,
  /\bwhsec_/,
  /\bgh[opsu]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
];

export interface RepoFacts {
  /** `packages/cli/package.json` version. */
  cliVersion: string;
  /** `REDACTOR_VERSION` without the `redact@` prefix. */
  redactorVersion: string;
  /** `apps/agent/package.json` version (published as `@traces-host/code`). */
  agentVersion: string;
  /** `.github/workflows/ci.yml`, which must run every Railway build command. */
  ciWorkflow: string;
  /** `apps/web/src/app/privacy/page.tsx`, which must state the off-site backup retention. */
  privacyPage: string;
  /** Whether a repo-relative path exists. */
  exists: (path: string) => boolean;
}

export interface CheckOptions {
  /** Require every BUILD_OUTPUTS file to exist (run after the Railway build commands). */
  built?: boolean;
}

export function readRepoFacts(root = ROOT): RepoFacts {
  const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const versionTs = readFileSync(join(root, "packages/redact/src/version.ts"), "utf8");
  const redactor = /REDACTOR_VERSION\s*=\s*"redact@([^"]+)"/.exec(versionTs)?.[1];
  if (!redactor) throw new Error("REDACTOR_VERSION not found in packages/redact/src/version.ts");
  return {
    cliVersion: json("packages/cli/package.json").version,
    redactorVersion: redactor,
    agentVersion: json("apps/agent/package.json").version,
    ciWorkflow: readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
    privacyPage: readFileSync(join(root, "apps/web/src/app/privacy/page.tsx"), "utf8"),
    exists: (path) => existsSync(join(root, path)),
  };
}

/** Evaluates `.railway/railway.ts` for one environment, as `railway config plan` would. */
export async function loadProject(environment: string): Promise<ProjectDefinition> {
  const mod = await import("../.railway/railway.ts");
  return mod.default(createRailwayContext({ environment }), project);
}

export function services(def: ProjectDefinition): ServiceNode[] {
  return resources(def).filter((r): r is ServiceNode => r.type === "service");
}

function resources(def: ProjectDefinition): ResourceNode[] {
  return (def.resources ?? []).flat();
}

function literal(value: VariableValue | undefined): string | undefined {
  return value?.type === "literal" && typeof value.value === "string" ? value.value : undefined;
}

/** `node <file>` → `<file>`; anything else → undefined. */
function nodeEntry(command: string): string | undefined {
  return /^node\s+(\S+)$/.exec(command.trim())?.[1];
}

/** Every problem with one environment's compiled config; empty when it passes. */
export function checkProject(
  def: ProjectDefinition,
  facts: RepoFacts,
  options: CheckOptions = {},
): string[] {
  const problems: string[] = [];
  const all = services(def);
  const byName = new Map(all.map((s) => [s.name, s]));

  const seen = new Set<string>();
  for (const r of resources(def)) {
    if (seen.has(r.address)) problems.push(`${r.address}: declared twice`);
    seen.add(r.address);
  }

  const declared = new Set(resources(def).map((r) => `${r.type} ${r.name}`));
  for (const name of Object.values(EXPECTED_DATABASES)) {
    if (!declared.has(`database ${name}`)) problems.push(`database ${name}: missing`);
  }
  for (const name of Object.values(EXPECTED_BUCKETS)) {
    if (!declared.has(`bucket ${name}`)) problems.push(`bucket ${name}: missing`);
  }

  for (const [name, expected] of Object.entries(EXPECTED_SERVICES)) {
    const svc = byName.get(name);
    if (!svc) {
      problems.push(`service ${name}: missing`);
      continue;
    }
    if (expected.healthcheckPath && svc.deploy?.healthcheckPath !== expected.healthcheckPath) {
      problems.push(
        `service ${name}: healthcheck is ${svc.deploy?.healthcheckPath ?? "unset"}, expected ${expected.healthcheckPath}`,
      );
    }
    if (expected.numReplicas !== undefined && svc.deploy?.numReplicas !== expected.numReplicas) {
      problems.push(
        `service ${name}: replicas is ${svc.deploy?.numReplicas ?? "unset"}, expected ${expected.numReplicas}`,
      );
    }
  }

  for (const svc of all) {
    const where = `service ${svc.name}`;

    // Railway deploys a commit only after its GitHub checks (CI) pass.
    if (svc.source?.type === "github" && svc.source.checkSuites !== true) {
      problems.push(`${where}: GitHub source without checkSuites: true (deploys would skip CI)`);
    }
    if (svc.build?.buildCommand && svc.source?.type !== "github") {
      problems.push(`${where}: builds from the repo but has no GitHub source`);
    }

    // Long-running services restart whenever they exit (Railway's default gives up after 10
    // failures); cron jobs run once per schedule and must not loop.
    const cron = svc.deploy?.cronSchedule;
    const restart = svc.deploy?.restartPolicyType ?? "unset";
    if (cron && restart !== "NEVER") {
      problems.push(`${where}: cron service with restart policy ${restart}, expected NEVER`);
    } else if (!cron && restart !== "ALWAYS") {
      problems.push(`${where}: restart policy is ${restart}, expected ALWAYS`);
    }
    const expectedPath = EXPECTED_SERVICES[svc.name]?.healthcheckPath;
    if (!cron && !expectedPath && svc.source?.type === "github" && !svc.deploy?.healthcheckPath) {
      problems.push(`${where}: long-running service without a healthcheck`);
    }

    // CI must build exactly what Railway builds.
    const build = svc.build?.buildCommand;
    if (build && !facts.ciWorkflow.includes(build)) {
      problems.push(`${where}: build command "${build}" is not run by .github/workflows/ci.yml`);
    }

    const commands = [
      ...(svc.deploy?.startCommand ? [["start", svc.deploy.startCommand] as const] : []),
      ...(svc.deploy?.preDeployCommand ?? []).map((c) => ["preDeploy", c] as const),
    ];
    for (const [kind, command] of commands) {
      const entry = nodeEntry(command);
      if (!entry) continue;
      const outputs = BUILD_OUTPUTS[svc.name] ?? [];
      if (outputs.includes(entry)) continue;
      if (BUILD_DIR_RE.test(entry)) {
        problems.push(`${where}: ${kind} runs ${entry}, which is not a known build output`);
      } else if (!facts.exists(entry)) {
        problems.push(`${where}: ${kind} runs ${entry}, which does not exist`);
      }
    }
    if (options.built) {
      for (const output of BUILD_OUTPUTS[svc.name] ?? []) {
        if (!facts.exists(output)) problems.push(`${where}: build output ${output} is missing`);
      }
    }
  }

  const backup = byName.get(BACKUP_SERVICE);
  if (backup) problems.push(...checkBackup(backup, facts));

  // No literal secrets anywhere (services and databases).
  for (const r of resources(def)) {
    if (r.type !== "service" && r.type !== "database") continue;
    for (const [key, value] of Object.entries(r.variables ?? {})) {
      const text =
        literal(value) ??
        (value.type === "raw" && typeof value.value.value === "string"
          ? value.value.value
          : undefined);
      if (text === undefined) continue;
      if (SECRET_NAME_RE.test(key)) {
        problems.push(`${r.address}: ${key} is a literal; use preserve() or a reference`);
      } else if (SECRET_VALUE_RES.some((re) => re.test(text))) {
        problems.push(`${r.address}: ${key} looks like a credential; use preserve()`);
      }
    }
  }

  // Minimum client versions can't point past the versions in the repo (AGENTS.md §5).
  const web = byName.get("web");
  const gateway = byName.get("gateway");
  const minimums: Array<[string, ServiceNode | undefined, string, string]> = [
    ["MIN_CLI_VERSION", web, facts.cliVersion, "packages/cli/package.json"],
    ["MIN_REDACTOR_VERSION", web, facts.redactorVersion, "REDACTOR_VERSION"],
    ["MIN_AGENT_VERSION", web, facts.agentVersion, "apps/agent/package.json"],
    ["MIN_AGENT_VERSION", gateway, facts.agentVersion, "apps/agent/package.json"],
  ];
  for (const [key, svc, repoVersion, source] of minimums) {
    if (!svc) continue;
    const min = literal(svc.variables?.[key]);
    if (min === undefined) {
      problems.push(`service ${svc.name}: ${key} must be a literal version`);
    } else if (!isSemver(min)) {
      problems.push(`service ${svc.name}: ${key}=${min} is not semver`);
    } else if (!meetsMinimumVersion(repoVersion, min)) {
      problems.push(`service ${svc.name}: ${key}=${min} is above ${source} (${repoVersion})`);
    }
  }
  const webAgent = literal(web?.variables?.MIN_AGENT_VERSION);
  const gatewayAgent = literal(gateway?.variables?.MIN_AGENT_VERSION);
  if (web && gateway && webAgent !== gatewayAgent) {
    problems.push(
      `MIN_AGENT_VERSION differs between web (${webAgent}) and gateway (${gatewayAgent})`,
    );
  }

  return problems;
}

function checkBackup(svc: ServiceNode, facts: RepoFacts): string[] {
  const problems: string[] = [];
  const where = `service ${svc.name}`;
  const cron = svc.deploy?.cronSchedule;
  if (!cron || !CRON_RE.test(cron)) {
    problems.push(`${where}: cronSchedule "${cron ?? ""}" is not a five-field cron expression`);
  }
  if (svc.build?.builder !== "DOCKERFILE") {
    problems.push(`${where}: builder is ${svc.build?.builder ?? "unset"}, expected DOCKERFILE`);
  }
  const dockerfile = svc.build?.dockerfilePath;
  if (!dockerfile || !facts.exists(dockerfile)) {
    problems.push(`${where}: dockerfilePath ${dockerfile ?? "unset"} does not exist`);
  }
  if (!svc.build?.watchPatterns?.includes("/ops/backup/**")) {
    problems.push(`${where}: watchPatterns must include /ops/backup/**`);
  }
  for (const key of BACKUP_PRESERVED) {
    if (svc.variables?.[key]?.type !== "preserve") {
      problems.push(`${where}: ${key} must be preserve()`);
    }
  }
  // Both databases and the bucket, each by reference so rotated credentials propagate.
  for (const [key, [resource, output]] of Object.entries(BACKUP_REFERENCES)) {
    const value = svc.variables?.[key];
    if (value?.type !== "reference" || value.resource !== resource || value.output !== output) {
      problems.push(`${where}: ${key} must reference ${output} of ${resource}`);
    }
  }
  for (const key of BACKUP_MANUAL_ONLY) {
    if (svc.variables?.[key]) {
      problems.push(`${where}: ${key} is a one-off override; set it by hand, not in the file`);
    }
  }
  // Running backups the Privacy page doesn't mention would make it wrong (AGENTS.md §8).
  for (const name of ["OFFSITE_BACKUP_PROVIDER", "OFFSITE_BACKUP_RETENTION"]) {
    const value = new RegExp(`const ${name}\\s*=\\s*("[^"]+"|null)`).exec(facts.privacyPage)?.[1];
    if (!value || value === "null") {
      problems.push(`${where}: set ${name} in apps/web/src/app/privacy/page.tsx`);
    }
  }
  return problems;
}

/** Runs every check for every environment. */
export async function checkRailway(
  options: CheckOptions = {},
  facts = readRepoFacts(),
): Promise<string[]> {
  const problems: string[] = [];
  for (const environment of ENVIRONMENTS) {
    const def = await loadProject(environment);
    problems.push(...checkProject(def, facts, options).map((p) => `[${environment}] ${p}`));
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = await checkRailway({ built: process.argv.includes("--built") });
  if (problems.length > 0) {
    for (const p of problems) console.error(`check-railway: ${p}`);
    process.exit(1);
  }
  console.log(`check-railway: ok (${ENVIRONMENTS.join(", ")})`);
}
