import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Message, parseTrace, type Trace } from "@traces-host/format";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_SCORE, MIN_SCORE, scoreTrace } from "../src/index.js";
import { edit, PROMPT, read, say, sh, trace, user } from "./helpers.js";

const FIXTURES = join(import.meta.dirname, "../../../fixtures");

function loadFixture(agent: string): Trace {
  const raw = JSON.parse(readFileSync(join(FIXTURES, agent, "expected.trace.json"), "utf8"));
  const parsed = parseTrace(raw);
  if (!parsed.ok) throw new Error(parsed.issues.join("\n"));
  return parsed.trace;
}

describe("agent fixtures", () => {
  it.each(["claude-code", "codex", "gemini-cli", "opencode"])("%s scores sensibly", (agent) => {
    const e = scoreTrace(loadFixture(agent));
    expect(e.score).toBeGreaterThanOrEqual(MIN_SCORE);
    expect(e.score).toBeLessThanOrEqual(MAX_SCORE);
    expect(e.confidence).toBeGreaterThan(0);
    expect({
      score: e.score,
      confidence: e.confidence,
      taskType: e.taskType,
      signals: Object.fromEntries(e.signals.map((s) => [s.code, s.value])),
      unmeasured: e.unmeasured.map((u) => u.code),
    }).toMatchSnapshot();
  });
});

/** Random sessions assembled from realistic building blocks. */
const block = fc.oneof(
  fc.constantFrom<Message[]>(
    read("src/a.ts"),
    read("src/b.ts"),
    edit("src/a.ts", "x", "y"),
    edit("README.md"),
    sh("pnpm test", "Tests 3 passed"),
    sh("pnpm test", "Tests 1 failed", true),
    sh("ls", "a b"),
    sh("grep -rn foo src", "", true),
    sh("pnpm build", "Build succeeded"),
    sh("./run.sh", "done"),
    [say("Working on it.")],
    [user("that's wrong, try again")],
    [user("thanks, works now")],
    [{ role: "event", event: "interrupted", content: [] }],
    [{ role: "event", event: "compaction", content: [{ type: "compaction", text: "summary" }] }],
  ),
  fc.string({ maxLength: 80 }).map((s) => sh(s, s)),
  fc.string({ maxLength: 80 }).map((s) => [user(s)]),
);
const session = fc.tuple(
  fc.constantFrom("claude-code", "codex", "gemini-cli", "opencode", "pi" as const),
  fc.array(block, { maxLength: 30 }),
);

describe("properties", () => {
  it("score and confidence are always bounded, finite and deterministic", () => {
    fc.assert(
      fc.property(session, ([agent, blocks]) => {
        const t = trace([user(PROMPT), ...blocks.flat()], { agent });
        const e = scoreTrace(t);
        expect(e.score).toBeGreaterThanOrEqual(MIN_SCORE);
        expect(e.score).toBeLessThanOrEqual(MAX_SCORE);
        expect(e.confidence).toBeGreaterThanOrEqual(0);
        expect(e.confidence).toBeLessThanOrEqual(1);
        for (const s of e.signals) {
          expect(s.value).toBeGreaterThanOrEqual(-1);
          expect(s.value).toBeLessThanOrEqual(1);
        }
        expect(scoreTrace(t)).toEqual(e);
      }),
      { numRuns: 300 },
    );
  });

  it("a passing check after the last edit never lowers the score", () => {
    let n = 0;
    fc.assert(
      fc.property(session, ([agent, blocks]) => {
        const prefix = [user(PROMPT), ...blocks.flat(), ...edit("src/z.ts", "p", "q")];
        // Unique output so the added check can never form a loop.
        const check = sh("pnpm test", `Tests ${++n + 1} passed`);
        const without = scoreTrace(trace([...prefix, say("Done.")], { agent }));
        const withCheck = scoreTrace(trace([...prefix, ...check, say("Done.")], { agent }));
        expect(withCheck.score).toBeGreaterThanOrEqual(without.score - 1e-9);
      }),
      { numRuns: 300 },
    );
  });
});
