import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createLogger, safeError, scrubErrorMessage } from "../src/index.js";
import { createTestContext } from "../src/testing.js";

const SECRET = "draft-secret-ghp_0123456789abcdefghijklmnopqrstuvwx";

function collector() {
  const lines: string[] = [];
  return { lines, destination: { write: (line: string) => void lines.push(line) } };
}

describe("logger error scrubbing", () => {
  it("never logs SQL parameters from a failed query", async () => {
    const t = await createTestContext();
    let caught: unknown;
    try {
      await t.ctx.db.execute(sql`select ${SECRET}::int as n`);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain(SECRET); // drizzle puts it there

    const { lines, destination } = collector();
    const log = createLogger({ destination });
    log.error({ err: caught }, "query failed");
    log.error({ error: caught }, "query failed");
    log.warn({ cause: caught }, "query failed");
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toContain(SECRET);
      const entry = JSON.parse(line);
      const err = entry.err ?? entry.error ?? entry.cause;
      expect(err.message).toContain("Failed query");
      expect(err.message).toContain("params: [redacted]");
      expect(err.query).toContain("select");
    }
    expect(JSON.stringify(safeError(caught))).not.toContain(SECRET);
  });

  it("walks the cause chain, drops value fields and keeps codes", () => {
    const pgError = Object.assign(new Error(`invalid input syntax: "${SECRET}"`), {
      code: "22P02",
      detail: `Key (slug)=(${SECRET}) already exists.`,
      parameters: [SECRET],
    });
    const top = Object.assign(
      new Error(`Failed query: insert into t values ($1)\nparams: ${SECRET}`),
      {
        query: `insert into t values ($1) ${"x".repeat(5000)}`,
        params: [SECRET],
        cause: pgError,
      },
    );
    type Serialized = {
      params?: unknown;
      query: string;
      stack: string;
      cause: {
        code: string;
        detail?: unknown;
        parameters?: unknown;
        message: string;
        stack: string;
      };
    };
    const out = safeError(top) as Serialized;
    expect(out.params).toBeUndefined();
    expect(out.query.length).toBeLessThan(2200);
    expect(out.stack).not.toContain(SECRET);
    expect(out.cause.code).toBe("22P02");
    expect(out.cause.detail).toBeUndefined();
    expect(out.cause.parameters).toBeUndefined();
    expect(out.cause.message).toBe('invalid input syntax: "[redacted]"');
    expect(out.cause.stack).not.toContain(SECRET);
  });

  it("passes non-errors through and scrubs plain messages", () => {
    expect(safeError("boom")).toBe("boom");
    expect(safeError({ a: 1 })).toEqual({ a: 1 });
    expect(scrubErrorMessage(`Failed query: x\nparams: ${SECRET}\nmore`)).toBe(
      "Failed query: x\nparams: [redacted]",
    );
  });
});
