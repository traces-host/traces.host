import { describe, expect, it } from "vitest";
import { commentSpans, proseSpans } from "../src/detect/ner.js";
import { type NerBackend, type NerEntity, type NerLabel, redactTrace } from "../src/index.js";
import { assistant, hints, texts, tool, trace, user } from "./helpers.js";

/** Mock backend: tags known surface strings. */
function mockNer(table: Record<string, [NerLabel, number]>): NerBackend & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    name: "mock-ner",
    labels: ["person", "org", "location"],
    calls,
    async detect(batch) {
      calls.push(batch);
      return batch.map((text) => {
        const out: NerEntity[] = [];
        for (const [surface, [label, score]] of Object.entries(table)) {
          let i = text.indexOf(surface);
          while (i >= 0) {
            out.push({ start: i, end: i + surface.length, label, score });
            i = text.indexOf(surface, i + 1);
          }
        }
        return out;
      });
    },
  };
}

const H = hints({ usernames: ["jmarlow"] });

describe("NER stage", () => {
  it("applies confident person/org/location entities with consistent placeholders", async () => {
    const ner = mockNer({
      "Sarah Connor": ["person", 0.99],
      Cyberdyne: ["org", 0.95],
      Reykjavik: ["location", 0.97],
      "Low Confidence": ["person", 0.5],
    });
    const t = trace([
      user("Sarah Connor from Cyberdyne in Reykjavik asked. Low Confidence too."),
      assistant("I'll email Sarah Connor."),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client", ner });
    expect(texts(r.trace)).toEqual([
      "[REDACTED_PERSON_1] from [REDACTED_ORG_1] in [REDACTED_LOCATION_1] asked. Low Confidence too.",
      "I'll email [REDACTED_PERSON_1].",
    ]);
    expect(r.report.counts).toMatchObject({ person: 2, org: 1, location: 1 });
    expect(r.report.ner.backend).toBe("mock-ner");
    expect(r.report.ner.bytesScanned).toBeGreaterThan(0);
    expect(r.report.riskFlags.find((f) => f.code === "ner_persons")?.message).toContain(
      "2 person names",
    );
  });

  it("ignores technology names, code identifiers, coarse locations and allowlisted terms", async () => {
    const ner = mockNer({
      React: ["org", 0.99],
      GitHub: ["org", 0.99],
      useState: ["person", 0.99],
      Germany: ["location", 0.99],
      Acme: ["org", 0.99],
      "Next.js": ["org", 0.99],
    });
    const t = trace([
      user("Use React with useState, push to GitHub, deploy Next.js in Germany for Acme."),
    ]);
    const r = await redactTrace(t, { hints: hints({ allow: ["Acme"] }), mode: "client", ner });
    expect(texts(r.trace)[0]).toBe(
      "Use React with useState, push to GitHub, deploy Next.js in Germany for Acme.",
    );
  });

  it("only sends natural language and code comments, within the byte budget", async () => {
    const ner = mockNer({ "Grace Hopper": ["person", 0.99] });
    const code = "const x = 1;\n// Written by Grace Hopper for the billing team\nfunction f() {}\n";
    const t = trace([
      user("hello there friend"),
      ...tool("Read", "read", { file_path: "src/a.ts" }, code),
      assistant(`${"x".repeat(50)} words here`),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client", ner, maxNerBytes: 80 });
    const sent = ner.calls.flat();
    expect(sent).toContain("hello there friend");
    expect(sent.some((s) => s.includes("const x"))).toBe(false);
    expect(texts(r.trace)[1]).toContain("// Written by [REDACTED_PERSON_1] for the billing team");
    expect(r.report.ner.skippedBytes).toBeGreaterThan(0);
    // Text NER never read: high severity, so publishing it needs the user's say-so (§R20).
    const flag = r.report.riskFlags.find((f) => f.code === "ner_budget_exceeded");
    expect(flag?.severity).toBe("high");
    expect(r.blocked).toBe(false);
  });

  it("spends the budget left over on prose in tool output, without flagging what doesn't fit", async () => {
    const ner = mockNer({ "Grace Hopper": ["person", 0.99], "Ada Lovelace": ["person", 0.99] });
    const out = [
      "Issue #12 opened by Grace Hopper on 2026-11-02",
      "const grace = { id: 1, handle: 'gh' }; // x",
      `blob ${"QUJD".repeat(20)}`,
      "The deploy failed because Ada Lovelace rotated the staging credentials.",
    ].join("\n");
    const t = trace([
      user("summarize the issue"),
      ...tool("mcp__github__get_issue", "mcp", { issue_number: 12 }, out),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client", ner });
    const sent = ner.calls.flat();
    expect(sent).toContain("Issue #12 opened by Grace Hopper on 2026-11-02");
    expect(sent.some((s) => s.includes("const grace") || s.includes("QUJD"))).toBe(false);
    expect(texts(r.trace)[1]).toBe(
      [
        "Issue #12 opened by [REDACTED_PERSON_1] on 2026-11-02",
        "const grace = { id: 1, handle: 'gh' }; // x",
        `blob ${"QUJD".repeat(20)}`,
        "The deploy failed because [REDACTED_PERSON_2] rotated the staging credentials.",
      ].join("\n"),
    );
    // Over budget: tool prose is dropped silently, natural text still counts as skipped.
    const small = mockNer({});
    const r2 = await redactTrace(t, { hints: H, mode: "client", ner: small, maxNerBytes: 30 });
    expect(small.calls.flat()).toEqual(["Test trace", "summarize the issue"]);
    expect(r2.report.ner.skippedBytes).toBe(0);
    expect(r2.report.riskFlags.some((f) => f.code === "ner_budget_exceeded")).toBe(false);
  });

  it("finds prose chunks in tool output", () => {
    const text = [
      "PASS  src/http.test.ts (12 tests) 431ms",
      "The retry loop gives up after three attempts and reports the last error.",
      "It was reviewed by the platform team last week.",
      "function retry(fn) { return fn(); }",
      "# a comment about the retry loop here",
      `sha256 ${"ab12".repeat(16)} and some words after it`,
    ].join("\n");
    expect(proseSpans(text).map((s) => text.slice(s.start, s.end))).toEqual([
      "The retry loop gives up after three attempts and reports the last error.\nIt was reviewed by the platform team last week.",
    ]);
  });

  it("maps entities that match identity hints to the hint placeholder", async () => {
    const ner = mockNer({ Jmarlow: ["person", 0.99] });
    const r = await redactTrace(trace([user("ping jmarlow; Jmarlow said hi")]), {
      hints: H,
      mode: "client",
      ner,
    });
    expect(texts(r.trace)[0]).toBe("ping [REDACTED_USERNAME_1]; [REDACTED_USERNAME_1] said hi");
  });

  it("survives a failing backend", async () => {
    const ner: NerBackend = {
      name: "broken",
      labels: ["person"],
      detect: async () => Promise.reject(new Error("boom")),
    };
    const r = await redactTrace(trace([user("hi Ada")]), { hints: H, mode: "client", ner });
    expect(texts(r.trace)[0]).toBe("hi Ada");
    expect(r.report.riskFlags.find((f) => f.code === "ner_failed")?.severity).toBe("high");
    // NER was loaded, so the run isn't also reported as not run.
    expect(r.report.riskFlags.some((f) => f.code === "ner_not_run")).toBe(false);
    // The error detail (may contain local paths) stays out of the uploaded summary.
    const uploaded = r.trace.redaction?.risk_flags?.find((f) => f.code === "ner_failed");
    expect(uploaded?.message).toBe("NER failed and was skipped");
  });

  it("finds comment blocks", () => {
    const text =
      "a = 1\n# compute the total for each user\n# then send the report\nb = 2\n/* short */\n";
    const spans = commentSpans(text);
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "# compute the total for each user\n# then send the report",
    ]);
  });
});
