import type { NerBackend } from "@traces-host/redact";
import type * as Sdk from "@traces-host/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpload } from "../src/commands/upload.js";
import { uploadServer as server, stageFixture, testContext } from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/**
 * NER "loads" (a fake that finds nothing), and the session `OTHER` comes back flagged
 * `ner_budget_exceeded`, as a trace over the 2 MB NER budget would.
 */
vi.mock("@traces-host/sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof Sdk>();
  const quiet: NerBackend = {
    name: "fake-ner",
    labels: ["person"],
    detect: async (t) => t.map(() => []),
  };
  return {
    ...sdk,
    loadNer: async () => ({ backend: quiet, status: "loaded" as const }),
    prepareTrace: async (...args: Parameters<typeof sdk.prepareTrace>) => {
      const p = await sdk.prepareTrace(...args);
      if (args[0].sessionId === OTHER)
        p.report.riskFlags.push({
          code: "ner_budget_exceeded",
          severity: "high",
          message: "10 bytes of text exceeded the NER budget",
        });
      return p;
    },
  };
});

let stdout = "";
let stderr = "";
beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    stdout += String(s);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
    stderr += String(s);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setup() {
  const { root } = await stageFixture("claude-code", "claude");
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  const srv = server({}, { me: { tosAcceptedAt: "2026-11-01T00:00:00Z" } });
  const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
  return { srv, ctx };
}
const base = { yes: true, json: true, agent: "claude-code" as const, publish: true, ner: true };

describe("traces upload --publish of a trace NER only partly scanned", () => {
  it("refuses a single trace, naming --allow-partial-ner", async () => {
    const { srv, ctx } = await setup();
    const err = await runUpload(ctx, [OTHER], base).catch((e: unknown) => e);
    expect((err as Error).name).toBe("NerRequiredForPublishError");
    expect((err as Error).message).toMatch(/more text than name detection scans/);
    expect((err as Error).message).toMatch(/--allow-partial-ner/);
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("publishes the rest of a batch and reports the refused trace", async () => {
    const { srv, ctx } = await setup();
    expect(await runUpload(ctx, [SID, OTHER], base)).toBe(1);
    const outcomes = JSON.parse(stdout) as { session: string; status: string; message?: string }[];
    expect(outcomes.find((o) => o.session.endsWith(OTHER))).toMatchObject({
      status: "refused",
      message: expect.stringMatching(/--allow-partial-ner/),
    });
    expect(outcomes.find((o) => o.session.endsWith(SID))?.status).toBe("uploaded");
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(stderr).not.toContain("not published:"); // --json keeps stderr for progress only
  });

  it("publishes it with --allow-partial-ner", async () => {
    const { srv, ctx } = await setup();
    expect(await runUpload(ctx, [OTHER], { ...base, allowPartialNer: true })).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({ status: "uploaded" });
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });
});
