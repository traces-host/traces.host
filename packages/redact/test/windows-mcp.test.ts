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
    // A capitalised folder name takes the capitalised words after it, up to a plain word.
    expect(homes("C:\\Users\\Jane Doe and then I ran it")).toEqual(["C:\\Users\\Jane Doe"]);
    expect(homes("C:\\Users\\Jane Then I ran it")).toEqual(["C:\\Users\\Jane"]);
    expect(homes("C:\\Users\\jane, then")).toEqual(["C:\\Users\\jane"]);
  });

  it.each([
    ["PS C:\\Users\\Jane Doe> dir", "C:\\Users\\Jane Doe"],
    ["C:\\Users\\Jane Doe>echo hi", "C:\\Users\\Jane Doe"],
    ["$ pwd\n/c/Users/Jane Doe\n$ ls", "/c/Users/Jane Doe"],
    ["/c/Users/Jane Doe", "/c/Users/Jane Doe"],
    ["My home is C:\\Users\\Jane Doe, and that is where it lives", "C:\\Users\\Jane Doe"],
    ["it is in C:\\Users\\jane doe", "C:\\Users\\jane doe"],
    ["home: C:\\Users\\Jane Doe; cwd: x", "C:\\Users\\Jane Doe"],
    ["/cygdrive/c/Users/Jane Doe/proj", "/cygdrive/c/Users/Jane Doe"],
    ["cd /cygdrive/d/Users/owenq/x", "/cygdrive/d/Users/owenq"],
    ["\\\\wsl$\\Ubuntu\\home\\owenq\\proj", "\\\\wsl$\\Ubuntu\\home\\owenq"],
    [
      "\\\\wsl.localhost\\Ubuntu-24.04\\home\\owenq",
      "\\\\wsl.localhost\\Ubuntu-24.04\\home\\owenq",
    ],
    ["//wsl$/Debian/home/owenq/x", "//wsl$/Debian/home/owenq"],
  ])("takes the whole Windows home in %s", (text, expected) => {
    expect(homes(text)).toEqual([expected]);
  });

  it("leaves no part of a Windows home with a space in the pipeline output", async () => {
    const t = trace([
      ...tool(
        "Bash",
        "shell",
        { command: "dir" },
        "PS C:\\Users\\Jane Doe> dir\nC:\\Users\\Jane Doe>echo hi",
      ),
      ...tool("Bash", "shell", { command: "pwd" }, "/c/Users/Jane Doe\n"),
      assistant("My home is C:\\Users\\Jane Doe, and the repo is under it."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    expect(JSON.stringify(r.trace)).not.toContain("Doe");
    expect(texts(r.trace)).toEqual([
      "PS ~> dir\n~>echo hi",
      "~\n",
      "My home is ~, and the repo is under it.",
    ]);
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
      user("e PS C:\\Users\\Jane Doe> dir"),
      user("f /c/Users/Jane Doe"),
      user("g /cygdrive/c/Users/bob/x"),
      user("h \\\\wsl$\\Ubuntu\\home\\bob\\x"),
      user("i C:\\Users\\Public> dir and C:\\Users\\Default User\\x and C:\\Users\\All Users, ok"),
    ]);
    expect(literalCheck(t, hints(), new Set()).map((f) => [f.rule, f.field])).toEqual([
      ["literal-home-path", "messages[0].content[0].text"],
      ["literal-home-path", "messages[1].content[0].text"],
      ["literal-home-path", "messages[2].content[0].text"],
      ["literal-home-path", "messages[4].content[0].text"],
      ["literal-home-path", "messages[5].content[0].text"],
      ["literal-home-path", "messages[6].content[0].text"],
      ["literal-home-path", "messages[7].content[0].text"],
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
    // "kestrelworks tools" is the plugin name spelt with a space.
    expect(texts(r.trace)).toContain("[REDACTED_MCP_SERVER_3] synced");
    expect(r.blocked).toBe(false);
  });
});

describe("MCP server names that are common words", () => {
  it("never redacts common words through the trace, and catches every spelling of a private name", async () => {
    const t = trace([
      user("Use megabank-internal; keep the context window small."),
      ...tool("mcp__context__get_docs", "mcp", { q: "the context window" }, "context: ok"),
      ...tool("mcp__ref__search", "mcp", { query: "ref docs" }, "see the ref"),
      ...tool("mcp__ledger__post", "mcp", { note: "the ledger balances" }, "ledger ok"),
      ...tool("mcp__megabank-internal__query", "mcp", {}, "Megabank Internal: 2 rows"),
      assistant("MegabankInternal and MEGABANK_INTERNAL answered; the ledger balances."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const all = JSON.stringify(r.trace).toLowerCase();
    expect(all).not.toContain("megabank");
    const out = texts(r.trace);
    expect(out[0]).toBe("Use [REDACTED_MCP_SERVER_1]; keep the context window small.");
    expect(out).toContain("context: ok");
    expect(out).toContain("see the ref");
    expect(out).toContain("ledger ok");
    expect(out.at(-1)).toBe(
      "[REDACTED_MCP_SERVER_1] and [REDACTED_MCP_SERVER_1] answered; the ledger balances.",
    );
    const names = r.trace.messages.flatMap((m) => (m.role === "tool" ? [m.name] : []));
    // Public servers stay; a private one named with a plain word is redacted in the tool name only.
    expect(names).toEqual([
      "mcp__context__get_docs",
      "mcp__ref__search",
      "mcp__[REDACTED_MCP_SERVER_2]__post",
      "mcp__[REDACTED_MCP_SERVER_1]__query",
    ]);
    expect(r.blocked).toBe(false);
  });
});
