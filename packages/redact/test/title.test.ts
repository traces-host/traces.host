import { buildTrace, truncateTitle } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { redactTrace } from "../src/index.js";
import { assistant, hints, rand, trace, user } from "./helpers.js";

/** docs/plans/PRODUCTION_READINESS_PLAN.md §R19. */

const H = hints({ usernames: ["jmarlow"], homeDirs: ["/Users/jmarlow"] });
const ghToken = () => ["gh", "p_", rand(36)].join("");
const WELL_FORMED = /\[REDACTED_(?![A-Z0-9_]+(?:: [^\]\n]{1,80})?\])/;

describe("titles", () => {
  it("cuts titles between words", () => {
    expect(truncateTitle("short", 10)).toBe("short");
    expect(truncateTitle("alpha beta gamma delta", 15)).toBe("alpha beta…");
    expect(truncateTitle("please send it to a.b@fastmail.com today", 30)).toBe(
      "please send it to…",
    );
    // A token that doesn't fit is dropped, however long: never kept in part.
    expect(truncateTitle("x".repeat(40), 10)).toBe("…");
    expect(truncateTitle(`fix ${"y".repeat(40)}`, 10)).toBe("fix…");
    expect(truncateTitle(`rotate it ${["gh", "p_"].join("")}${"A".repeat(36)} now`, 30)).toBe(
      "rotate it…",
    );
  });

  it("rebuilds a derived title from the redacted prompt (secret across the cut)", async () => {
    const tok = ghToken();
    const prompt = `${"Please deploy the service and then push the release branch using the token ".padEnd(100, ".")} ${tok} thanks`;
    const t = trace([user(prompt), assistant("ok")], { title: undefined });
    // buildTrace derived the title from the raw prompt and dropped the cut token.
    expect(t.title).not.toContain("ghp_");
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.trace.title).not.toContain(tok.slice(0, 8));
    expect(r.trace.title).toMatch(/^Please deploy the service/);
    expect(r.trace.title).not.toMatch(WELL_FORMED);
    expect(r.trace.title.length).toBeLessThanOrEqual(120);
  });

  it("carries the prompt's placeholders and never cuts one in half", async () => {
    const prompt = `Send the report to ${"maria.k".padEnd(10, "x")}@fastmail.com ${"and also cc the team ".repeat(4)}and ${"a".repeat(3)}@proton.me now`;
    const t = trace([user(prompt)], { title: undefined });
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.trace.title).toMatch(/^Send the report to \[REDACTED_EMAIL_1\] and also/);
    expect(r.trace.title).not.toMatch(WELL_FORMED);
    expect(r.trace.title).not.toContain("fastmail");
    // Idempotent: a second pass keeps the same title.
    const again = await redactTrace(r.trace, { hints: H, mode: "server" });
    expect(again.trace.title).toBe(r.trace.title);
  });

  it("scans an agent-set title whole: buildTrace cuts it between words", async () => {
    const email = "quillon.vantongeren@proton.me";
    const title = `${"Investigate the flaky retry test in the HTTP client ".repeat(5).slice(0, 280)} ${email} and more words`;
    const t = buildTrace({
      agent: "claude-code",
      agentVersion: "2.3.1",
      parserVersion: "parsers@test",
      messages: [user("hi")],
      title,
    });
    expect(t.title.length).toBeLessThanOrEqual(300);
    expect(t.title).not.toMatch(/quillon\.vant(?!ongeren@proton\.me)/);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.trace.title).not.toContain("quillon");
    expect(r.trace.title).not.toContain("proton.me");
  });

  it("drops an agent-set title's long last token instead of keeping part of it", async () => {
    const tok = ghToken();
    const title = `Use ${tok}${tok}${tok}${tok} for the deploy`;
    const t = buildTrace({
      agent: "claude-code",
      agentVersion: "2.3.1",
      parserVersion: "parsers@test",
      messages: [user("hi")],
      title: `${"word ".repeat(10)}${tok.repeat(8)}`,
    });
    expect(t.title).toBe(`${"word ".repeat(10).trimEnd()}…`);
    expect(truncateTitle(title, 100)).toBe("Use…");
  });

  it("drops the partial last token of a title an older parser cut mid-token", async () => {
    const tok = ghToken();
    const t = trace([user("hi")]);
    const cut = { ...t, title: `${"Rotate the key ".repeat(20)}${tok}`.slice(0, 300) };
    expect(cut.title.length).toBe(300);
    const r = await redactTrace(cut, { hints: H, mode: "server" });
    expect(r.trace.title).toBe(`${"Rotate the key ".repeat(20).trimEnd()}…`);
  });
});
