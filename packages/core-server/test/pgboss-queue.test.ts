import { PgBoss } from "pg-boss";
import { afterEach, describe, expect, it } from "vitest";
import { JOB_NAMES, PgBossJobQueue } from "../src/index.js";
import { toSendOptions } from "../src/queue/pgboss.js";

describe("toSendOptions", () => {
  it("omits unset options instead of passing undefined keys", () => {
    expect(toSendOptions({})).toEqual({});
    expect(Object.keys(toSendOptions({ singletonKey: "u1" }))).toEqual(["singletonKey"]);
  });

  it("passes set options through", () => {
    const at = new Date("2026-01-01T00:00:00Z");
    expect(toSendOptions({ singletonKey: "k", startAfter: at, priority: 0 })).toEqual({
      singletonKey: "k",
      startAfter: at,
      priority: 0,
    });
  });
});

describe("PgBossJobQueue.send", () => {
  // Never started: pg-boss validates send options before it touches the database, so a send
  // that gets as far as "Database not opened" passed validation. No connection is made.
  let boss: PgBoss;
  afterEach(() => boss?.removeAllListeners());

  async function sendError(opts: Parameters<PgBossJobQueue["send"]>[2]): Promise<string> {
    boss = new PgBoss({ connectionString: "postgres://user:pass@127.0.0.1:1/none" });
    const queue = new PgBossJobQueue(boss);
    const err = await queue.send(JOB_NAMES.traceProcess, { uploadId: "u1" }, opts).then(
      () => null,
      (e: Error) => e,
    );
    return err?.message ?? "";
  }

  it("passes pg-boss validation without a priority (regression: 'priority must be an integer')", async () => {
    const message = await sendError({ singletonKey: "u1" });
    expect(message).not.toMatch(/priority must be an integer/);
    expect(message).toMatch(/Database not opened/);
  });

  it("passes pg-boss validation with no options at all", async () => {
    expect(await sendError(undefined)).toMatch(/Database not opened/);
  });
});
