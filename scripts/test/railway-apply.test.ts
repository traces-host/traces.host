import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkGit, guardPlan, parseArgs, parsePlan, railwayEnv } from "../railway-apply.mjs";

/**
 * Pinned plans in the shape `railway config plan --out` writes, as railwayapp/config reads it
 * (`changeSet.changes[].kind/summary`, `diff`, `destructive`). Written by hand: no plan was run
 * against a Railway project to make them.
 */
function fixture(name: string) {
  return parsePlan(
    JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")),
  );
}

const DECLARED = ["Postgres", "traces-blobs"];

describe("railway-apply plan guard", () => {
  it("lets a plan that only adds the backup service and sets variables through", () => {
    const plan = fixture("plan-add-backup");
    expect(plan.changes).toHaveLength(3);
    expect(guardPlan(plan, { protectedNames: DECLARED })).toEqual({ blocked: [], allowed: [] });
  });

  it("doesn't mistake variable changes for resources", () => {
    const plan = fixture("plan-variables-only");
    expect(plan.destructive).toBe(true);
    expect(guardPlan(plan, { protectedNames: DECLARED }).blocked).toEqual([]);
  });

  it("refuses to re-create the bucket (the 2026-11-29 incident) unless allowed by name", () => {
    const plan = fixture("plan-recreate-bucket");
    const { blocked } = guardPlan(plan, { protectedNames: DECLARED });
    expect(blocked).toEqual([
      {
        action: "create",
        kind: "bucket",
        name: "traces-blobs",
        source: "Create bucket traces-blobs",
      },
    ]);
    expect(guardPlan(plan, { allow: ["other"] }).blocked).toHaveLength(1);
    expect(guardPlan(plan, { allow: ["traces-blobs"] })).toEqual({
      blocked: [],
      allowed: blocked,
    });
  });

  it("refuses to delete a database, however the plan words it", () => {
    expect(guardPlan(fixture("plan-delete-database")).blocked).toMatchObject([
      { action: "delete", kind: "database", name: "Postgres" },
    ]);
    // Railway runs databases as services: a declared database name counts too.
    const asService = fixture("plan-delete-postgres-service");
    expect(guardPlan(asService).blocked).toEqual([]);
    expect(guardPlan(asService, { protectedNames: DECLARED }).blocked).toMatchObject([
      { action: "delete", kind: "service", name: "Postgres" },
    ]);
    expect(guardPlan(asService, { protectedNames: DECLARED, allow: ["postgres"] }).blocked).toEqual(
      [],
    );
  });

  it("reads changes that carry only a kind and an address", () => {
    expect(guardPlan(fixture("plan-delete-volume-by-address")).blocked).toMatchObject([
      { action: "delete", kind: "volume", name: "pg-data" },
    ]);
  });

  it("passes an empty plan", () => {
    expect(guardPlan(fixture("plan-no-changes"))).toEqual({ blocked: [], allowed: [] });
  });

  it("refuses a plan it can't read", () => {
    expect(() => fixture("plan-unrecognised")).toThrow("no changeSet.changes array");
    expect(() => parsePlan(null)).toThrow("not a JSON object");
    expect(() => parsePlan({ changeSet: { changes: [{ kind: "update" }] }, diff: "" })).toThrow(
      "change 0 has no summary, address or diff line",
    );
    expect(() => parsePlan({ changeSet: { changes: [] }, diff: 3 })).toThrow(
      "diff is not a string",
    );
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
