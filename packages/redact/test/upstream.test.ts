import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BETTERLEAKS_DROPPED, BETTERLEAKS_RULES } from "../src/rules/betterleaks.generated.js";
import { ruleStats, scanSecrets } from "../src/rules/engine.js";

const here = dirname(fileURLToPath(import.meta.url));

interface PortedTest {
  rule: string;
  kind: "match" | "nomatch";
  component: boolean;
  name: string;
  input: string;
  secret?: string;
}

/** Fixture values are stored reversed + base64 so realistic fake tokens never sit in the repo. */
const decode = (s: string) =>
  Array.from(Buffer.from(s, "base64").toString("utf8")).reverse().join("");

const fixture = JSON.parse(
  readFileSync(join(here, "fixtures/betterleaks-tests.generated.json"), "utf8"),
) as {
  encoding: string;
  tests: PortedTest[];
};

describe("betterleaks port", () => {
  it("converts every upstream rule", () => {
    const stats = ruleStats();
    console.log(
      `betterleaks rules: ${BETTERLEAKS_RULES.length} upstream, ${BETTERLEAKS_DROPPED.length} dropped, ${stats.upstreamActive} active, ${stats.custom} custom`,
    );
    expect(BETTERLEAKS_RULES.length).toBeGreaterThanOrEqual(480);
    expect(stats.upstreamActive).toBeGreaterThanOrEqual(BETTERLEAKS_RULES.length - 5);
  });

  it("passes upstream true-positive examples", () => {
    expect(fixture.encoding).toBe("reversed-base64");
    const matches = fixture.tests.filter((t) => t.kind === "match");
    const failing = new Map<string, number>();
    let pass = 0;
    for (const t of matches) {
      const input = decode(t.input);
      const secret = t.secret ? decode(t.secret) : "";
      const found = scanSecrets(input, { only: new Set([t.rule]) });
      const ok = found.some((f) => {
        const v = input.slice(f.start, f.end);
        return !secret || v === secret || v.includes(secret) || secret.includes(v);
      });
      if (ok) pass++;
      else failing.set(t.rule, (failing.get(t.rule) ?? 0) + 1);
    }
    const rate = pass / matches.length;
    console.log(
      `upstream true positives: ${pass}/${matches.length} (${(rate * 100).toFixed(2)}%); failing rules: ${[...failing.keys()].join(", ") || "none"}`,
    );
    expect(rate).toBeGreaterThanOrEqual(0.99);
  });

  it("mostly agrees with upstream negative examples", () => {
    const negatives = fixture.tests.filter((t) => t.kind === "nomatch");
    const failing = new Set<string>();
    let pass = 0;
    for (const t of negatives) {
      const found = scanSecrets(decode(t.input), { only: new Set([t.rule]) });
      if (found.length === 0) pass++;
      else failing.add(t.rule);
    }
    const rate = pass / negatives.length;
    console.log(
      `upstream true negatives: ${pass}/${negatives.length} (${(rate * 100).toFixed(2)}%); over-matching rules: ${[...failing].join(", ") || "none"}`,
    );
    expect(rate).toBeGreaterThanOrEqual(0.97);
  });
});

describe("repository hygiene", () => {
  // Shapes GitHub push protection / secret scanners look for. Built from pieces on purpose.
  const shapes: [string, RegExp][] = [
    ["google", new RegExp(["AI", "za[0-9A-Za-z_-]{35}"].join(""))],
    ["github", new RegExp(["gh", "[pousr]_[A-Za-z0-9]{36}"].join(""))],
    ["aws", new RegExp(["AK", "IA[0-9A-Z]{16}"].join(""))],
    ["slack", new RegExp(["xo", "x[baprs]-[0-9]{6,}-[0-9A-Za-z-]{10,}"].join(""))],
    ["stripe", new RegExp(["sk", "_live_[0-9A-Za-z]{20,}"].join(""))],
    [
      "pem",
      new RegExp(
        ["-----BEGIN [A-Z ]*PRI", "VATE KEY-----(?:\\\\n|\\s)+[A-Za-z0-9+/]{40}"].join(""),
      ),
    ],
    [
      "jwt",
      new RegExp(
        ["ey", "J[A-Za-z0-9_-]{10,}\\.ey", "J[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{20,}"].join(""),
      ),
    ],
  ];

  for (const file of [
    "../src/rules/betterleaks.generated.ts",
    "../src/rules/custom.ts",
    "fixtures/betterleaks-tests.generated.json",
  ]) {
    it(`${file} contains no literal credential-shaped strings`, () => {
      const text = readFileSync(join(here, file), "utf8");
      const hits = shapes.filter(([, re]) => re.test(text)).map(([name]) => name);
      expect(hits).toEqual([]);
    });
  }
});
