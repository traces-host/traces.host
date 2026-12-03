import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkGit,
  classifyChange,
  declaredProtectedNames,
  guardPlan,
  guardReport,
  parseArgs,
  parsePlan,
  protectedNamesOf,
  railwayEnv,
} from "../railway-apply.mjs";

/**
 * Pinned plans in the shape `railway config plan --out` writes, as railwayapp/config reads it
 * (`changeSet.changes[].kind/summary`, `diff`, `destructive`). Written by hand: no plan was run
 * against a Railway project to make them, and railway/iac 3.17.0 doesn't ship the plan engine.
 * Replace them with a real staging plan when one is captured.
 */
function fixture(name: string) {
  return parsePlan(
    JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")),
  );
}

const DECLARED = ["Postgres", "traces-blobs"];
const NONE = { blocked: [], allowed: [], problems: [] };

describe("railway-apply plan guard", () => {
  it("lets a plan that only adds the backup service and sets variables through", () => {
    const plan = fixture("plan-add-backup");
    expect(plan.changes).toHaveLength(3);
    expect(guardPlan(plan, { protectedNames: DECLARED })).toEqual(NONE);
    expect(guardReport(guardPlan(plan, { protectedNames: DECLARED }))).toEqual({
      ok: true,
      lines: [],
    });
  });

  it("passes an empty plan", () => {
    expect(guardPlan(fixture("plan-no-changes"))).toEqual(NONE);
  });

  it("refuses to re-create the bucket (the 2026-11-29 incident) unless allowed by name", () => {
    const plan = fixture("plan-recreate-bucket");
    const { blocked } = guardPlan(plan, { protectedNames: DECLARED });
    expect(blocked).toEqual([
      {
        action: "create",
        target: "resource",
        kind: "bucket",
        name: "traces-blobs",
        destructive: false,
        source: "change 0: Create bucket traces-blobs",
        reason: "creates a bucket; if it already existed, it was deleted",
      },
    ]);
    expect(guardPlan(plan, { allow: ["other"] }).blocked).toHaveLength(1);
    expect(guardPlan(plan, { allow: ["Traces-Blobs"] })).toEqual({
      blocked: [],
      allowed: blocked,
      problems: [],
    });
  });

  it("refuses to delete a database, and the variables that pointed at it", () => {
    const plan = fixture("plan-delete-database");
    expect(guardPlan(plan).blocked).toMatchObject([
      { action: "delete", target: "resource", kind: "database", name: "Postgres" },
      { action: "delete", target: "variable", name: "DATABASE_URL", reason: "deletes a variable" },
    ]);
    expect(guardPlan(plan, { allow: ["Postgres"] }).blocked).toMatchObject([
      { name: "DATABASE_URL" },
    ]);
    expect(guardPlan(plan, { allow: ["postgres", "DATABASE_URL"] }).blocked).toEqual([]);
  });

  it("refuses to delete any service, and creating a service named like a declared database", () => {
    const asService = fixture("plan-delete-postgres-service");
    expect(guardPlan(asService).blocked).toMatchObject([
      { action: "delete", kind: "service", name: "Postgres", reason: "deletes a service" },
    ]);
    expect(guardPlan(asService, { allow: ["postgres"] }).blocked).toEqual([]);

    const recreate = parsePlan({
      destructive: false,
      changeSet: { changes: [{ kind: "create", summary: "Create service Postgres" }] },
    });
    expect(guardPlan(recreate).blocked).toEqual([]);
    expect(guardPlan(recreate, { protectedNames: DECLARED }).blocked).toMatchObject([
      { action: "create", kind: "service", name: "Postgres" },
    ]);
  });

  it("refuses variable deletes in a destructive plan unless each is allowed", () => {
    const plan = fixture("plan-variables-only");
    expect(plan.destructive).toBe(true);
    expect(guardPlan(plan, { protectedNames: DECLARED }).blocked).toMatchObject([
      { action: "delete", target: "variable", name: "WORKER_MODELS_DIR" },
    ]);
    expect(
      guardPlan(plan, { protectedNames: DECLARED, allow: ["WORKER_MODELS_DIR"] }),
    ).toMatchObject({ blocked: [], allowed: [{ name: "WORKER_MODELS_DIR" }], problems: [] });
  });

  it("reads changes that carry only a kind and an address", () => {
    expect(guardPlan(fixture("plan-delete-volume-by-address")).blocked).toMatchObject([
      {
        action: "delete",
        kind: "volume",
        name: "pg-data",
        source: "change 0: delete volume.pg-data",
      },
    ]);
  });

  it("refuses a change whose wording it doesn't recognise, with no way to --allow it", () => {
    const plan = fixture("plan-unrecognised-wording");
    const result = guardPlan(plan, { allow: ["traces-blobs"], protectedNames: DECLARED });
    expect(result.blocked).toEqual([
      {
        action: "unknown",
        target: "unknown",
        kind: undefined,
        name: undefined,
        destructive: false,
        source: "change 1: Migrate bucket traces-blobs to region eu-west",
        reason: "the guard can't tell what this change does",
      },
    ]);
    const report = guardReport(result);
    expect(report.ok).toBe(false);
    expect(report.lines[0]).toBe(
      "refusing: change 1: Migrate bucket traces-blobs to region eu-west (the guard can't tell what this change does)",
    );
  });

  it("refuses creating a kind of resource it doesn't know, unless allowed by name", () => {
    const plan = fixture("plan-create-unknown-kind");
    expect(guardPlan(plan).blocked).toMatchObject([
      { action: "create", target: "unknown", kind: "function", name: "cleanup" },
    ]);
    expect(guardPlan(plan, { allow: ["cleanup"] }).blocked).toEqual([]);
  });

  it("refuses a replace, however harmless the resource", () => {
    const plan = fixture("plan-replace-service");
    expect(guardPlan(plan)).toMatchObject({
      blocked: [{ action: "replace", kind: "service", name: "web", reason: "replaces a service" }],
      problems: [],
    });
    expect(guardPlan(plan, { allow: ["web"] }).blocked).toEqual([]);
  });

  it("refuses a change the plan flags destructive, even an in-place update", () => {
    const plan = fixture("plan-flagged-change");
    expect(guardPlan(plan).blocked).toMatchObject([
      {
        action: "update",
        kind: "volume",
        name: "pg-data",
        reason: "the plan flags this change as destructive",
      },
    ]);
    expect(guardPlan(plan, { allow: ["pg-data"] })).toMatchObject({ blocked: [], problems: [] });
  });

  it("refuses a destructive plan when it can't see which change is destructive", () => {
    const result = guardPlan(fixture("plan-destructive-unexplained"), { allow: ["LOG_LEVEL"] });
    expect(result.blocked).toEqual([]);
    expect(result.problems).toEqual([
      "the plan is flagged destructive, but the guard can't find the change that makes it so",
    ]);
    expect(guardReport(result).ok).toBe(false);
  });

  it("checks resource lines in the diff that the change set leaves out", () => {
    expect(guardPlan(fixture("plan-diff-only-delete"))).toMatchObject({
      blocked: [
        {
          action: "delete",
          kind: "bucket",
          name: "traces-blobs",
          source: "diff: - Delete bucket traces-blobs",
        },
      ],
      problems: [],
    });
  });

  it("refuses a plan whose header counts more resources than it can see", () => {
    expect(guardPlan(fixture("plan-header-mismatch")).problems).toEqual([
      "the plan destroys 1 resource(s), but the guard can only see what some are",
    ]);
  });

  it("refuses a plan it can't read", () => {
    expect(() => fixture("plan-unrecognised")).toThrow("no changeSet.changes array");
    expect(() => parsePlan(null)).toThrow("not a JSON object");
    expect(() => parsePlan([])).toThrow("not a JSON object");
    const ok = { destructive: false, changeSet: { changes: [] } };
    expect(parsePlan(ok).changes).toEqual([]);
    expect(() => parsePlan({ ...ok, ok: false })).toThrow("ok: false");
    expect(() =>
      parsePlan({ ...ok, diagnostics: [{ severity: "error", path: "", message: "too old" }] }),
    ).toThrow("1 diagnostic(s) that aren't warnings");
    expect(parsePlan({ ...ok, diagnostics: [{ severity: "warning" }] }).changes).toEqual([]);
    expect(() => parsePlan({ ...ok, diagnostics: "nope" })).toThrow("diagnostics is not an array");
    expect(() => parsePlan({ changeSet: { changes: [] } })).toThrow("no boolean destructive flag");
    expect(() => parsePlan({ ...ok, destructive: "false" })).toThrow("no boolean destructive");
    expect(() => parsePlan({ ...ok, changeSet: { changes: [{ address: "bucket.x" }] } })).toThrow(
      "change 0 has neither a kind nor a summary",
    );
    expect(() => parsePlan({ ...ok, changeSet: { changes: [3] } })).toThrow("not an object");
    expect(() => parsePlan({ ...ok, diff: 3 })).toThrow("diff is not a string");
    expect(parsePlan({ ...ok, diff: null }).diffLines).toEqual([]);
  });
});

describe("railway-apply backup volume", () => {
  it("counts the backup volume, declared inline on the backup service, as protected", async () => {
    for (const environment of ["production", "staging"]) {
      expect(await declaredProtectedNames(environment)).toEqual(
        expect.arrayContaining(["Postgres", "errors-postgres", "traces-blobs", "backup-volume"]),
      );
    }
    expect(
      protectedNamesOf({
        resources: [
          {
            type: "service",
            name: "backup",
            volumeAttachments: {
              data: { volume: "volume.data", mountPath: "/backups" },
            },
          },
        ],
      }),
    ).toEqual(["data"]);
  });

  it("refuses to destroy the backup volume unless allowed by name", async () => {
    const protectedNames = await declaredProtectedNames("production");
    const plan = fixture("plan-delete-backup-volume");
    const { blocked } = guardPlan(plan, { protectedNames });
    expect(blocked.map((c) => [c.kind, c.name, c.reason])).toEqual([
      ["volume", "backup-volume", "deletes a volume"],
      ["service", "backup", "deletes a service"],
    ]);
    expect(guardReport(guardPlan(plan, { protectedNames })).ok).toBe(false);
    expect(guardPlan(plan, { protectedNames, allow: ["backup"] }).blocked).toHaveLength(1);
  });

  it("needs --allow=backup-volume to create the volume on the first apply, and nothing else", async () => {
    const protectedNames = await declaredProtectedNames("production");
    const plan = fixture("plan-add-backup-volume");
    expect(guardPlan(plan, { protectedNames }).blocked).toMatchObject([
      {
        action: "create",
        kind: "volume",
        name: "backup-volume",
        reason: "creates a volume; if it already existed, it was deleted",
      },
    ]);
    expect(guardPlan(plan, { protectedNames, allow: ["backup-volume"] })).toMatchObject({
      blocked: [],
      allowed: [{ name: "backup-volume" }],
      problems: [],
    });
  });
});

describe("railway-apply change classification", () => {
  it("prefers the more dangerous of the kind and the summary", () => {
    expect(
      classifyChange({ kind: "update", summary: "Delete variable X on web" }, 0),
    ).toMatchObject({ action: "delete", target: "variable", name: "X", destructive: true });
    expect(classifyChange({ kind: "delete", summary: "Set variable X on web" }, 0)).toMatchObject({
      action: "delete",
    });
    expect(
      classifyChange({ kind: "frobnicate", summary: "Set variable X on web" }, 0),
    ).toMatchObject({ action: "unknown" });
    expect(classifyChange({ kind: "update" }, 0)).toMatchObject({
      action: "update",
      target: "unknown",
    });
  });

  it("reads quoted names, engine words and diff signs", () => {
    expect(classifyChange({ summary: '+ Create redis "cache",' }, 2)).toEqual({
      action: "create",
      target: "resource",
      kind: "database",
      name: "cache",
      destructive: false,
      source: 'change 2: + Create redis "cache",',
    });
  });

  it("never passes a kind-only change it can't name", () => {
    expect(
      guardPlan(parsePlan({ destructive: false, changeSet: { changes: [{ kind: "update" }] } })),
    ).toMatchObject({ blocked: [{ reason: "the guard can't tell what this change touches" }] });
  });
});

describe("railway-apply git check", () => {
  it("needs a clean tree at origin/main", () => {
    expect(checkGit({ status: "", head: "abc\n", originMain: "abc\n" })).toEqual([]);
    expect(
      checkGit({ status: " M .railway/railway.ts\n", head: "abc", originMain: "def" }),
    ).toEqual([
      "the working tree has uncommitted or untracked changes (git status --porcelain)",
      "HEAD (abc) is not origin/main (def)",
    ]);
  });
});

describe("railway-apply arguments", () => {
  it("parses the environment, allow list, dry run and pass-through flags", () => {
    expect(
      parseArgs(["--environment", "staging", "--allow=a,b", "--allow=c", "--dry-run", "--yes"]),
    ).toEqual({
      environment: "staging",
      allow: ["a", "b", "c"],
      dryRun: true,
      passthrough: ["--yes"],
      help: false,
    });
    expect(parseArgs(["--environment=production", "--confirm-destructive"])).toMatchObject({
      environment: "production",
      passthrough: ["--confirm-destructive"],
    });
    expect(() => parseArgs(["--force"])).toThrow("unknown argument: --force");
  });
});

describe("railway-apply CLI environment", () => {
  it("points $_ at railway so railway/iac version-checks the CLI, not node", () => {
    const env = railwayEnv({ _: "/opt/homebrew/bin/node", PATH: "/usr/bin" });
    expect(env).toEqual({ _: "railway", PATH: "/usr/bin" });
  });
});
