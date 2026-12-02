import { badRequest, notFound as notFoundError, rateLimited } from "@traces-host/core-server";
import type { Message, Subagent } from "@traces-host/format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { moveItem } from "@/components/collection-editor";
import { normalizeSelection, parseTags } from "@/components/drafts/draft-review";
import { nextVoteState } from "@/components/trace/vote-buttons";
import { extractToc, rewriteDocHref, slugify } from "@/lib/docs";
import {
  formatBytes,
  formatCost,
  formatDate,
  formatDuration,
  formatEstimatedCost,
  formatExactMicros,
  formatInt,
  formatQuality,
  formatRelative,
  formatTokens,
  pluralize,
  repTier,
} from "@/lib/format";
import {
  categoryLabel,
  categoryTone,
  countPlaceholders,
  parsePlaceholder,
  segmentTokens,
  splitPlaceholders,
} from "@/lib/placeholders";
import { requestIdFor } from "@/lib/request-id";
import {
  activeFilterCount,
  daysAgo,
  exploreHref,
  normalizeParams,
  parseExploreParams,
  toggleListValue,
} from "@/lib/search-params";
import { buildRows, guessLanguage } from "@/lib/trace-rows";
import {
  anchorAdjustment,
  applyMeasurements,
  buildOffsets,
  computeWindow,
  indexAt,
} from "@/lib/windowing";
import { acceptsGzip } from "@/server/content";
import { reportError, setErrorReportersForTesting } from "@/server/error-sink";
import { errorResponse, route } from "@/server/http";
import { LocalTokenBuckets } from "@/server/local-rate-limit";
import { type RecordingReporter, recordingReporter } from "../mocks/reporter";

describe("placeholder chips", () => {
  it("splits text into plain runs and placeholders", () => {
    const segs = splitPlaceholders("mail [REDACTED_EMAIL_1] and [REDACTED_FILE_CONTENT: .env]!");
    expect(segs).toEqual([
      { type: "text", value: "mail " },
      { type: "redaction", value: "[REDACTED_EMAIL_1]", category: "EMAIL", index: 1, detail: null },
      { type: "text", value: " and " },
      {
        type: "redaction",
        value: "[REDACTED_FILE_CONTENT: .env]",
        category: "FILE_CONTENT",
        index: null,
        detail: ".env",
      },
      { type: "text", value: "!" },
    ]);
  });

  it("never returns empty runs and handles adjacency", () => {
    expect(splitPlaceholders("")).toEqual([]);
    const segs = splitPlaceholders("[REDACTED_PERSON_1][REDACTED_PERSON_2]");
    expect(segs.map((s) => s.type)).toEqual(["redaction", "redaction"]);
  });

  it("parses multi-word categories", () => {
    expect(parsePlaceholder("[REDACTED_SECRET_AWS_ACCESS_KEY_12]")).toEqual({
      category: "SECRET_AWS_ACCESS_KEY",
      index: 12,
      detail: null,
    });
    expect(parsePlaceholder("[NOT_A_PLACEHOLDER]")).toBeNull();
    expect(countPlaceholders("a [REDACTED_IP_1] b [REDACTED_IP_2]")).toBe(2);
    expect(categoryLabel("SECRET_AWS_ACCESS_KEY")).toBe("secret · aws access key");
    expect(categoryTone("SECRET_GITHUB_TOKEN")).toBe("danger");
    expect(categoryTone("EMAIL")).toBe("warn");
    expect(categoryTone("PATH")).toBe("info");
    expect(categoryTone("MANUAL")).toBe("neutral");
  });

  it("merges placeholders that span several syntax tokens", () => {
    const tokens = [
      { content: 'const a = "[' },
      { content: "REDACTED_EMAIL" },
      { content: '_1]";' },
    ];
    const pieces = segmentTokens(tokens);
    expect(pieces.map((p) => (p.type === "token" ? p.content : `<${p.segment.value}>`))).toEqual([
      'const a = "',
      "<[REDACTED_EMAIL_1]>",
      '";',
    ]);
  });

  it("passes tokens through untouched when there is nothing to merge", () => {
    const tokens = [{ content: "let" }, { content: " x" }];
    expect(segmentTokens(tokens).map((p) => p.type === "token" && p.content)).toEqual([
      "let",
      " x",
    ]);
  });
});

describe("number and date formatting", () => {
  it("formats token counts compactly", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1_234)).toBe("1.23k");
    expect(formatTokens(182_344)).toBe("182k");
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(1_503_221)).toBe("1.5M");
    expect(formatTokens(2_400_000_000)).toBe("2.4B");
    expect(formatTokens(null)).toBe("—");
  });

  it("formats other quantities", () => {
    expect(formatInt(1_503_221)).toBe("1,503,221");
    expect(formatInt(-1200)).toBe("-1,200");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(50 * 1024 * 1024)).toBe("50 MB");
    expect(formatDuration(61_000)).toBe("1m 1s");
    expect(formatDuration(7_200_000)).toBe("2h 0m");
    expect(formatDuration(3 * 86_400_000)).toBe("3d 0h");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(1.234)).toBe("$1.23");
    expect(formatEstimatedCost(1.234)).toBe("≈ $1.23");
    expect(formatEstimatedCost(0.004)).toBe("≈ <$0.01");
    expect(formatEstimatedCost(0)).toBe("$0");
    expect(formatEstimatedCost(null)).toBe("—");
    expect(formatQuality(0.724)).toBe("72%");
    expect(pluralize(1, "trace")).toBe("1 trace");
    expect(pluralize(1200, "trace")).toBe("1,200 traces");
    expect(repTier(0)).toBe("new");
    expect(repTier(60)).toBe("trusted");
    expect(repTier(900)).toBe("veteran");
  });

  it("formats configured amounts (rates, caps) exactly, never rounding them", () => {
    expect(formatExactMicros(3_000_000)).toBe("$3.00");
    expect(formatExactMicros(1_200_000)).toBe("$1.20");
    expect(formatExactMicros(75_000)).toBe("$0.075");
    expect(formatExactMicros(1_234_567)).toBe("$1.234567");
    expect(formatExactMicros(1)).toBe("$0.000001");
    expect(formatExactMicros(1_500_000_000)).toBe("$1,500.00");
    expect(formatExactMicros(0)).toBe("$0.00");
    expect(formatExactMicros(null)).toBe("—");
  });

  it("formats dates in UTC and relative times", () => {
    expect(formatDate("2026-11-20T23:30:00Z")).toBe("Nov 20, 2026");
    const now = new Date("2026-11-28T12:00:00Z");
    expect(formatRelative("2026-11-28T11:59:30Z", now)).toBe("just now");
    expect(formatRelative("2026-11-28T09:00:00Z", now)).toBe("3h ago");
    expect(formatRelative("2026-11-26T12:00:00Z", now)).toBe("2d ago");
    expect(formatRelative("2026-11-28T12:05:00Z", now)).toBe("in 5m");
    expect(formatRelative("2026-09-01T00:00:00Z", now)).toBe("Sep 1, 2026");
  });
});

describe("windowing math", () => {
  const offsets = buildOffsets([100, 50, 200, 50]);

  it("builds prefix sums and finds the item at a position", () => {
    expect(Array.from(offsets)).toEqual([0, 100, 150, 350, 400]);
    expect(indexAt(offsets, -5)).toBe(0);
    expect(indexAt(offsets, 99)).toBe(0);
    expect(indexAt(offsets, 100)).toBe(1);
    expect(indexAt(offsets, 349)).toBe(2);
    expect(indexAt(offsets, 10_000)).toBe(3);
  });

  it("computes the rendered window with spacers", () => {
    const w = computeWindow({ offsets, scrollTop: 120, viewportHeight: 50, overscanPx: 0 });
    expect(w).toEqual({ start: 1, end: 3, padTop: 100, padBottom: 50, totalHeight: 400 });
    const wide = computeWindow({
      offsets,
      scrollTop: 0,
      viewportHeight: 10,
      overscanPx: 0,
      minItems: 3,
    });
    expect([wide.start, wide.end]).toEqual([0, 3]);
    expect(
      computeWindow({ offsets: buildOffsets([]), scrollTop: 0, viewportHeight: 100 }).end,
    ).toBe(0);
  });

  it("scales to large lists", () => {
    const big = buildOffsets(Array.from({ length: 100_000 }, () => 80));
    const w = computeWindow({
      offsets: big,
      scrollTop: 4_000_000,
      viewportHeight: 1000,
      overscanPx: 400,
    });
    expect(w.start).toBe(49_995);
    expect(w.end).toBe(50_018);
  });

  it("anchors scroll when items above the viewport change height", () => {
    expect(anchorAdjustment(2, 100, 160, 5)).toBe(60);
    expect(anchorAdjustment(7, 100, 160, 5)).toBe(0);
    const heights = new Float64Array([10, 20, 30]);
    expect(applyMeasurements(heights, [[1, 20.4]])).toBe(false);
    expect(
      applyMeasurements(heights, [
        [1, 42],
        [9, 1],
      ]),
    ).toBe(true);
    expect(Array.from(heights)).toEqual([10, 42, 30]);
  });
});

describe("trace rows", () => {
  const usage = null;
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      model: "m",
      usage,
      content: [
        { type: "tool_call", id: "c1", name: "Task", kind: "subagent", arguments: {} },
        {
          type: "tool_call",
          id: "c2",
          name: "Read",
          kind: "read",
          arguments: { file_path: "a.ts" },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "c1",
      name: "Task",
      is_error: false,
      content: [{ type: "text", text: "done" }],
    },
    {
      role: "tool",
      tool_call_id: "c2",
      name: "Read",
      is_error: false,
      content: [{ type: "text", text: "x" }],
    },
    {
      role: "tool",
      tool_call_id: "zz",
      name: "Bash",
      is_error: true,
      content: [{ type: "text", text: "orphan" }],
    },
    { role: "user", content: [{ type: "text", text: "again" }] },
    { role: "event", event: "compaction", content: [{ type: "compaction", text: "summary" }] },
  ];
  const subagents: Subagent[] = [
    {
      id: "s1",
      parent_tool_call_id: "c1",
      agent_type: "explore",
      models: [],
      usage: null,
      messages: [],
      subagents: [],
    },
    {
      id: "s2",
      parent_tool_call_id: null,
      agent_type: null,
      models: [],
      usage: null,
      messages: [],
      subagents: [],
    },
  ];

  it("pairs tool results and subagents with their calls", () => {
    const { rows, turns, turnStarts } = buildRows(messages, subagents);
    expect(rows.map((r) => r.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "event",
      "subagent",
    ]);
    const assistant = rows[1];
    if (assistant?.kind !== "assistant") throw new Error("expected assistant row");
    expect(Object.keys(assistant.results).sort()).toEqual(["c1", "c2"]);
    expect(assistant.subagents.c1?.[0]?.id).toBe("s1");
    expect(turns).toBe(2);
    expect(turnStarts).toEqual([0, 3]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it("guesses languages from paths", () => {
    expect(guessLanguage({ path: "src/app.tsx" })).toBe("tsx");
    expect(guessLanguage({ path: "main.py" })).toBe("python");
  });
});

describe("explore search params", () => {
  it("normalizes repeated keys and drops unknown or empty ones", () => {
    expect(normalizeParams({ agent: ["codex", "pi"], q: " ", junk: "1", sort: "top" })).toEqual({
      agent: "codex,pi",
      sort: "top",
    });
  });

  it("parses tolerantly, reporting invalid keys", () => {
    const r = parseExploreParams({
      agent: "codex",
      limit: "5",
      minQuality: "7",
      includeHidden: "false",
      sort: "new",
    });
    expect(r.invalid).toEqual(["minQuality"]);
    expect(r.query.agent).toEqual(["codex"]);
    expect(r.query.includeHidden).toBe(false);
    expect(r.query.sort).toBe("new");
    expect(r.params).toEqual({ agent: "codex", includeHidden: "false", sort: "new" });
  });

  it("builds stable hrefs and toggles facet values", () => {
    expect(exploreHref({ sort: "top", agent: "codex" }, { agent: null, q: "x" })).toBe(
      "/explore?q=x&sort=top",
    );
    expect(exploreHref({}, { cursor: "abc" })).toBe("/explore?cursor=abc");
    expect(toggleListValue("codex,pi", "pi")).toBe("codex");
    expect(toggleListValue("codex", "codex")).toBeNull();
    expect(toggleListValue(undefined, "pi")).toBe("pi");
    expect(activeFilterCount({ q: "x", sort: "top", agent: "pi", minRep: "5" })).toBe(2);
    expect(daysAgo(7, new Date("2026-11-28T01:00:00Z"))).toBe("2026-11-21");
  });
});

describe("optimistic votes", () => {
  it("toggles and switches votes", () => {
    const s0 = { upvotes: 3, downvotes: 1, myVote: null } as const;
    const up = nextVoteState(s0, 1);
    expect(up).toEqual({ upvotes: 4, downvotes: 1, myVote: 1 });
    expect(nextVoteState(up, 1)).toEqual(s0);
    expect(nextVoteState(up, -1)).toEqual({ upvotes: 3, downvotes: 2, myVote: -1 });
    expect(nextVoteState({ upvotes: 0, downvotes: 0, myVote: 1 }, 1)).toEqual({
      upvotes: 0,
      downvotes: 0,
      myVote: null,
    });
  });
});

describe("draft and collection helpers", () => {
  it("validates selections for manual redaction", () => {
    expect(normalizeSelection("  ab ")).toMatchObject({ ok: false });
    expect(normalizeSelection("")).toMatchObject({ ok: false });
    expect(normalizeSelection(" secret-token ")).toEqual({ ok: true, value: "secret-token" });
    expect(normalizeSelection("x".repeat(2001))).toMatchObject({ ok: false });
  });

  it("parses tags", () => {
    expect(parseTags("Rust, #debugging refactor rust")).toEqual({
      tags: ["rust", "debugging", "refactor"],
      invalid: [],
    });
    expect(parseTags("ok, bad_tag").invalid).toEqual(["bad_tag"]);
  });

  it("moves collection items", () => {
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
  });
});

describe("docs helpers", () => {
  it("rewrites links between docs", () => {
    expect(rewriteDocHref("FORMAT.md")).toBe("/docs/format");
    expect(rewriteDocHref("./CLI.md#redaction-settings")).toBe("/docs/cli#redaction-settings");
    expect(rewriteDocHref("PLAN.md")).toBe("PLAN.md");
    expect(rewriteDocHref("https://example.com/a.md")).toBe("https://example.com/a.md");
  });

  it("extracts a table of contents outside code fences", () => {
    const md = "# T\n## Getting started\n```sh\n## not a heading\n```\n### `traces login`\n";
    expect(extractToc(md)).toEqual([
      { depth: 2, text: "Getting started", id: "getting-started" },
      { depth: 3, text: "traces login", id: "traces-login" },
    ]);
    expect(slugify("Redaction settings!")).toBe("redaction-settings");
  });
});

describe("errorResponse reporting (docs/plans/BETA_READINESS_PLAN.md I3)", () => {
  let server: RecordingReporter;
  beforeEach(() => {
    server = recordingReporter();
    setErrorReportersForTesting({ server, client: recordingReporter() });
  });
  afterEach(() => setErrorReportersForTesting(null));

  it("reports an unexpected error once, with the request's method, path and id", async () => {
    const handler = route(async () => {
      throw new Error("kaboom");
    });
    const res = await handler(
      new Request("https://traces.test/api/v1/things?secret=1", {
        method: "POST",
        headers: { "x-request-id": "req-abc-123" },
      }),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(500);
    expect(server.logs).toHaveLength(1);
    expect(server.logs[0]).toMatchObject({
      level: "error",
      msg: "[api] unhandled error",
      fields: { method: "POST", path: "/api/v1/things", reqId: "req-abc-123" },
    });
    expect(server.logs[0]?.err).toMatchObject({ message: "kaboom" });
  });

  it("does not report expected AppErrors", async () => {
    for (const err of [badRequest("nope"), notFoundError("Trace"), rateLimited(1000)]) {
      const res = errorResponse(err);
      expect(res.status).toBeLessThan(500);
    }
    expect(server.logs).toHaveLength(0);
  });

  it("reportError reports unexpected errors and only logs AppErrors", () => {
    reportError(notFoundError("Trace"), { label: "[x] lookup failed" });
    expect(server.logs).toHaveLength(0);
    reportError(new Error("db down"), { label: "[x] lookup failed" });
    expect(server.logs.map((l) => l.msg)).toEqual(["[x] lookup failed"]);
  });
});

describe("request ids", () => {
  it("reuses a well-formed incoming id and replaces anything else", () => {
    expect(requestIdFor("abc-123_4.5:6")).toBe("abc-123_4.5:6");
    for (const bad of [null, "", "short", "has space here", "x".repeat(129), "<script>xx"]) {
      expect(requestIdFor(bad)).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});

describe("content negotiation", () => {
  it("accepts gzip only when the client lists it (or *) without q=0", () => {
    expect(acceptsGzip("gzip, deflate, br, zstd")).toBe(true);
    expect(acceptsGzip("br;q=1.0, gzip;q=0.8")).toBe(true);
    expect(acceptsGzip("*")).toBe(true);
    expect(acceptsGzip(null)).toBe(false);
    expect(acceptsGzip("")).toBe(false);
    expect(acceptsGzip("identity")).toBe(false);
    expect(acceptsGzip("gzip;q=0")).toBe(false);
    expect(acceptsGzip("*, gzip;q=0")).toBe(false);
    expect(acceptsGzip("br, *;q=0")).toBe(false);
  });
});

describe("in-process rate limiting", () => {
  const spec = { capacity: 3, refillPerSec: 1 };

  it("refills over time and reports when to retry", () => {
    let now = 0;
    const b = new LocalTokenBuckets(100, () => now);
    for (let i = 0; i < 3; i++) expect(b.consume("ip", 1, spec).allowed).toBe(true);
    const denied = b.consume("ip", 1, spec);
    expect(denied).toMatchObject({ allowed: false, retryAfterMs: 1000 });
    now = 500;
    expect(b.consume("ip", 1, spec)).toMatchObject({ allowed: false, retryAfterMs: 500 });
    now = 1000;
    expect(b.consume("ip", 1, spec).allowed).toBe(true);
    // Never refills past the capacity.
    now = 60_000;
    expect(b.consume("ip", 1, spec).remaining).toBe(2);
    // Other keys have their own bucket.
    expect(b.consume("other", 1, spec).remaining).toBe(2);
  });

  it("caps a cost above the capacity so it can still go through", () => {
    const b = new LocalTokenBuckets(100, () => 0);
    expect(b.consume("ip", 10, spec)).toMatchObject({ allowed: true, remaining: 0 });
    expect(b.consume("ip", 1, spec).allowed).toBe(false);
  });

  it("charges size costs as debt, down to minus the capacity", () => {
    let now = 0;
    const b = new LocalTokenBuckets(100, () => now);
    expect(b.consume("ip", 1, spec).allowed).toBe(true);
    b.charge("ip", 100, spec);
    expect(b.consume("ip", 1, spec)).toMatchObject({ allowed: false, retryAfterMs: 4000 });
    now = 4000;
    expect(b.consume("ip", 1, spec).allowed).toBe(true);
  });

  it("forgets the least recently used keys past maxKeys", () => {
    const b = new LocalTokenBuckets(2, () => 0);
    b.consume("a", 3, spec);
    b.consume("b", 3, spec);
    b.consume("a", 0, spec); // touch a, so b is the oldest
    b.consume("c", 3, spec);
    expect(b.size).toBe(2);
    expect(b.consume("a", 1, spec).allowed).toBe(false);
    expect(b.consume("b", 1, spec).allowed).toBe(true); // forgotten: starts full
  });
});
