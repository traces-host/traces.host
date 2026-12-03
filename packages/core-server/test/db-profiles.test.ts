import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { postgresOptions } from "../src/db/client.js";
import { DB_PROFILES, DB_TIMEOUT_ENV, dbProfileOptions } from "../src/db/profiles.js";

describe("postgresOptions", () => {
  it("keeps today's pool settings and sends no session parameters by default", () => {
    const o = postgresOptions();
    expect(o.max).toBe(10);
    expect(o.idle_timeout).toBe(30);
    expect(o).not.toHaveProperty("connection");
    expect(o).not.toHaveProperty("queue_timeout");
  });

  it("maps timeouts to postgres-js startup parameters and queue_timeout", () => {
    const o = postgresOptions({
      max: 4,
      applicationName: "traces-host-test",
      statementTimeoutMs: 1500,
      lockTimeoutMs: 250,
      idleInTxTimeoutMs: 10_000,
      queueTimeoutSec: 3,
    });
    expect(o.max).toBe(4);
    expect(o.queue_timeout).toBe(3);
    expect(o.connection).toEqual({
      application_name: "traces-host-test",
      statement_timeout: 1500,
      lock_timeout: 250,
      idle_in_transaction_session_timeout: 10_000,
    });
  });

  it("passes an explicit 0 through (disables the timeout)", () => {
    const o = postgresOptions({ statementTimeoutMs: 0, queueTimeoutSec: 0 });
    expect(o.connection).toEqual({ statement_timeout: 0 });
    expect(o.queue_timeout).toBe(0);
  });

  it("uses option names postgres-js 4.1.1 accepts", async () => {
    // postgres() connects lazily; its parsed options show what it will send at startup.
    const sql = postgres(
      "postgres://user:pass@127.0.0.1:1/db",
      postgresOptions({
        applicationName: "traces-host-test",
        statementTimeoutMs: 1500,
        lockTimeoutMs: 250,
        idleInTxTimeoutMs: 10_000,
        queueTimeoutSec: 3,
      }),
    );
    try {
      expect(sql.options.queue_timeout).toBe(3);
      expect(sql.options.connection).toMatchObject({
        application_name: "traces-host-test",
        statement_timeout: 1500,
        lock_timeout: 250,
        idle_in_transaction_session_timeout: 10_000,
      });
    } finally {
      await sql.end({ timeout: 0 });
    }
  });
});

describe("DB_PROFILES", () => {
  it("has a profile per service with a distinct application name", () => {
    expect(Object.keys(DB_PROFILES).sort()).toEqual(["gateway", "web", "worker"]);
    const names = Object.values(DB_PROFILES).map((p) => p.applicationName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("defaults to the owner's timeouts (docs/plans/PRODUCTION_READINESS_PLAN.md § Owner values)", () => {
    expect(DB_PROFILES.web.defaults).toEqual({
      statementTimeoutMs: 15_000,
      lockTimeoutMs: 5_000,
      idleInTxTimeoutMs: 30_000,
      queueTimeoutSec: 10,
    });
    expect(DB_PROFILES.gateway.defaults).toEqual({
      statementTimeoutMs: 5_000,
      lockTimeoutMs: 2_000,
      idleInTxTimeoutMs: 15_000,
      queueTimeoutSec: 5,
    });
    expect(DB_PROFILES.worker.defaults).toEqual({
      statementTimeoutMs: 600_000,
      lockTimeoutMs: 30_000,
      idleInTxTimeoutMs: 300_000,
      queueTimeoutSec: 60,
    });
  });

  it("applies the profile's defaults when no variable is set", () => {
    for (const name of ["web", "gateway", "worker"] as const) {
      const { applicationName, defaults } = DB_PROFILES[name];
      const opts = dbProfileOptions(name, {});
      expect(opts).toEqual({ applicationName, ...defaults });
      const pg = postgresOptions(opts);
      expect(pg.queue_timeout).toBe(defaults.queueTimeoutSec);
      expect(pg.connection).toEqual({
        application_name: applicationName,
        statement_timeout: defaults.statementTimeoutMs,
        lock_timeout: defaults.lockTimeoutMs,
        idle_in_transaction_session_timeout: defaults.idleInTxTimeoutMs,
      });
    }
  });

  it("lets one variable override its default and keeps the others", () => {
    expect(dbProfileOptions("web", { DB_STATEMENT_TIMEOUT_MS: "20000" })).toEqual({
      applicationName: "traces-host-web",
      statementTimeoutMs: 20_000,
      lockTimeoutMs: 5_000,
      idleInTxTimeoutMs: 30_000,
      queueTimeoutSec: 10,
    });
  });

  it("turns a default off with 0", () => {
    const opts = dbProfileOptions("gateway", { DB_STATEMENT_TIMEOUT_MS: "0" });
    expect(opts.statementTimeoutMs).toBe(0);
    expect(postgresOptions(opts).connection).toMatchObject({ statement_timeout: 0 });
  });

  it("reads every timeout from the environment", () => {
    const opts = dbProfileOptions("worker", {
      DB_STATEMENT_TIMEOUT_MS: "600000",
      DB_LOCK_TIMEOUT_MS: " 2000 ",
      DB_IDLE_IN_TX_TIMEOUT_MS: "60000",
      DB_QUEUE_TIMEOUT_SEC: "0",
    });
    expect(opts).toEqual({
      applicationName: "traces-host-worker",
      statementTimeoutMs: 600_000,
      lockTimeoutMs: 2000,
      idleInTxTimeoutMs: 60_000,
      queueTimeoutSec: 0,
    });
    expect(Object.values(DB_TIMEOUT_ENV).sort()).toEqual([
      "DB_IDLE_IN_TX_TIMEOUT_MS",
      "DB_LOCK_TIMEOUT_MS",
      "DB_QUEUE_TIMEOUT_SEC",
      "DB_STATEMENT_TIMEOUT_MS",
    ]);
  });

  it("treats an empty variable as unset", () => {
    expect(dbProfileOptions("web", { DB_STATEMENT_TIMEOUT_MS: "" })).toEqual(
      dbProfileOptions("web", {}),
    );
    expect(dbProfileOptions("web", { DB_STATEMENT_TIMEOUT_MS: "" }).statementTimeoutMs).toBe(
      15_000,
    );
  });

  it.each(["-1", "1.5", "5s", "abc", "2147483648"])("rejects %j", (value) => {
    expect(() => dbProfileOptions("gateway", { DB_LOCK_TIMEOUT_MS: value })).toThrow(
      /DB_LOCK_TIMEOUT_MS/,
    );
  });
});
