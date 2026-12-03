import type { ProjectDefinition, ServiceNode } from "railway/iac";
import { describe, expect, it } from "vitest";
import { BACKUP_CRON_SCHEDULE, backupService } from "../../.railway/railway.ts";
import {
  BUILD_OUTPUTS,
  checkProject,
  checkRailway,
  ENVIRONMENTS,
  EXPECTED_BUCKETS,
  EXPECTED_DATABASES,
  loadProject,
  type RepoFacts,
  readRepoFacts,
  services,
} from "../check-railway.ts";

/** Repo facts with every file present, so tests don't depend on a local build. */
function facts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  const real = readRepoFacts();
  return { ...real, exists: () => true, ...overrides };
}

async function compiled(environment = "production"): Promise<ProjectDefinition> {
  return structuredClone(await loadProject(environment));
}

function svc(def: ProjectDefinition, name: string): ServiceNode {
  const found = services(def).find((s) => s.name === name);
  if (!found) throw new Error(`no service ${name}`);
  return found;
}

describe("check-railway", () => {
  it("passes for the committed file in every environment", async () => {
    expect(await checkRailway()).toEqual([]);
    for (const environment of ENVIRONMENTS) {
      expect(checkProject(await compiled(environment), facts())).toEqual([]);
    }
  });

  it("requires checkSuites on every GitHub source", async () => {
    const def = await compiled();
    delete svc(def, "worker").source!.checkSuites;
    expect(checkProject(def, facts())).toEqual([
      "service worker: GitHub source without checkSuites: true (deploys would skip CI)",
    ]);
  });

  it("requires a GitHub source on every service that builds from the repo", async () => {
    const def = await compiled();
    delete svc(def, "errors").source;
    expect(checkProject(def, facts())).toContain(
      "service errors: builds from the repo but has no GitHub source",
    );
  });

  it("requires the expected healthchecks", async () => {
    const def = await compiled();
    delete svc(def, "gateway").deploy!.healthcheckPath;
    expect(checkProject(def, facts())).toEqual([
      "service gateway: healthcheck is unset, expected /healthz",
    ]);
  });

  it("requires the restart policy, the worker healthcheck and single replicas", async () => {
    const def = await compiled();
    delete svc(def, "web").deploy!.restartPolicyType;
    svc(def, "gateway").deploy!.restartPolicyType = "ON_FAILURE";
    delete svc(def, "worker").deploy!.healthcheckPath;
    svc(def, "worker").deploy!.numReplicas = 2;
    expect(checkProject(def, facts())).toEqual([
      "service worker: healthcheck is unset, expected /healthz",
      "service worker: replicas is 2, expected 1",
      "service web: restart policy is unset, expected ALWAYS",
      "service gateway: restart policy is ON_FAILURE, expected ALWAYS",
    ]);
  });

  it("requires a healthcheck on every long-running service", async () => {
    const def = await compiled();
    def.resources = [
      ...(def.resources ?? []).flat(),
      { ...structuredClone(svc(def, "worker")), name: "extra", address: "service.extra" },
    ];
    delete svc(def, "extra").deploy!.healthcheckPath;
    expect(checkProject(def, facts())).toEqual([
      "service extra: long-running service without a healthcheck",
      "service extra: start runs apps/worker/dist/index.js, which is not a known build output",
    ]);
  });

  it("requires cron services to never restart", async () => {
    const def = await compiled();
    svc(def, "worker").deploy!.cronSchedule = "0 4 * * *";
    expect(checkProject(def, facts())).toEqual([
      "service worker: cron service with restart policy ALWAYS, expected NEVER",
    ]);
  });

  it("requires CI to run every Railway build command", async () => {
    const def = await compiled();
    svc(def, "web").build!.buildCommand = "pnpm --filter @traces-host/web build:other";
    expect(checkProject(def, facts())).toEqual([
      'service web: build command "pnpm --filter @traces-host/web build:other" is not run by .github/workflows/ci.yml',
    ]);
  });

  it("checks start and pre-deploy entry files", async () => {
    const def = await compiled();
    svc(def, "worker").deploy!.startCommand = "node apps/worker/dist/index.mjs";
    svc(def, "web").deploy!.preDeployCommand = ["node packages/core-server/scripts/nope.ts"];
    const exists = (path: string) => !path.endsWith("nope.ts");
    expect(checkProject(def, facts({ exists }))).toEqual([
      "service web: preDeploy runs packages/core-server/scripts/nope.ts, which does not exist",
      "service worker: start runs apps/worker/dist/index.mjs, which is not a known build output",
    ]);
  });

  it("with --built, requires the build outputs on disk", async () => {
    const def = await compiled();
    const missing = BUILD_OUTPUTS.gateway![0]!;
    const exists = (path: string) => path !== missing;
    expect(checkProject(def, facts({ exists }), { built: true })).toEqual([
      `service gateway: build output ${missing} is missing`,
    ]);
    expect(checkProject(def, facts({ exists }))).toEqual([]);
  });

  it("rejects literal secrets by name and by value", async () => {
    const def = await compiled();
    const env = svc(def, "worker").variables!;
    env.SECRETS_ENCRYPTION_KEY = { type: "literal", value: "abc" };
    env.SOME_URL = { type: "literal", value: "postgres://user:hunter2@host:5432/db" };
    env.NOTE = { type: "literal", value: "sk_live_123" };
    env.LOG_LEVEL = { type: "literal", value: "info" };
    expect(checkProject(def, facts())).toEqual([
      "service.worker: SECRETS_ENCRYPTION_KEY is a literal; use preserve() or a reference",
      "service.worker: SOME_URL looks like a credential; use preserve()",
      "service.worker: NOTE looks like a credential; use preserve()",
    ]);
  });

  it("keeps minimum versions at or below the repo's versions", async () => {
    const def = await compiled();
    const ok = facts({ cliVersion: "0.3.0", redactorVersion: "0.2.0", agentVersion: "0.1.1" });
    const web = svc(def, "web").variables!;
    const gateway = svc(def, "gateway").variables!;

    web.MIN_CLI_VERSION = { type: "literal", value: "0.3.0" };
    web.MIN_REDACTOR_VERSION = { type: "literal", value: "0.2.0" };
    web.MIN_AGENT_VERSION = { type: "literal", value: "0.1.1" };
    gateway.MIN_AGENT_VERSION = { type: "literal", value: "0.1.1" };
    expect(checkProject(def, ok)).toEqual([]);

    web.MIN_CLI_VERSION = { type: "literal", value: "0.4.0" };
    web.MIN_REDACTOR_VERSION = { type: "literal", value: "0.3.0" };
    web.MIN_AGENT_VERSION = { type: "literal", value: "0.2.0" };
    gateway.MIN_AGENT_VERSION = { type: "literal", value: "0.2.0" };
    expect(checkProject(def, ok)).toEqual([
      "service web: MIN_CLI_VERSION=0.4.0 is above packages/cli/package.json (0.3.0)",
      "service web: MIN_REDACTOR_VERSION=0.3.0 is above REDACTOR_VERSION (0.2.0)",
      "service web: MIN_AGENT_VERSION=0.2.0 is above apps/agent/package.json (0.1.1)",
      "service gateway: MIN_AGENT_VERSION=0.2.0 is above apps/agent/package.json (0.1.1)",
    ]);
  });

  it("requires semver minimums that web and the gateway share", async () => {
    const def = await compiled();
    svc(def, "web").variables!.MIN_CLI_VERSION = { type: "preserve" };
    svc(def, "web").variables!.MIN_REDACTOR_VERSION = { type: "literal", value: "latest" };
    svc(def, "gateway").variables!.MIN_AGENT_VERSION = { type: "literal", value: "0.0.1" };
    expect(checkProject(def, facts())).toEqual([
      "service web: MIN_CLI_VERSION must be a literal version",
      "service web: MIN_REDACTOR_VERSION=latest is not semver",
      "MIN_AGENT_VERSION differs between web (0.1.0) and gateway (0.0.1)",
    ]);
  });

  it("reports a missing expected service", async () => {
    const def = await compiled();
    def.resources = (def.resources ?? []).flat().filter((r) => r.name !== "gateway");
    expect(checkProject(def, facts())).toContain("service gateway: missing");
  });

  it("declares both databases and the bucket in every environment", async () => {
    for (const environment of ENVIRONMENTS) {
      const names = (await compiled(environment)).resources!.flat().map((r) => r.address);
      expect(names).toEqual(
        expect.arrayContaining([
          `database.${EXPECTED_DATABASES.app}`,
          `database.${EXPECTED_DATABASES.errors}`,
          `bucket.${EXPECTED_BUCKETS.app}`,
        ]),
      );
    }
  });

  it("reports a missing database or bucket", async () => {
    const def = await compiled();
    const dropped = new Set(["errors-postgres", "traces-blobs"]);
    def.resources = (def.resources ?? []).flat().filter((r) => !dropped.has(r.name));
    expect(checkProject(def, facts())).toEqual([
      "database errors-postgres: missing",
      "bucket traces-blobs: missing",
    ]);

    // A service of the same name doesn't stand in for the database.
    const renamed = await compiled();
    renamed.resources = (renamed.resources ?? [])
      .flat()
      .filter((r) => r.name !== "Postgres")
      .concat({
        ...structuredClone(svc(renamed, "worker")),
        name: "Postgres",
        address: "service.Postgres",
      });
    expect(checkProject(renamed, facts())).toContain("database Postgres: missing");
  });

  describe("backup service", () => {
    const FILLED = facts({
      privacyPage:
        'const OFFSITE_BACKUP_PROVIDER = "Example Storage" as string | null;\n' +
        'const OFFSITE_BACKUP_RETENTION = "for 30 days" as string | null;',
    });

    /** The committed project plus the backup service as the owner would switch it on. */
    async function withBackup(
      schedule = "0 4 * * *",
      environment = "production",
    ): Promise<ProjectDefinition> {
      const def = await loadProject(environment);
      const all = (def.resources ?? []).flat();
      const find = (type: string, name: string) => {
        const found = all.find((r) => r.type === type && r.name === name);
        if (!found) throw new Error(`no ${type} ${name}`);
        return found as never;
      };
      const sources = {
        db: find("database", EXPECTED_DATABASES.app),
        errorsDb: find("database", EXPECTED_DATABASES.errors),
        storage: find("bucket", EXPECTED_BUCKETS.app),
      };
      return structuredClone({ ...def, resources: [...all, backupService(sources, schedule)] });
    }

    it("is not declared until the owner sets the schedule", async () => {
      expect(BACKUP_CRON_SCHEDULE).toBeUndefined();
      for (const environment of ENVIRONMENTS) {
        expect(services(await compiled(environment)).map((s) => s.name)).not.toContain("backup");
      }
    });

    it("passes as defined once switched on and the Privacy page states it", async () => {
      for (const environment of ENVIRONMENTS) {
        const def = await withBackup("0 4 * * *", environment);
        const backup = svc(def, "backup");
        expect(backup.deploy).toEqual({ cronSchedule: "0 4 * * *", restartPolicyType: "NEVER" });
        expect(backup.source?.checkSuites).toBe(true);
        expect(checkProject(def, FILLED)).toEqual([]);
      }
    });

    it("backs up both databases and leaves the owner's values on Railway", async () => {
      const env = svc(await withBackup(), "backup").variables!;
      expect(env.DATABASE_URL).toEqual({
        type: "reference",
        resource: "database.Postgres",
        output: "DATABASE_URL",
      });
      expect(env.ERRORS_DATABASE_URL).toEqual({
        type: "reference",
        resource: "database.errors-postgres",
        output: "DATABASE_URL",
      });
      for (const key of [
        "BACKUP_ALERT_WEBHOOK_URL",
        "BACKUP_HEARTBEAT_URL",
        "BACKUP_MAX_DELETE_PERCENT",
      ]) {
        expect(env[key]).toEqual({ type: "preserve" });
      }
      expect(env).not.toHaveProperty("BACKUP_FORCE_SYNC");
    });

    it("requires each reference to point at the right database or bucket", async () => {
      const def = await withBackup();
      const env = svc(def, "backup").variables!;
      // Swapped databases, a missing tracker dump and a bucket value from the wrong output.
      env.DATABASE_URL = {
        type: "reference",
        resource: "database.errors-postgres",
        output: "DATABASE_URL",
      };
      delete env.ERRORS_DATABASE_URL;
      env.ENDPOINT = { type: "reference", resource: "bucket.traces-blobs", output: "REGION" };
      expect(checkProject(def, FILLED)).toEqual([
        "service backup: DATABASE_URL must reference DATABASE_URL of database.Postgres",
        "service backup: ERRORS_DATABASE_URL must reference DATABASE_URL of database.errors-postgres",
        "service backup: ENDPOINT must reference ENDPOINT of bucket.traces-blobs",
      ]);
    });

    it("keeps the alert and heartbeat URLs and the delete limit preserved", async () => {
      const def = await withBackup();
      const env = svc(def, "backup").variables!;
      env.BACKUP_ALERT_WEBHOOK_URL = { type: "literal", value: "https://hooks.example/abc" };
      delete env.BACKUP_HEARTBEAT_URL;
      env.BACKUP_MAX_DELETE_PERCENT = { type: "literal", value: "50" };
      expect(checkProject(def, FILLED)).toEqual([
        "service backup: BACKUP_ALERT_WEBHOOK_URL must be preserve()",
        "service backup: BACKUP_HEARTBEAT_URL must be preserve()",
        "service backup: BACKUP_MAX_DELETE_PERCENT must be preserve()",
      ]);
    });

    it("refuses BACKUP_FORCE_SYNC in the file, preserved or literal", async () => {
      for (const value of [{ type: "preserve" }, { type: "literal", value: "1" }] as const) {
        const def = await withBackup();
        svc(def, "backup").variables!.BACKUP_FORCE_SYNC = value;
        expect(checkProject(def, FILLED)).toEqual([
          "service backup: BACKUP_FORCE_SYNC is a one-off override; set it by hand, not in the file",
        ]);
      }
    });

    it("requires the Privacy page to state the provider and retention", async () => {
      expect(checkProject(await withBackup(), facts())).toEqual([
        "service backup: set OFFSITE_BACKUP_PROVIDER in apps/web/src/app/privacy/page.tsx",
        "service backup: set OFFSITE_BACKUP_RETENTION in apps/web/src/app/privacy/page.tsx",
      ]);
    });

    it("checks the cron, restart policy, Dockerfile, watch paths and variables", async () => {
      const def = await withBackup("daily");
      const backup = svc(def, "backup");
      backup.deploy!.restartPolicyType = "ON_FAILURE";
      backup.build!.watchPatterns = ["/ops/**"];
      backup.variables!.OFFSITE_SECRET_ACCESS_KEY = { type: "literal", value: "abc" };
      backup.variables!.BUCKET = { type: "literal", value: "traces-blobs" };
      const exists = (path: string) => path !== "ops/backup/Dockerfile";
      expect(checkProject(def, { ...FILLED, exists })).toEqual([
        "service backup: cron service with restart policy ON_FAILURE, expected NEVER",
        'service backup: cronSchedule "daily" is not a five-field cron expression',
        "service backup: dockerfilePath ops/backup/Dockerfile does not exist",
        "service backup: watchPatterns must include /ops/backup/**",
        "service backup: OFFSITE_SECRET_ACCESS_KEY must be preserve()",
        "service backup: BUCKET must reference BUCKET of bucket.traces-blobs",
        "service.backup: OFFSITE_SECRET_ACCESS_KEY is a literal; use preserve() or a reference",
      ]);
    });
  });
});
