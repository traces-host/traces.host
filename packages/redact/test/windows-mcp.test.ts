import { describe, expect, it } from "vitest";
import type { Detection } from "../src/detect/common.js";
import { compileHints } from "../src/detect/hints.js";
import { detectHomePaths } from "../src/detect/paths.js";
import { redactTrace } from "../src/index.js";
import { literalCheck } from "../src/verify-literal.js";
import { assistant, hints, texts, tool, trace, user } from "./helpers.js";

/** docs/plans/PRODUCTION_READINESS_PLAN.md §R17 and §R18. */

const homes = (text: string) => {
  const out: Detection[] = [];
  detectHomePaths(text, compileHints(hints()), out);
  return out.map((d) => text.slice(d.start, d.end));
};

describe("home paths in WSL, Git Bash and Windows forms", () => {
  it.each([
    ["ls /mnt/c/Users/OwenQ/Documents", "/mnt/c/Users/OwenQ"],
    ["cd /c/Users/OwenQ/proj && npm test", "/c/Users/OwenQ"],
    ['{"cwd":"\\/mnt\\/d\\/Users\\/OwenQ\\/x"}', "\\/mnt\\/d\\/Users\\/OwenQ"],
    ["C:\\Users\\Jane Doe\\Desktop\\a.txt", "C:\\Users\\Jane Doe"],
    ["C:/Users/Jane Doe/Desktop", "C:/Users/Jane Doe"],
    ['cd "C:\\Users\\Jane Q Doe"', "C:\\Users\\Jane Q Doe"],
    ["/mnt/c/Users/Jane Doe/Downloads", "/mnt/c/Users/Jane Doe"],
    ["/Users/José/code", "/Users/José"],
    ["/home/owen/x", "/home/owen"],
  ])("finds the home in %s", (text, expected) => {
    expect(homes(text)).toEqual([expected]);
  });

  it.each([
    "/mnt/data/models/x",
    "/c/Program Files/Git/bin/bash",
    "/mnt/c/Program Files/nodejs/node.exe",
    "C:\\Users\\Public\\Desktop",
    "/mnt/c/Users/Default User/x",
    "/mnt/c/Windows/System32",
  ])("keeps %s", (text) => {
    expect(homes(text)).toEqual([]);
  });

  it("doesn't swallow a sentence after an unquoted Windows home", () => {
    expect(homes("cd C:\\Users\\jane and then run it")).toEqual(["C:\\Users\\jane"]);
  });

  it("rewrites them in the pipeline, and adds the Windows user of a WSL session to the hints", async () => {
    const h = hints({ usernames: ["owen"], homeDirs: ["/home/owen"] });
    const t = trace([
      user("copy /mnt/c/Users/OwenQ/Downloads/report.pdf here"),
      ...tool("Bash", "shell", { command: "whoami.exe" }, "DESKTOP-1\\OwenQ"),
      assistant("Windows user OwenQ; also C:\\Users\\Jane Doe\\Desktop and /c/Users/OwenQ/x"),
    ]);
    const r = await redactTrace(t, { hints: h, mode: "client" });
    expect(texts(r.trace)).toEqual([
      "copy ~/Downloads/report.pdf here",
      "DESKTOP-1\\[REDACTED_USERNAME_1]",
      "Windows user [REDACTED_USERNAME_1]; also ~\\Desktop and ~/x",
    ]);
    expect(r.blocked).toBe(false);
  });

  it("blocks surviving Windows homes in the literal check", () => {
    const t = trace([
      user("a /mnt/c/users/bob/x"),
      user("b C:\\Users\\Jane Doe\\x"),
      user("c /c/Users/alice/y"),
      user("d /mnt/c/Program Files/x and /mnt/data/y and C:\\Users\\Public\\z"),
    ]);
    expect(literalCheck(t, hints(), new Set()).map((f) => [f.rule, f.field])).toEqual([
      ["literal-home-path", "messages[0].content[0].text"],
      ["literal-home-path", "messages[1].content[0].text"],
      ["literal-home-path", "messages[2].content[0].text"],
    ]);
  });
});

describe("private MCP server names outside the tool name", () => {
  it("redacts them everywhere with the tool name's placeholder", async () => {
    const t = trace([
      user("Use megabank-internal to look up the ledger"),
      ...tool(
        "mcp__megabank-internal__query",
        "mcp",
        { sql: "select 1", source: "Megabank_Internal" },
        "megabank-internal: 1 row",
      ),
      ...tool("mcp__claude_ai_Quillfeather_Ledger__list", "mcp", {}, "Quillfeather Ledger: ok"),
      ...tool("mcp__plugin_kestrelworks_tools__sync", "mcp", {}, "kestrelworks tools synced"),
      ...tool("mcp__github__get_issue", "mcp", { issue_number: 1 }, "github ok"),
      ...tool("mcp__notes__add", "mcp", {}, "notes saved"),
      assistant("Done with megabank-internal."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const all = JSON.stringify(r.trace).toLowerCase();
    for (const v of ["megabank", "quillfeather", "kestrelworks"]) expect(all).not.toContain(v);
    expect(texts(r.trace)[0]).toBe("Use [REDACTED_MCP_SERVER_1] to look up the ledger");
    expect(texts(r.trace).at(-1)).toBe("Done with [REDACTED_MCP_SERVER_1].");
    const names = r.trace.messages.flatMap((m) => (m.role === "tool" ? [m.name] : []));
    expect(names).toEqual([
      "mcp__[REDACTED_MCP_SERVER_1]__query",
      "mcp__[REDACTED_MCP_SERVER_2]__list",
      "mcp__[REDACTED_MCP_SERVER_3]__sync",
      "mcp__github__get_issue",
      "mcp__[REDACTED_MCP_SERVER_4]__add",
    ]);
    // Public and generic names stay in text.
    expect(texts(r.trace)).toContain("github ok");
    expect(texts(r.trace)).toContain("notes saved");
    expect(texts(r.trace)).toContain("[REDACTED_MCP_SERVER_3] tools synced");
    expect(r.blocked).toBe(false);
  });
});
