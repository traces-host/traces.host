import { describe, expect, it } from "vitest";
import { MAX_SESSION_DEPTH, SessionRoots } from "../src/sessions.js";
import type { AgentLogger } from "../src/types.js";
import { deferred } from "./helpers.js";

/** A session table as `id → parent id` (null for roots); ids missing from it can't be read. */
function tree(parents: Record<string, string | null>) {
  const lookups: string[] = [];
  const warnings: string[] = [];
  const logger: AgentLogger = {
    debug() {},
    info() {},
    warn: (msg) => warnings.push(msg),
    error() {},
  };
  const parentOf = async (id: string) => {
    lookups.push(id);
    if (!(id in parents)) throw new Error(`session ${id} not found`);
    return parents[id] ?? null;
  };
  return { lookups, warnings, logger, parentOf };
}

describe("SessionRoots", () => {
  it("answers a root session itself", async () => {
    const t = tree({ ses_root: null });
    const roots = new SessionRoots(t);
    expect(await roots.root("ses_root")).toBe("ses_root");
    expect(t.lookups).toEqual(["ses_root"]);
  });

  it("walks subagents up to the root at any depth and caches every session on the way", async () => {
    const t = tree({ ses_root: null, ses_child: "ses_root", ses_grand: "ses_child" });
    const roots = new SessionRoots(t);
    expect(await roots.root("ses_grand")).toBe("ses_root");
    expect(t.lookups).toEqual(["ses_grand", "ses_child", "ses_root"]);
    expect(await roots.root("ses_grand")).toBe("ses_root");
    expect(await roots.root("ses_child")).toBe("ses_root");
    expect(await roots.root("ses_root")).toBe("ses_root");
    expect(t.lookups).toHaveLength(3);
  });

  it("stops at an ancestor resolved earlier", async () => {
    const t = tree({ ses_root: null, ses_a: "ses_root", ses_b: "ses_a", ses_c: "ses_a" });
    const roots = new SessionRoots(t);
    await roots.root("ses_b");
    t.lookups.length = 0;
    expect(await roots.root("ses_c")).toBe("ses_root");
    expect(t.lookups).toEqual(["ses_c"]);
  });

  it("shares one walk between concurrent requests of a session", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const roots = new SessionRoots({
      parentOf: async (id) => {
        calls++;
        await gate.promise;
        return id === "ses_child" ? "ses_root" : null;
      },
    });
    const both = Promise.all([roots.root("ses_child"), roots.root("ses_child")]);
    gate.resolve();
    expect(await both).toEqual(["ses_root", "ses_root"]);
    expect(calls).toBe(2);
  });

  it("answers the furthest session reached when a parent can't be read, without caching it", async () => {
    const t = tree({ ses_child: "ses_gone" });
    const roots = new SessionRoots(t);
    expect(await roots.root("ses_child")).toBe("ses_gone");
    expect(t.warnings).toHaveLength(1);
    expect(await roots.root("ses_unknown")).toBe("ses_unknown");
    t.lookups.length = 0;
    expect(await roots.root("ses_child")).toBe("ses_gone");
    expect(t.lookups).toEqual(["ses_child", "ses_gone"]);
  });

  it("stops on a parent cycle and on implausibly deep chains", async () => {
    const t = tree({ ses_a: "ses_b", ses_b: "ses_a" });
    const roots = new SessionRoots(t);
    expect(await roots.root("ses_a")).toBe("ses_b");
    expect(t.warnings).toHaveLength(1);

    const deep: Record<string, string | null> = { s0: null };
    for (let i = 1; i <= MAX_SESSION_DEPTH + 5; i++) deep[`s${i}`] = `s${i - 1}`;
    const d = tree(deep);
    const start = `s${MAX_SESSION_DEPTH + 5}`;
    expect(await new SessionRoots(d).root(start)).toBe(`s${5 + 1}`);
    expect(d.lookups).toHaveLength(MAX_SESSION_DEPTH);
  });

  it("keeps at most maxEntries mappings, dropping the oldest", async () => {
    const t = tree({ r1: null, r2: null, r3: null });
    const roots = new SessionRoots({ ...t, maxEntries: 2 });
    await roots.root("r1");
    await roots.root("r2");
    await roots.root("r3");
    t.lookups.length = 0;
    await roots.root("r3");
    await roots.root("r2");
    expect(t.lookups).toEqual([]);
    await roots.root("r1");
    expect(t.lookups).toEqual(["r1"]);
  });
});
