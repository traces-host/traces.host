import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TermsRequiredError } from "../src/api/errors.js";
import { runUpload } from "../src/commands/upload.js";
import { DISCLAIMER_TEXT } from "../src/core/disclaimer.js";
import { confirm, isInteractive } from "../src/util/prompt.js";
import {
  UPLOAD_API as API,
  json,
  jsonBody,
  type RecordedRequest,
  stageFixture,
  testContext,
  uploadServer,
} from "./helpers.js";

vi.mock("../src/util/prompt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/util/prompt.js")>();
  return { ...actual, isInteractive: vi.fn(), confirm: vi.fn() };
});

const SID = "11111111-1111-4111-8111-111111111111";
const VERSION = "2026-11-30";
const TERMS_QUESTION = "Accept the Terms and continue?";

const ME = {
  id: "u1",
  username: "jdoe",
  displayName: null,
  avatarUrl: null,
  reputation: 0,
  role: "user",
  canVote: false,
  tosAcceptedAt: null,
};
const NOT_ACCEPTED = { tosVersion: null, termsVersion: VERSION, termsAccepted: false };
const ACCEPTED_ME = {
  ...ME,
  tosAcceptedAt: "2026-11-30T00:00:00Z",
  tosVersion: VERSION,
  termsVersion: VERSION,
  termsAccepted: true,
};

let stderr = "";
let questions: string[] = [];
let termsAnswer = true;

beforeEach(async () => {
  stderr = "";
  questions = [];
  termsAnswer = true;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
    stderr += String(s);
    return true;
  });
  vi.mocked(isInteractive).mockReturnValue(true);
  vi.mocked(confirm).mockImplementation(async (q: string) => {
    questions.push(q);
    return q === TERMS_QUESTION ? termsAnswer : true;
  });
  const { root } = await stageFixture("claude-code", "claude");
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const acceptRoute = `POST ${API}/api/v1/me/terms`;
const isAccept = (c: RecordedRequest) => c.method === "POST" && c.url.endsWith("/api/v1/me/terms");
const isCreate = (c: RecordedRequest) => c.method === "POST" && c.url.endsWith("/api/v1/uploads");

/** A context whose first-run disclaimer was already accepted (so only Terms prompts remain). */
async function setup(
  me: Record<string, unknown> | undefined,
  extra: Parameters<typeof uploadServer>[0] = {},
) {
  const srv = uploadServer({ [acceptRoute]: () => json(200, ACCEPTED_ME), ...extra }, { me });
  const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
  await ctx.state.update((s) => {
    s.disclaimerAcceptedAt = "2026-11-01T00:00:00Z";
  });
  return { srv, ctx };
}

const base = { ner: false, agent: "claude-code" as const, publish: true };

describe("disclaimer", () => {
  it("says uploads are drafts unless you publish", () => {
    expect(DISCLAIMER_TEXT).toContain(
      "Uploads start as private drafts unless you use --publish (or choose publish in the TUI).",
    );
  });
});

describe("Terms acceptance before publishing", () => {
  it("asks interactively, records acceptance, then uploads with publish", async () => {
    const { srv, ctx } = await setup(NOT_ACCEPTED);
    expect(await runUpload(ctx, [SID], base)).toBe(0);

    expect(questions[0]).toBe(TERMS_QUESTION);
    expect(questions[1]).toMatch(/Publish 1 trace\(s\) publicly under CC0-1.0/);
    expect(stderr).toContain("Publishing requires accepting the traces.host Terms of Service");
    expect(stderr).toContain(`${API}/terms`);
    expect(stderr).toContain(`${API}/disclaimer`);
    expect(stderr).toContain(`${API}/privacy`);

    const accept = srv.calls.findIndex(isAccept);
    const create = srv.calls.findIndex(isCreate);
    expect(accept).toBeGreaterThanOrEqual(0);
    expect(jsonBody(srv.calls[accept]!)).toEqual({ version: VERSION });
    expect(create).toBeGreaterThan(accept);
    expect(jsonBody(srv.calls[create]!)).toMatchObject({ publish: true });
    // The /me response used for the Terms check is the same one redaction setup used.
    expect(
      srv.calls.filter((c) => c.method === "GET" && c.url.endsWith("/api/v1/me")),
    ).toHaveLength(1);
  });

  it("uploads nothing when the Terms are declined", async () => {
    termsAnswer = false;
    const { srv, ctx } = await setup(NOT_ACCEPTED);
    await expect(runUpload(ctx, [SID], base)).rejects.toThrow(
      /nothing was published\. Run without --publish to upload private drafts/,
    );
    expect(questions).toEqual([TERMS_QUESTION]);
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(srv.calls.some(isCreate)).toBe(false);
    expect(srv.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("accepts automatically with --yes and says so", async () => {
    vi.mocked(isInteractive).mockReturnValue(false);
    const { srv, ctx } = await setup(NOT_ACCEPTED);
    expect(await runUpload(ctx, [SID], { ...base, yes: true })).toBe(0);
    expect(questions).toEqual([]);
    expect(stderr).toContain("Terms of Service and Disclaimer accepted via --yes");
    expect(jsonBody(srv.calls.find(isAccept)!)).toEqual({ version: VERSION });
    expect(srv.calls.findIndex(isCreate)).toBeGreaterThan(srv.calls.findIndex(isAccept));
  });

  it("refuses when not interactive and --yes wasn't passed", async () => {
    vi.mocked(isInteractive).mockReturnValue(false);
    const { srv, ctx } = await setup(NOT_ACCEPTED);
    const run = runUpload(ctx, [SID], base);
    await expect(run).rejects.toThrow(/Terms of Service and Disclaimer; nothing was uploaded/);
    await expect(run).rejects.toThrow(/in a terminal/);
    await expect(run).rejects.toThrow(/--yes/);
    await expect(run).rejects.toThrow(`${API}/settings/account`);
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(srv.calls.some(isCreate)).toBe(false);
  });

  it("doesn't ask or POST when the current Terms are already accepted", async () => {
    const { srv, ctx } = await setup({
      tosVersion: VERSION,
      termsVersion: VERSION,
      termsAccepted: true,
    });
    expect(await runUpload(ctx, [SID], base)).toBe(0);
    expect(questions).not.toContain(TERMS_QUESTION);
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(jsonBody(srv.calls.find(isCreate)!)).toMatchObject({ publish: true });
  });

  it("skips the check on servers that don't send the Terms fields", async () => {
    const { srv, ctx } = await setup(undefined);
    expect(await runUpload(ctx, [SID], base)).toBe(0);
    expect(questions).not.toContain(TERMS_QUESTION);
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(jsonBody(srv.calls.find(isCreate)!)).toMatchObject({ publish: true });
  });

  it("doesn't check the Terms for draft uploads", async () => {
    const { srv, ctx } = await setup(NOT_ACCEPTED);
    expect(await runUpload(ctx, [SID], { ...base, publish: false })).toBe(0);
    expect(questions).toEqual([]);
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(jsonBody(srv.calls.find(isCreate)!)).toMatchObject({ publish: false });
  });

  it("fails instead of skipping the check when /me can't be read", async () => {
    const { srv, ctx } = await setup(NOT_ACCEPTED, {
      [`GET ${API}/api/v1/me`]: () =>
        json(500, { error: { code: "internal", message: "Internal server error" } }),
    });
    await expect(runUpload(ctx, [SID], { ...base, yes: true })).rejects.toThrow(
      /Internal server error/,
    );
    expect(srv.calls.some(isAccept)).toBe(false);
    expect(srv.calls.some(isCreate)).toBe(false);
  });

  it("explains a stale Terms version instead of publishing", async () => {
    const { srv, ctx } = await setup(NOT_ACCEPTED, {
      [acceptRoute]: () =>
        json(409, {
          error: {
            code: "conflict",
            message: "Terms version is outdated",
            details: { reason: "terms_outdated" },
          },
        }),
    });
    await expect(runUpload(ctx, [SID], base)).rejects.toThrow(
      /The Terms changed while you were accepting them; nothing was published/,
    );
    expect(srv.calls.some(isCreate)).toBe(false);
  });

  it("turns a 403 terms_required from the server into instructions", async () => {
    const { ctx } = await setup(undefined, {
      [`POST ${API}/api/v1/uploads`]: () =>
        json(403, {
          error: {
            code: "forbidden",
            message: "Accept the Terms first",
            details: { reason: "terms_required" },
          },
        }),
    });
    const run = runUpload(ctx, [SID], { ...base, yes: true, json: true });
    await expect(run).rejects.toBeInstanceOf(TermsRequiredError);
    await expect(run).rejects.toThrow(`Accept them at ${API}/settings/account`);
  });
});
