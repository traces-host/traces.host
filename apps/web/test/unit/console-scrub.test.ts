import { afterEach, describe, expect, it, vi } from "vitest";
import { register } from "@/instrumentation";
import { scrubConsole } from "@/server/console-scrub";

const SECRET = "draft text ghp_0123456789abcdefghijklmnopqrstuvwx";

/** A DrizzleQueryError-shaped error: parameters in the message and in `params`. */
function queryError(): Error {
  const err = new Error(`Failed query: insert into traces values ($1)\nparams: ${SECRET}`);
  Object.assign(err, { query: "insert into traces values ($1)", params: [SECRET] });
  err.cause = Object.assign(new Error("connection reset"), { code: "08006" });
  return err;
}

function fakeConsole() {
  const lines: { level: "error" | "warn"; args: unknown[] }[] = [];
  const target = {
    error: (...args: unknown[]) => void lines.push({ level: "error", args }),
    warn: (...args: unknown[]) => void lines.push({ level: "warn", args }),
  };
  return { target, lines };
}

describe("scrubConsole", () => {
  it("logs errors in their safeError form, on error and warn", () => {
    const { target, lines } = fakeConsole();
    scrubConsole(target);
    target.error(queryError());
    target.warn("⨯", queryError(), { n: 1 });
    expect(lines).toHaveLength(2);
    const text = JSON.stringify(lines);
    expect(text).not.toContain(SECRET);
    const first = lines[0]!.args[0] as Record<string, unknown>;
    expect(first).not.toBeInstanceOf(Error);
    expect(first).toMatchObject({
      type: "Error",
      message: "Failed query: insert into traces values ($1)\nparams: [redacted]",
      query: "insert into traces values ($1)",
      cause: { message: "connection reset", code: "08006" },
    });
    expect(first.params).toBeUndefined();
    expect(lines[1]!.level).toBe("warn");
    expect(lines[1]!.args[0]).toBe("⨯");
    expect(lines[1]!.args[2]).toEqual({ n: 1 });
  });

  it("cuts params: out of string arguments and leaves other values alone", () => {
    const { target, lines } = fakeConsole();
    scrubConsole(target);
    target.error(`Error: Failed query: select $1\nparams: ${SECRET}`, 42, null);
    expect(lines[0]!.args).toEqual([
      "Error: Failed query: select $1\nparams: [redacted]",
      42,
      null,
    ]);
  });

  it("wraps once, however often it runs", () => {
    const { target, lines } = fakeConsole();
    scrubConsole(target);
    const wrapped = target.error;
    scrubConsole(target);
    expect(target.error).toBe(wrapped);
    target.error("once");
    expect(lines).toHaveLength(1);
  });

  it("never throws, even when an error can't be serialized", () => {
    const { target, lines } = fakeConsole();
    scrubConsole(target);
    const hostile = new Error("boom");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("no");
      },
    });
    expect(() => target.error(hostile)).not.toThrow();
    expect(lines[0]!.args).toEqual(["[unloggable value]"]);
  });
});

describe("register()", () => {
  const original = { error: console.error, warn: console.warn };
  afterEach(() => {
    console.error = original.error;
    console.warn = original.warn;
    vi.unstubAllEnvs();
  });

  it("scrubs the global console in the Node runtime only, idempotently", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(console.error).toBe(original.error);

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    const wrapped = console.error;
    expect(wrapped).not.toBe(original.error);
    expect(console.warn).not.toBe(original.warn);
    await register();
    expect(console.error).toBe(wrapped);

    const spy = vi.fn();
    console.error = spy;
    scrubConsole();
    console.error(queryError());
    expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
  });
});
