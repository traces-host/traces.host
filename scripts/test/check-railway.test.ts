import type { ProjectDefinition, ServiceNode } from "railway/iac";
import { describe, expect, it } from "vitest";
import { BACKUP_CRON_SCHEDULE, backupService } from "../../.railway/railway.ts";
import {
  BUILD_OUTPUTS,
  checkProject,
  checkRailway,
  ENVIRONMENTS,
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

  describe("backup service", () => {
    const FILLED = facts({
      privacyPage:
        'const OFFSITE_BACKUP_PROVIDER = "Example Storage" as string | null;\n' +
        'const OFFSITE_BACKUP_RETENTION = "for 30 days" as string | null;',
    });

    /** The committed project plus the backup service as the owner would switch it on. */
    async function withBackup(schedule = "0 4 * * *"): Promise<ProjectDefinition> {
      const def = await loadProject("production");
      const all = (def.resources ?? []).flat();
      const db = all.find((r) => r.type === "database");
      const storage = all.find((r) => r.type === "bucket");
      if (db?.type !== "database" || storage?.type !== "bucket") throw new Error("no db/bucket");
      return structuredClone({
        ...def,
        resources: [...all, backupService(db as never, storage as never, schedule)],
      });
    }

    it("is not declared until the owner sets the schedule", async () => {
      expect(BACKUP_CRON_SCHEDULE).toBeUndefined();
      for (const environment of ENVIRONMENTS) {
        expect(services(await compiled(environment)).map((s) => s.name)).not.toContain("backup");
      }
    });

    it("passes as defined once switched on and the Privacy page states it", async () => {
      const def = await withBackup();
      const backup = svc(def, "backup");
      expect(backup.deploy).toEqual({ cronSchedule: "0 4 * * *", restartPolicyType: "NEVER" });
      expect(backup.source?.checkSuites).toBe(true);
      expect(checkProject(def, FILLED)).toEqual([]);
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
        "service backup: BUCKET must reference the database or bucket",
        "service.backup: OFFSITE_SECRET_ACCESS_KEY is a literal; use preserve() or a reference",
      ]);
    });
  });
});
