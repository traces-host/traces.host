import { buildTrace, forEachTraceString, type Message } from "@traces-host/format";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PLACEHOLDER_RE, redactTrace } from "../src/index.js";
import { corpusHints } from "./corpus/build.js";
import { HINT_GENERATORS, PII_GENERATORS, SECRET_GENERATORS } from "./corpus/plants.js";
import { Rng } from "./corpus/random.js";

const gens = [
  ...Object.values(SECRET_GENERATORS),
  ...Object.values(PII_GENERATORS),
  ...Object.values(HINT_GENERATORS),
];
const words = [
  "the",
  "retry",
  "test",
  "is",
  "flaky",
  "because",
  "timer",
  "fires",
  "late",
  "fix",
  "src/http.ts:42",
  "npm",
  "run",
  "build",
  "v1.2.3",
  "ok",
  "\n",
  "```ts",
  "const",
  "=",
  "{",
  "}",
];

const plantArb = fc
  .record({ gen: fc.nat(gens.length - 1), seed: fc.nat() })
  .map(({ gen, seed }) => gens[gen]!(new Rng(seed)).text);
const fragArb = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .array(fc.constantFrom(...words), { minLength: 1, maxLength: 12 })
      .map((w) => w.join(" ")),
  },
  { weight: 2, arbitrary: plantArb },
);
const textArb = fc.array(fragArb, { minLength: 1, maxLength: 5 }).map((f) => f.join(" "));
const messageArb: fc.Arbitrary<Message> = fc.oneof(
  textArb.map((text): Message => ({ role: "user", content: [{ type: "text", text }] })),
  textArb.map(
    (text): Message => ({
      role: "assistant",
      model: "m",
      usage: null,
      content: [{ type: "text", text }],
    }),
  ),
);
const traceArb = fc
  .array(messageArb, { minLength: 1, maxLength: 6 })
  .map((messages) =>
    buildTrace({ agent: "codex", agentVersion: "1", parserVersion: "p", messages, title: "t" }),
  );

const hints = corpusHints();
const strings = (t: ReturnType<typeof buildTrace>) => {
  const out: string[] = [];
  forEachTraceString(t, (v) => out.push(v));
  return out;
};
const PH_FULL = new RegExp(`^${PLACEHOLDER_RE.source}$`);
// Fake SHAs are re-faked on every pass by design; everything else is stable. Normalise inside each
// string value, not the serialised JSON: there a newline is the two characters `\n`, so a SHA that
// starts a line has no word boundary before it and would escape the regex.
const normShas = (x: unknown) =>
  JSON.stringify(x, (_key, value: unknown) =>
    typeof value === "string" ? value.replace(/\b[0-9a-f]{7,40}\b/g, "<sha>") : value,
  );

describe("properties", () => {
  it("verification passes on redacted output and every emitted placeholder is well-formed", async () => {
    await fc.assert(
      fc.asyncProperty(traceArb, async (t) => {
        const r = await redactTrace(t, { hints, mode: "client" });
        expect(r.report.verification.findings).toEqual([]);
        for (const s of strings(r.trace)) {
          for (const m of s.matchAll(/\[REDACTED_[^\]]*\]/g)) expect(m[0]).toMatch(PH_FULL);
          expect((s.match(/\[REDACTED_/g) ?? []).length).toBe(
            (s.match(new RegExp(PLACEHOLDER_RE.source, "g")) ?? []).length,
          );
        }
      }),
      { numRuns: 60 },
    );
  });

  it("the same value always gets the same placeholder within a trace", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat(Object.keys(SECRET_GENERATORS).length - 1),
        fc.nat(),
        fc.integer({ min: 2, max: 4 }),
        async (g, seed, copies) => {
          const gen = Object.values(SECRET_GENERATORS)[g]!;
          const { values, text } = gen(new Rng(seed));
          const messages: Message[] = Array.from({ length: copies }, (_, i) => ({
            role: "user",
            content: [{ type: "text", text: `copy ${i} :: ${text}` }],
          }));
          const r = await redactTrace(
            buildTrace({
              agent: "pi",
              agentVersion: null,
              parserVersion: "p",
              messages,
              title: "t",
            }),
            { hints, mode: "client" },
          );
          const replaced = r.trace.messages.map((m) =>
            m.content[0]!.type === "text" ? m.content[0]!.text.replace(/^copy \d+ :: /, "") : "",
          );
          expect(new Set(replaced).size).toBe(1);
          for (const v of values) expect(replaced[0]!.includes(v)).toBe(false);
          expect(replaced[0]).toMatch(/\[REDACTED_/);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("is idempotent", async () => {
    await fc.assert(
      fc.asyncProperty(traceArb, async (t) => {
        const once = await redactTrace(t, { hints, mode: "client" });
        const twice = await redactTrace(once.trace, { hints, mode: "server" });
        expect(normShas(twice.trace.messages)).toBe(normShas(once.trace.messages));
      }),
      { numRuns: 40 },
    );
  });

  it("is idempotent when a faked SHA starts a line (fast-check seed 255250989)", async () => {
    const text =
      "^32789a7 (Bartholomew Ferreira-Vasquez 2026-11-20 10:00:00 +0000 12) const delay = 1000;\n" +
      "931e6bac (Bartholomew Ferreira-Vasquez 2026-11-21 09:12:40 -0500 13) retry(fn); git config user.email jamie.doakes@doakesworks.io";
    const t = buildTrace({
      agent: "codex",
      agentVersion: "1",
      parserVersion: "p",
      messages: [
        { role: "assistant", model: "m", usage: null, content: [{ type: "text", text }] },
        { role: "user", content: [{ type: "text", text: "the" }] },
      ],
      title: "t",
    });
    const once = await redactTrace(t, { hints, mode: "client" });
    const twice = await redactTrace(once.trace, { hints, mode: "server" });
    expect(normShas(twice.trace.messages)).toBe(normShas(once.trace.messages));
    expect(normShas(once.trace.messages)).toContain("\\n<sha> (Bartholomew");
  });
});
