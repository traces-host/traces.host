import {
  buildTrace,
  KNOWN_SECRET_PREFIXES,
  type Message,
  parseTrace,
  ReplacementShape,
  type Trace,
} from "@traces-host/format";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toLabel } from "../src/detect/common.js";
import {
  applyManualRedactions,
  applySurrogates,
  type RedactResult,
  redactTrace,
  SURROGATE_VERSION,
  scanText,
} from "../src/index.js";
import { BETTERLEAKS_RULES } from "../src/rules/betterleaks.generated.js";
import { CUSTOM_RULES } from "../src/rules/custom.js";
import { defaultShape, generate } from "../src/surrogates/generate.js";
import { Rng as SRng, surrogateKey } from "../src/surrogates/rng.js";
import { allText, buildRecallCorpus, corpusHints } from "./corpus/build.js";
import { HINT_GENERATORS, PII_GENERATORS, SECRET_GENERATORS } from "./corpus/plants.js";
import { Rng } from "./corpus/random.js";
import { hints, texts, tool, trace, user } from "./helpers.js";

const H = hints({
  usernames: ["jmarlow"],
  homeDirs: ["/Users/jmarlow"],
  fullNames: ["Jordan Marlow"],
  emails: ["jordan.marlow@acme-robotics.com"],
  deny: ["Project Falcon"],
  projectRoot: "/Users/jmarlow/code/rocket",
});

const ghp = () => ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0"].join("");

async function redacted(messages: Message[]): Promise<Trace> {
  return (await redactTrace(trace(messages), { hints: H, mode: "client" })).trace;
}

/** Quotes, backslashes or control characters (other than newline) would need escaping. */
const jsonUnsafe = (v: string) =>
  /["\\']/.test(v) || [...v].some((c) => c.charCodeAt(0) < 32 && c !== "\n");

describe("applySurrogates", () => {
  it("replaces every placeholder with realistic, reserved-range values", async () => {
    const t = await redacted([
      user(
        "I'm Jordan Marlow (jmarlow), jordan.marlow@acme-robotics.com; also bob.smith@gmail.com, +1 (415) 867-5309.",
      ),
      user(
        "IP 34.120.55.7, card 4539 1488 0343 6467, SSN 536-22-8811, IBAN DE44500105175407324931.",
      ),
      user("Project Falcon ships from 1600 Maple Avenue, Apt 4, Springfield, IL 62704."),
    ]);
    const { trace: out, map, count } = applySurrogates(t, { seed: "t_1" });
    const all = texts(out).join("\n");
    expect(all).not.toMatch(/\[REDACTED_/);
    expect(count).toBeGreaterThanOrEqual(11);
    expect(parseTrace(out).ok).toBe(true);
    expect(out.redaction?.surrogates).toEqual({ version: SURROGATE_VERSION, map });

    const persona = map["[REDACTED_PERSON_1]"]!;
    expect(persona).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    const [first, last] = persona.toLowerCase().split(" ");
    // The uploader's name, email and username share one synthetic persona.
    expect(map["[REDACTED_EMAIL_1]"]).toMatch(
      new RegExp(`^${first}\\.${last}@[a-z]+\\.example\\.com$`),
    );
    expect(map["[REDACTED_USERNAME_1]"]).toBe(`${first![0]}${last}`);
    expect(map["[REDACTED_EMAIL_2]"]).toMatch(/^[a-z]+\.[a-z]+@example\.(?:com|org|net)$/);
    expect(map["[REDACTED_PHONE_1]"]).toMatch(/^\+1 \(\d{3}\) 555-01\d{2}$/);
    expect(map["[REDACTED_IP_1]"]).toMatch(/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
    expect(map["[REDACTED_CREDIT_CARD_1]"]).toMatch(/^4\d{3} \d{4} \d{4} \d{4}$/);
    expect(map["[REDACTED_SSN_1]"]).toMatch(/^987-65-432\d$/);
    expect(map["[REDACTED_IBAN_1]"]).toBe("DE89370400440532013000");
    expect(map["[REDACTED_CUSTOM_1]"]).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(map["[REDACTED_ADDRESS_1]"]).toMatch(/^\d+ [A-Z][a-z]+ [A-Z][a-z]+, Apt \d+, [A-Z]/);
  });

  it("synthetic PII never trips the detectors", async () => {
    const t = await redacted([
      user("a@corp.io b@gmail.com c@x.edu +1 (415) 867-5309 +44 7911 123456 0412 345 678"),
      user(
        "34.120.55.7 2606:4700:4700::1111 4539 1488 0343 6467 536-22-8811 DE44500105175407324931",
      ),
    ]);
    for (let s = 0; s < 20; s++) {
      const { map } = applySurrogates(t, { seed: `seed-${s}` });
      for (const [ph, v] of Object.entries(map)) {
        if (/MAC|PERSON/.test(ph)) continue;
        expect(scanText(v), `${ph} → ${v}`).toEqual([]);
      }
    }
  });

  it("is deterministic per seed and differs across seeds", async () => {
    const t = await redacted([user(`mail bob.smith@gmail.com, token ${ghp()}`)]);
    const a = applySurrogates(t, { seed: "t_a" });
    const b = applySurrogates(t, { seed: "t_a" });
    const c = applySurrogates(t, { seed: "t_b" });
    expect(JSON.stringify(a.trace)).toBe(JSON.stringify(b.trace));
    expect(a.map).not.toEqual(c.map);
  });

  it("keeps one identity everywhere: text, tool args/results, tool names, subagents", async () => {
    const sub = {
      id: "s1",
      parent_tool_call_id: null,
      agent_type: null,
      models: ["m"],
      usage: null,
      messages: [user("ask bob.smith@gmail.com about Project Falcon")],
      subagents: [],
    };
    const t = await redactTrace(
      trace(
        [
          user("email bob.smith@gmail.com"),
          ...tool(
            "mcp__project-falcon__send",
            "mcp",
            { to: "bob.smith@gmail.com" },
            "sent to bob.smith@gmail.com",
          ),
        ],
        { subagents: [sub] },
      ),
      { hints: hints({ deny: ["project-falcon", "Project Falcon"] }), mode: "client" },
    );
    const { trace: out, map } = applySurrogates(t.trace, { seed: "x" });
    const email = map["[REDACTED_EMAIL_1]"]!;
    const json = JSON.stringify({ ...out, redaction: null });
    expect(json).not.toContain("[REDACTED_");
    expect(json.split(email).length - 1).toBeGreaterThanOrEqual(4);
    const call = out.messages[1]!.content[0]!;
    expect(call.type === "tool_call" && call.name).toMatch(/^mcp__[a-z]+-[a-z]+__send$/);
    expect(out.tools.map((x) => x.name).join()).not.toContain("REDACTED");
  });

  it("gives distinct placeholders distinct values that avoid words already in the trace", async () => {
    const people = Array.from({ length: 12 }, (_, i) => `p${i}@corp${i}.io`).join(" ");
    const t = await redacted([user(people)]);
    const { map } = applySurrogates(t, { seed: "d" });
    const values = Object.values(map);
    expect(new Set(values).size).toBe(values.length);

    const named = await redacted([user("I'm Jordan Marlow")]);
    const first = applySurrogates(named, { seed: "same" }).map["[REDACTED_PERSON_1]"]!;
    const withName = await redacted([user(`I'm Jordan Marlow; cc ${first.split(" ")[0]}`)]);
    const second = applySurrogates(withName, { seed: "same" }).map["[REDACTED_PERSON_1]"]!;
    expect(second.split(" ")[0]).not.toBe(first.split(" ")[0]);
  });

  it("adapts the surface form to slug, URL-encoded and escaped contexts", async () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      ...Array.from(
        { length: 6 },
        () => "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaGmP7c8cT8Wk3pQ",
      ),
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const t = await redacted([
      user("Hi Jordan Marlow, see /tmp/-Users-jmarlow-x and https://x.io/s?q=Jordan%20Marlow"),
      ...tool(
        "Read",
        "read",
        { file_path: "notes.txt" },
        `{"key": "${pem.replace(/\n/g, "\\n")}"}`,
      ),
      ...tool("Read", "read", { file_path: "k.txt" }, pem),
    ]);
    const { trace: out, map } = applySurrogates(t, { seed: "ctx" });
    const person = map["[REDACTED_PERSON_1]"]!;
    const [a, escaped, raw] = texts(out);
    expect(a).toContain(`Hi ${person},`);
    expect(a).toMatch(/-Users-[a-z]+-x/);
    expect(a).toContain(`q=${encodeURIComponent(person)}`);
    expect(escaped).not.toContain("\n");
    expect(escaped).toMatch(/^\{"key": "-----BEGIN RSA PRIVATE KEY-----\\n[A-Za-z0-9+/]{64}\\n/);
    expect(JSON.parse(escaped!).key).toMatch(/-----END RSA PRIVATE KEY-----$/);
    expect(raw!.split("\n")).toHaveLength(8);
  });

  it("turns whole-file redactions into an omission note (or keeps them)", async () => {
    const t = await redacted([
      ...tool("Bash", "shell", { command: "cat .env" }, "DATABASE_URL=postgres://u:p@h/db"),
    ]);
    expect(texts(t)[0]).toBe("[REDACTED_FILE_CONTENT: .env]");
    expect(texts(applySurrogates(t, { seed: "f" }).trace)[0]).toBe("<contents of .env omitted>");
    expect(texts(applySurrogates(t, { seed: "f", fileContent: "keep" }).trace)[0]).toBe(
      "[REDACTED_FILE_CONTENT: .env]",
    );
  });

  it("returns traces without placeholders unchanged", () => {
    const t = trace([user("nothing to see")]);
    const r = applySurrogates(t, { seed: "n" });
    expect(r.trace).toBe(t);
    expect(r.count).toBe(0);
  });

  it("falls back to label defaults for every rule label and legacy traces", () => {
    const labels = new Set<string>([
      ...CUSTOM_RULES.map((r) => r.label),
      ...BETTERLEAKS_RULES.map((r) => `SECRET_${toLabel(r.id)}`),
      ...["EMAIL", "PHONE", "IP", "MAC", "CREDIT_CARD", "SSN", "IBAN", "GEO", "ADDRESS"],
      ...["PERSON", "ORG", "LOCATION", "USERNAME", "GIT_OWNER", "GIT_REPO", "HOST", "DOMAIN"],
      ...["SSH_PUBLIC_KEY", "URL", "ACCOUNT_NUMBER", "DATE", "HIGH_ENTROPY", "CUSTOM", "MANUAL"],
    ]);
    const key = surrogateKey("labels");
    for (const label of labels) {
      const shape = defaultShape(label);
      expect(ReplacementShape.safeParse(shape).success, label).toBe(true);
      const v = generate(shape, {
        rng: new SRng(key, label),
        attempt: 0,
        persona: { first: "Ada", last: "Okafor" },
      });
      expect(v.length, label).toBeGreaterThan(0);
      expect(jsonUnsafe(v), label).toBe(false);
    }
    // A trace from an older CLI (no shapes) still renders.
    const legacy = trace([user("hi [REDACTED_PERSON_1] key [REDACTED_SECRET_AWS_ACCESS_KEY_1]")]);
    const out = texts(applySurrogates(legacy, { seed: "l" }).trace)[0]!;
    expect(out).toMatch(/^hi [A-Z][a-z]+ [A-Z][a-z]+ key AKIA[A-Z2-7]{16}$/);
  });

  it("generated values are JSON- and shell-safe across seeds", async () => {
    const t = await redacted([
      user(
        "Jordan Marlow jordan.marlow@acme-robotics.com bob@x.io 1600 Maple Avenue, Springfield, IL 62704",
      ),
      user(`token ${ghp()} Project Falcon 34.120.55.7 0412 345 678 +44 7911 123456`),
    ]);
    for (let s = 0; s < 30; s++)
      for (const v of Object.values(applySurrogates(t, { seed: String(s) }).map))
        expect(jsonUnsafe(v), v).toBe(false);
  });
});

describe("replacement shapes", () => {
  it("records shapes on manual redactions (classifying recognizable values)", async () => {
    // Reserved domains are not auto-detected, but a reviewer may still redact them by hand.
    const t = await redacted([user("ship Apollo to alice@corp.test")]);
    const { trace: out } = applyManualRedactions(t, ["Apollo", "alice@corp.test"]);
    const shapes = out.redaction?.shapes ?? {};
    const kinds = Object.entries(shapes)
      .filter(([k]) => k.startsWith("[REDACTED_MANUAL_"))
      .map(([, s]) => s.kind)
      .sort();
    expect(kinds).toEqual(["email", "term"]);
    const rendered = texts(applySurrogates(out, { seed: "m" }).trace)[0]!;
    expect(rendered).toMatch(/^ship [A-Z][a-z]+ to [a-z.]+@[a-z.]+$/);
  });

  it("merges shapes across passes and prunes placeholders that are gone", async () => {
    const first = await redactTrace(trace([user(`one bob@corp.io`)]), { hints: H, mode: "client" });
    const withNew = {
      ...first.trace,
      messages: [...first.trace.messages, user(`two ${ghp()}`)],
    };
    const second = await redactTrace(withNew, { hints: H, mode: "server" });
    expect(Object.keys(second.trace.redaction?.shapes ?? {}).sort()).toEqual([
      "[REDACTED_EMAIL_1]",
      "[REDACTED_SECRET_GITHUB_TOKEN_1]",
    ]);
    expect(second.report.shapes).toEqual(second.trace.redaction?.shapes);
    const dropped = await redactTrace(trace([user("no placeholders")]), {
      hints: H,
      mode: "server",
    });
    expect(dropped.trace.redaction?.shapes).toBeUndefined();
  });

  it("never copy characters of the original value (only allowlisted prefixes)", async () => {
    const gens = [
      ...Object.values(SECRET_GENERATORS),
      ...Object.values(PII_GENERATORS),
      ...Object.values(HINT_GENERATORS),
    ];
    const hintsAll = corpusHints();
    await fc.assert(
      fc.asyncProperty(fc.nat(gens.length - 1), fc.nat(), async (g, seed) => {
        const { values, text } = gens[g]!(new Rng(seed));
        const r = await redactTrace(
          buildTrace({
            agent: "pi",
            agentVersion: null,
            parserVersion: "p",
            title: "t",
            messages: [user(text)],
          }),
          { hints: hintsAll, mode: "client" },
        );
        for (const shape of Object.values(r.trace.redaction?.shapes ?? {})) {
          expect(ReplacementShape.safeParse(shape).success).toBe(true);
          if (shape.kind === "token" && shape.prefix)
            expect(KNOWN_SECRET_PREFIXES).toContain(shape.prefix);
          const { prefix: _p, ...rest } = shape as { prefix?: string };
          const json = JSON.stringify(rest).toLowerCase();
          for (const v of values) {
            const lower = v.toLowerCase();
            for (let i = 0; i + 8 <= lower.length; i++)
              expect(json.includes(lower.slice(i, i + 8)), `${v} in ${json}`).toBe(false);
          }
        }
      }),
      { numRuns: 150, seed: 7 },
    );
  });
});

describe("recall corpus with surrogates", async () => {
  const corpus = buildRecallCorpus(99, { secret: 2, pii: 3, hint: 2, file: 1 });
  const results: RedactResult[] = [];
  for (const t of corpus.traces)
    results.push(await redactTrace(t, { hints: corpusHints(), mode: "client" }));

  it("produces valid, placeholder-free traces that leak no planted value", () => {
    for (const [i, r] of results.entries()) {
      const { trace: out } = applySurrogates(r.trace, { seed: `corpus-${i}` });
      expect(parseTrace(out).ok).toBe(true);
      // The redaction block's shape and surrogate maps are keyed by placeholder by design.
      const text = allText({ ...out, redaction: undefined });
      expect(text).not.toMatch(/\[REDACTED_/);
      for (const p of corpus.plants)
        for (const v of p.values) {
          if (v.length < 6) continue;
          const hit =
            p.group === "hint" ? text.toLowerCase().includes(v.toLowerCase()) : text.includes(v);
          // Values the redactor itself missed are covered by the recall tests, not here.
          if (hit) expect(allText(r.trace).toLowerCase()).toContain(v.toLowerCase());
        }
    }
  });
});
